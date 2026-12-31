//! One task per socket: reads the browser's messages, applies them to the registry and writes
//! whatever the registry queued for this member.

use std::{ops::ControlFlow, sync::Once, time::Duration};

use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header::ORIGIN},
    response::{IntoResponse, Response},
};
use tokio::{
    sync::mpsc,
    time::{Instant, MissedTickBehavior, interval, sleep_until, timeout},
};

use crate::{
    AppState, codes,
    errors::ErrorCode,
    limits::{Bucket, Client, identify},
    presence::scope_of,
    protocol::{ClientMessage, DeviceKind, ServerMessage, clean_name},
    state::{Membership, QUEUE},
};

const MAX_MESSAGE_BYTES: usize = 32 * 1024;
const MAX_FAILED_JOINS: u32 = 5;
const SEND_TIMEOUT: Duration = Duration::from_secs(10);

pub async fn upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    // Browsers always send Origin, so this keeps other sites from using the server. Clients that
    // omit it are not browsers and could forge it anyway.
    if let Some(origin) = headers.get(ORIGIN) {
        let allowed = &state.config.allowed_origins;
        if !allowed.iter().any(|a| a.as_bytes() == origin.as_bytes()) {
            tracing::warn!(?origin, "origin not in BRIDGE_ALLOWED_ORIGINS");
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let client = identify(
        &headers,
        state.config.trust_proxy,
        state.config.client_ip_header,
    );
    if client == Client::Unverified {
        // Once: whoever sends such requests must not be able to fill the log.
        static UNVERIFIED: Once = Once::new();
        UNVERIFIED.call_once(|| {
            tracing::warn!(
                "BRIDGE_TRUST_PROXY is on, but a request came without one valid address in the \
                 BRIDGE_CLIENT_IP_HEADER header; all such requests count as one visitor"
            );
        });
    }
    if !state.upgrades.allow(client) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let max = state.config.max_connections_per_client;
    let Some(held) = state.open.hold(client, max) else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let Ok(permit) = state.connections.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES)
        .on_upgrade(async move |socket| {
            let id = state.next_connection();
            tracing::info!(id, "connected");
            let budget = Bucket::full(state.config.messages);
            let mut connection = Connection {
                id,
                place: Place {
                    state: state.clone(),
                    membership: None,
                    present: None,
                },
                state,
                socket,
                client,
                queued: None,
                failed_joins: 0,
                budget,
            };
            connection.run().await;
            drop(connection);
            tracing::info!(id, "closed");
            drop((permit, held));
        })
}

/// What a socket takes part in. Given up when dropped, so that it is however the socket's task
/// ends: a member left online with no socket would hold its session, and its creator's allowance,
/// until the server restarts.
struct Place {
    state: AppState,
    membership: Option<Membership>,
    /// The socket's id on the radar. A socket is either that or a session member.
    present: Option<String>,
}

impl Drop for Place {
    fn drop(&mut self) {
        if let Some(who) = &self.membership {
            self.state.registry().disconnect(who);
        }
        if let Some(device) = &self.present {
            self.state.presence().remove(device);
        }
    }
}

struct Connection {
    id: u64,
    state: AppState,
    socket: WebSocket,
    client: Client,
    place: Place,
    queued: Option<mpsc::Receiver<ServerMessage>>,
    failed_joins: u32,
    budget: Bucket,
}

