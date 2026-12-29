//! Sessions and their members. Every method is synchronous, so the lock around [`Registry`] is
//! never held across an await. Messages are queued here, under the lock, which keeps them in the
//! order the changes happened.

use std::{collections::HashMap, net::IpAddr, sync::Arc, time::Duration};

use serde_json::Value;
use tokio::{sync::mpsc, time::Instant};

use crate::{
    Config, codes,
    errors::ErrorCode,
    limits::Bucket,
    protocol::{Invite, PeerInfo, ServerMessage},
};

pub const MAX_MEMBERS: usize = 6;
/// Messages waiting to be written to one socket.
pub const QUEUE: usize = 256;
/// Signals are refused below this much free queue space, so that another member cannot crowd out
/// the server's own notices.
const RESERVED: usize = 64;

type Sender = mpsc::Sender<ServerMessage>;

/// Which member a socket currently is. `conn` tells a replaced socket apart from its successor.
pub struct Membership {
    session: u64,
    peer: String,
    conn: u64,
}

enum Link {
    Online { conn: u64, sender: Sender },
    Offline { until: Instant },
}

struct Member {
    id: String,
    name: String,
    token: String,
    link: Link,
}

impl Member {
    fn info(&self) -> PeerInfo {
        PeerInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            online: matches!(self.link, Link::Online { .. }),
        }
    }

    fn send(&self, message: ServerMessage) {
        if let Link::Online { sender, .. } = &self.link {
            // A full queue means the socket has stopped reading; its write timeout ends it.
            let _ = sender.try_send(message);
        }
    }
}

struct Session {
    members: Vec<Member>,
    code: Option<(String, Instant)>,
    /// Whether anyone ever joined. If not, the session dies with its code.
    joined: bool,
    /// The creator's address, if verified, for their allowance. Never logged.
    owner: Option<IpAddr>,
    created: Instant,
    invites: Bucket,
}

impl Session {
    fn invite(&self) -> Option<Invite> {
        self.code.as_ref().map(|(code, until)| Invite {
            code: code.clone(),
            expires_in_seconds: until
                .saturating_duration_since(Instant::now())
                .as_secs_f64()
                .ceil() as u64,
        })
    }

    /// Sends to every member except `except`.
    fn broadcast(&self, except: &str, message: impl Fn() -> ServerMessage) {
        for member in self.members.iter().filter(|m| m.id != except) {
            member.send(message());
        }
    }
}

pub struct Registry {
    config: Arc<Config>,
    sessions: HashMap<u64, Session>,
    /// Live pairing code to session.
    codes: HashMap<String, u64>,
    /// Resume token to session and member.
    tokens: HashMap<String, (u64, String)>,
    next_session: u64,
}

impl Registry {
    pub fn new(config: Arc<Config>) -> Self {
        Self {
            config,
            sessions: HashMap::new(),
            codes: HashMap::new(),
            tokens: HashMap::new(),
            next_session: 0,
        }
    }

    pub fn create(
        &mut self,
        name: String,
        owner: Option<IpAddr>,
        conn: u64,
        sender: Sender,
    ) -> Result<Membership, ErrorCode> {
        if self.sessions.len() >= self.config.max_sessions {
            return Err(ErrorCode::TooManyAttempts);
        }
        // Unknown addresses have no allowance: they would all share one.
        // Counted on demand, so that nothing can fall out of step. At most `max_sessions` long.
        if owner.is_some()
            && self.sessions.values().filter(|s| s.owner == owner).count()
                >= self.config.max_sessions_per_client
        {
            return Err(ErrorCode::TooManyAttempts);
        }
        self.next_session += 1;
        let session = self.next_session;
        self.sessions.insert(
            session,
            Session {
                members: vec![],
                code: None,
                joined: false,
                owner,
                created: Instant::now(),
                invites: Bucket::full(self.config.invites),
            },
        );
        self.new_code(session);
        Ok(self.add_member(session, name, conn, sender))
    }