impl Connection {
    async fn run(&mut self) {
        let (ping_every, silent_after) =
            (self.state.config.ping_every, self.state.config.silent_after);
        let mut ping = interval(ping_every);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut last_seen = Instant::now();
        let enter_by = last_seen + self.state.config.enter_within;
        loop {
            let flow = tokio::select! {
                received = self.socket.recv() => {
                    last_seen = Instant::now();
                    match received {
                        Some(Ok(Message::Text(text))) => self.on_text(&text).await,
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => ControlFlow::Continue(()),
                        Some(Ok(Message::Binary(_))) => self.error(ErrorCode::BadMessage).await,
                        Some(Ok(Message::Close(_)) | Err(_)) | None => ControlFlow::Break(()),
                    }
                }
                queued = next(&mut self.queued) => match queued {
                    Some(message) => self.send(&message).await,
                    // Replaced by a resumed socket, or the session is gone.
                    None => ControlFlow::Break(()),
                },
                // Sockets that never take part would otherwise hold connections for free.
                () = sleep_until(enter_by), if self.place.membership.is_none() && self.place.present.is_none() => {
                    ControlFlow::Break(())
                }
                _ = ping.tick() => {
                    if last_seen.elapsed() > silent_after {
                        ControlFlow::Break(())
                    } else {
                        self.write(Message::Ping(Default::default())).await
                    }
                }
            };
            if flow.is_break() {
                return;
            }
        }
    }

    async fn on_text(&mut self, text: &str) -> ControlFlow<()> {
        if !self.budget.take(self.state.config.messages) {
            return self.error(ErrorCode::TooManyAttempts).await;
        }
        let Ok(message) = serde_json::from_str::<ClientMessage>(text) else {
            return self.error(ErrorCode::BadMessage).await;
        };
        if let Some(device) = self.place.present.clone() {
            return self.on_radar(&device, message).await;
        }
        let Some(who) = &self.place.membership else {
            if let ClientMessage::Announce {
                name,
                kind,
                visible,
            } = message
            {
                return self.appear(name, kind, visible).await;
            }
            return self.enter(message).await;
        };
        match message {
            ClientMessage::Invite => self.state.registry().invite(who),
            ClientMessage::Rename { name } => match clean_name(&name) {
                Some(name) => self.state.registry().rename(who, name),
                None => return self.error(ErrorCode::BadMessage).await,
            },
            ClientMessage::Signal { to, data } => {
                let sent = self.state.registry().signal(who, &to, data);
                if !sent {
                    return self.error(ErrorCode::PeerUnavailable).await;
                }
            }
            ClientMessage::Leave => {
                self.state.registry().leave(who);
                self.place.membership = None;
                return ControlFlow::Break(());
            }
            ClientMessage::Create { .. }
            | ClientMessage::Join { .. }
            | ClientMessage::Resume { .. }
            | ClientMessage::Announce { .. }
            | ClientMessage::Ring { .. }
            | ClientMessage::AnswerRing { .. } => return self.error(ErrorCode::BadMessage).await,
        }
        ControlFlow::Continue(())
    }

    /// The first `announce` of a socket turns it into a presence socket.
    async fn appear(&mut self, name: String, kind: DeviceKind, visible: bool) -> ControlFlow<()> {
        let Some(name) = clean_name(&name) else {
            return self.error(ErrorCode::BadMessage).await;
        };
        let Some(scope) = scope_of(self.state.config.discovery, self.client.address()) else {
            return self.error(ErrorCode::DiscoveryOff).await;
        };
        let (sender, queued) = mpsc::channel(QUEUE);
        let entered =
            self.state
                .presence()
                .enter(scope, name, kind, visible, sender, self.client.address());
        match entered {
            Ok(device) => {
                self.place.present = Some(device);
                self.queued = Some(queued);
                ControlFlow::Continue(())
            }
            Err(code) => self.error(code).await,
        }
    }

    async fn on_radar(&mut self, device: &str, message: ClientMessage) -> ControlFlow<()> {
        let refused = match message {
            ClientMessage::Announce {
                name,
                kind,
                visible,
            } => match clean_name(&name) {
                Some(name) => self
                    .state
                    .presence()
                    .update(device, name, kind, visible)
                    .err(),
                None => Some(ErrorCode::BadMessage),
            },
            ClientMessage::Ring { to, code } if to.len() <= 64 && codes::is_code(&code) => {
                if self.state.ring_attempts.allow(self.client) {
                    self.state.presence().ring(device, to, code);
                } else {
                    self.state.presence().refuse(device, to);
                }
                None
            }
            ClientMessage::AnswerRing { from, accept } if from.len() <= 64 => {
                self.state.presence().answer(device, from, accept);
                None
            }
            _ => Some(ErrorCode::BadMessage),
        };
        match refused {
            Some(code) => self.error(code).await,
            None => ControlFlow::Continue(()),
        }
    }