    pub fn join(
        &mut self,
        code: &str,
        name: String,
        conn: u64,
        sender: Sender,
    ) -> Result<Membership, ErrorCode> {
        let id = *self.codes.get(code).ok_or(ErrorCode::NotFound)?;
        let session = self.sessions.get_mut(&id).ok_or(ErrorCode::NotFound)?;
        if session
            .code
            .as_ref()
            .is_none_or(|(_, until)| *until <= Instant::now())
        {
            return Err(ErrorCode::NotFound);
        }
        if session.members.len() >= MAX_MEMBERS {
            return Err(ErrorCode::SessionFull);
        }
        session.code = None;
        if !session.joined {
            // A first device that dropped while waiting now gets the full grace period.
            let until = Instant::now() + self.config.grace;
            for member in &mut session.members {
                if let Link::Offline { until: deadline } = &mut member.link {
                    *deadline = until;
                }
            }
        }
        session.joined = true;
        self.codes.remove(code);
        let membership = self.add_member(id, name, conn, sender);
        if let Some(session) = self.sessions.get(&id)
            && let Some(joiner) = session.members.last()
        {
            let peer = joiner.info();
            session.broadcast(&peer.id, || ServerMessage::PeerJoined {
                peer: peer.clone(),
            });
            session.broadcast(&peer.id, || ServerMessage::Invite { invite: None });
        }
        Ok(membership)
    }

    pub fn resume(
        &mut self,
        token: &str,
        conn: u64,
        sender: Sender,
    ) -> Result<Membership, ErrorCode> {
        let (id, peer) = self.tokens.remove(token).ok_or(ErrorCode::ResumeFailed)?;
        let session = self.sessions.get_mut(&id).ok_or(ErrorCode::ResumeFailed)?;
        let member = session
            .members
            .iter_mut()
            .find(|m| m.id == peer)
            .ok_or(ErrorCode::ResumeFailed)?;
        member.token = codes::random_id();
        // Dropping the old sender, if any, closes the replaced socket.
        member.link = Link::Online { conn, sender };
        self.tokens.insert(member.token.clone(), (id, peer.clone()));
        let info = member.info();
        self.welcome(id, &peer);
        if let Some(session) = self.sessions.get(&id) {
            session.broadcast(&peer, || ServerMessage::PeerUpdated { peer: info.clone() });
        }
        Ok(Membership {
            session: id,
            peer,
            conn,
        })
    }

    /// Replaces the session's code and tells everyone. A session asking too often is told the code
    /// it already has.
    pub fn invite(&mut self, who: &Membership) {
        if self.member(who).is_none() {
            return;
        }
        let rate = self.config.invites;
        if let Some(session) = self.sessions.get_mut(&who.session)
            && !session.invites.take(rate)
        {
            let invite = session.invite();
            if let Some(member) = self.member(who) {
                member.send(ServerMessage::Invite { invite });
            }
            return;
        }
        self.new_code(who.session);
        if let Some(session) = self.sessions.get(&who.session) {
            session.broadcast("", || ServerMessage::Invite {
                invite: session.invite(),
            });
        }
    }

    pub fn rename(&mut self, who: &Membership, name: String) {
        let Some(member) = self.member(who) else {
            return;
        };
        member.name = name;
        let peer = member.info();
        if let Some(session) = self.sessions.get(&who.session) {
            session.broadcast(&who.peer, || ServerMessage::PeerUpdated {
                peer: peer.clone(),
            });
        }
    }

    /// False if `to` is not another online member of the sender's own session.
    pub fn signal(&mut self, who: &Membership, to: &str, data: Value) -> bool {
        if self.member(who).is_none() || to == who.peer {
            return false;
        }
        let target = self
            .sessions
            .get(&who.session)
            .and_then(|s| s.members.iter().find(|m| m.id == to));
        let Some(Link::Online { sender, .. }) = target.map(|m| &m.link) else {
            return false;
        };
        // Queued as text: parsed JSON can take many times the memory of its bytes.
        let Ok(data) = serde_json::value::to_raw_value(&data) else {
            return false;
        };
        sender.capacity() > RESERVED
            && sender
                .try_send(ServerMessage::Signal {
                    from: who.peer.clone(),
                    data,
                })
                .is_ok()
    }

    pub fn leave(&mut self, who: &Membership) {
        if self.member(who).is_some() {
            self.remove_member(who.session, &who.peer);
        }
    }

    /// The socket closed without `leave`: keep the member for the grace period.
    pub fn disconnect(&mut self, who: &Membership) {
        // A session nobody else ever joined is cheap to make, so it is not kept for long.
        let joined = self.sessions.get(&who.session).is_some_and(|s| s.joined);
        let grace = if joined {
            self.config.grace
        } else {
            self.config.grace.min(self.config.unjoined_grace)
        };
        let until = Instant::now() + grace;
        let Some(member) = self.member(who) else {
            return;
        };
        member.link = Link::Offline { until };
        let peer = member.info();
        if let Some(session) = self.sessions.get(&who.session) {
            session.broadcast(&who.peer, || ServerMessage::PeerUpdated {
                peer: peer.clone(),
            });
        }
    }