    /// The first successful message of a socket: create, join or resume.
    async fn enter(&mut self, message: ClientMessage) -> ControlFlow<()> {
        let (sender, queued) = mpsc::channel(QUEUE);
        let result = match message {
            ClientMessage::Create { name } => {
                let Some(name) = clean_name(&name) else {
                    return self.error(ErrorCode::BadMessage).await;
                };
                if !self.state.attempts.allow(self.client) {
                    return self.error(ErrorCode::TooManyAttempts).await;
                }
                self.state
                    .registry()
                    .create(name, self.client, self.id, sender)
            }
            ClientMessage::Join { code, name } => {
                let Some(name) = clean_name(&name) else {
                    return self.error(ErrorCode::BadMessage).await;
                };
                if !self.state.attempts.allow(self.client) {
                    return self.error(ErrorCode::TooManyAttempts).await;
                }
                self.state.registry().join(&code, name, self.id, sender)
            }
            // Not rate limited beyond the upgrade: join spam must not stop sessions recovering.
            ClientMessage::Resume { resume_token } => {
                self.state.registry().resume(&resume_token, self.id, sender)
            }
            _ => return self.error(ErrorCode::BadMessage).await,
        };
        match result {
            Ok(membership) => {
                self.place.membership = Some(membership);
                self.queued = Some(queued);
                ControlFlow::Continue(())
            }
            Err(code @ (ErrorCode::NotFound | ErrorCode::ResumeFailed)) => {
                self.failed_joins += 1;
                if self.failed_joins >= MAX_FAILED_JOINS {
                    self.error(ErrorCode::TooManyAttempts).await
                } else {
                    self.error(code).await
                }
            }
            Err(code) => self.error(code).await,
        }
    }

    async fn error(&mut self, code: ErrorCode) -> ControlFlow<()> {
        let sent = self.send(&ServerMessage::Error { code }).await;
        if code.closes_socket() {
            ControlFlow::Break(())
        } else {
            sent
        }
    }

    async fn send(&mut self, message: &ServerMessage) -> ControlFlow<()> {
        match serde_json::to_string(message) {
            Ok(text) => self.write(Message::Text(text.into())).await,
            Err(error) => {
                tracing::error!(%error, "could not serialize message");
                ControlFlow::Break(())
            }
        }
    }

    async fn write(&mut self, message: Message) -> ControlFlow<()> {
        match timeout(SEND_TIMEOUT, self.socket.send(message)).await {
            Ok(Ok(())) => ControlFlow::Continue(()),
            _ => ControlFlow::Break(()),
        }
    }
}

async fn next(queued: &mut Option<mpsc::Receiver<ServerMessage>>) -> Option<ServerMessage> {
    match queued {
        Some(queued) => queued.recv().await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Config;

    /// A task that is aborted or panics never gets to say goodbye.
    #[tokio::test]
    async fn a_task_that_ends_abruptly_gives_its_session_back() {
        let state = AppState::new(Config {
            max_sessions_per_client: 1,
            unjoined_grace: Duration::ZERO,
            ..Config::default()
        });
        let create = |id| {
            let (sender, _queued) = mpsc::channel(QUEUE);
            state
                .registry()
                .create("Host".into(), Client::Unverified, id, sender)
        };
        for (id, panics) in [(1, true), (2, false)] {
            let place = Place {
                state: state.clone(),
                membership: Some(create(id).expect("room")),
                present: None,
            };
            assert!(create(9).is_err(), "the allowance is one");
            let task = tokio::spawn(async move {
                let _place = place;
                assert!(!panics, "on purpose");
                std::future::pending::<()>().await;
            });
            tokio::task::yield_now().await;
            task.abort();
            assert!(task.await.is_err());
            state.registry().sweep();
        }
        assert!(create(3).is_ok());
    }
}