    /// Applies everything that depends on time passing.
    pub fn sweep(&mut self) {
        let now = Instant::now();
        let mut unjoined = vec![];
        let mut gone = vec![];
        for (&id, session) in &mut self.sessions {
            if let Some((code, _)) = session.code.take_if(|(_, until)| *until <= now) {
                self.codes.remove(&code);
                if session.joined {
                    session.broadcast("", || ServerMessage::Invite { invite: None });
                } else {
                    unjoined.push(id);
                }
            }
            for member in &session.members {
                if matches!(member.link, Link::Offline { until } if until <= now) {
                    gone.push((id, member.id.clone()));
                }
            }
        }
        for id in unjoined {
            if let Some(session) = self.sessions.remove(&id) {
                session.broadcast("", || ServerMessage::Error {
                    code: ErrorCode::Expired,
                });
                for member in session.members {
                    self.tokens.remove(&member.token);
                }
            }
        }
        for (id, peer) in gone {
            self.remove_member(id, &peer);
        }
    }

    fn member(&mut self, who: &Membership) -> Option<&mut Member> {
        self.sessions
            .get_mut(&who.session)?
            .members
            .iter_mut()
            .find(|m| {
                m.id == who.peer && matches!(m.link, Link::Online { conn, .. } if conn == who.conn)
            })
    }

    fn new_code(&mut self, id: u64) {
        let Some(session) = self.sessions.get_mut(&id) else {
            return;
        };
        if let Some((old, _)) = session.code.take() {
            self.codes.remove(&old);
        }
        let mut code = codes::pairing_code();
        while self.codes.contains_key(&code) {
            code = codes::pairing_code();
        }
        self.codes.insert(code.clone(), id);
        let mut until = Instant::now() + self.config.code_ttl;
        // An unjoined session dies with its code, so this also bounds how long renewing keeps it.
        if !session.joined {
            until = until.min(session.created + self.config.unjoined_lifetime);
        }
        session.code = Some((code, until));
    }

    /// Adds a member to an existing session and queues its welcome.
    fn add_member(&mut self, id: u64, name: String, conn: u64, sender: Sender) -> Membership {
        let peer = codes::random_id();
        let token = codes::random_id();
        if let Some(session) = self.sessions.get_mut(&id) {
            self.tokens.insert(token.clone(), (id, peer.clone()));
            session.members.push(Member {
                id: peer.clone(),
                name,
                token,
                link: Link::Online { conn, sender },
            });
        }
        self.welcome(id, &peer);
        Membership {
            session: id,
            peer,
            conn,
        }
    }

    fn welcome(&self, id: u64, peer: &str) {
        let Some(session) = self.sessions.get(&id) else {
            return;
        };
        let Some(member) = session.members.iter().find(|m| m.id == peer) else {
            return;
        };
        member.send(ServerMessage::Welcome {
            peer_id: member.id.clone(),
            resume_token: member.token.clone(),
            peers: session
                .members
                .iter()
                .filter(|m| m.id != peer)
                .map(Member::info)
                .collect(),
            ice_servers: self.config.ice_servers(),
            invite: session.invite(),
        });
    }

    fn remove_member(&mut self, id: u64, peer: &str) {
        let Some(session) = self.sessions.get_mut(&id) else {
            return;
        };
        let Some(index) = session.members.iter().position(|m| m.id == peer) else {
            return;
        };
        let member = session.members.remove(index);
        self.tokens.remove(&member.token);
        if session.members.is_empty() {
            if let Some((code, _)) = session.code.take() {
                self.codes.remove(&code);
            }
            self.sessions.remove(&id);
        } else {
            session.broadcast(peer, || ServerMessage::PeerLeft {
                peer_id: peer.to_owned(),
            });
        }
    }
}

/// How often [`Registry::sweep`] has to run to be roughly on time.
pub fn sweep_every(config: &Config) -> Duration {
    let shortest = config
        .code_ttl
        .min(config.grace)
        .min(config.unjoined_grace)
        .min(config.ring_ttl);
    (shortest / 10).clamp(Duration::from_millis(10), Duration::from_secs(1))
}
