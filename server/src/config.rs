use std::{
    env,
    net::SocketAddr,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{Engine, prelude::BASE64_STANDARD};
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;
use uuid::Uuid;

use crate::{
    limits::{Limit, Rate},
    protocol::IceServer,
};

/// Coturn re-checks the expiry when a relay allocation refreshes, so this also caps the length
/// of a relayed transfer.
const TURN_CREDENTIAL_TTL: Duration = Duration::from_secs(6 * 60 * 60);

/// Who sees whom on the radar (docs/DISCOVERY_AND_TRUST.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Discovery {
    Off,
    Server,
    Network,
}

#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub allowed_origins: Vec<String>,
    pub stun_urls: Vec<String>,
    pub turn_urls: Vec<String>,
    pub turn_secret: String,
    /// Whether `X-Forwarded-For` names the client. Only true behind a proxy that sets it.
    pub trust_proxy: bool,
    pub code_ttl: Duration,
    /// How long a member whose socket dropped keeps its place.
    pub grace: Duration,
    /// The same for the only member of a session nobody else has joined. Long enough for a reload
    /// or a quick switch to another app to send the link.
    pub unjoined_grace: Duration,
    /// How long a session nobody joined can be kept alive by asking for new codes.
    pub unjoined_lifetime: Duration,
    /// New codes one session may ask for.
    pub invites: Rate,
    /// Open sockets per client address. Only applies when the address is known (`trust_proxy`).
    pub max_connections_per_client: usize,
    /// How long a socket may stay open without creating, joining or resuming.
    pub enter_within: Duration,
    pub max_connections: usize,
    pub max_sessions: usize,
    /// Messages one socket may send.
    pub messages: Rate,
    /// New sockets.
    pub upgrades: Limit,
    /// Create and join requests.
    pub attempts: Limit,
    pub ping_every: Duration,
    pub silent_after: Duration,
    pub discovery: Discovery,
    /// How long an invitation waits for an answer.
    pub ring_ttl: Duration,
    /// How long two devices cannot invite each other after a decline.
    pub decline_cooldown: Duration,
    /// Invitations one presence socket may send.
    pub rings: Rate,
    /// Invitations per client address, so that reconnecting does not reset the limit above.
    pub ring_attempts: Limit,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: SocketAddr::from(([127, 0, 0, 1], 8080)),
            allowed_origins: vec!["http://localhost:3000".into()],
            stun_urls: vec![],
            turn_urls: vec![],
            turn_secret: String::new(),
            trust_proxy: false,
            code_ttl: Duration::from_secs(600),
            grace: Duration::from_secs(300),
            unjoined_grace: Duration::from_secs(60),
            unjoined_lifetime: Duration::from_secs(30 * 60),
            // Pairing six devices takes five codes.
            invites: Rate {
                burst: 10,
                per_second: 0.2,
            },
            max_connections_per_client: 100,
            enter_within: Duration::from_secs(10),
            max_connections: 10_000,
            max_sessions: 5_000,
            // A full six-device handshake is a few hundred messages.
            messages: Rate {
                burst: 500,
                per_second: 5.0,
            },
            upgrades: Limit {
                client: Rate {
                    burst: 60,
                    per_second: 1.0,
                },
                global: Rate {
                    burst: 1_000,
                    per_second: 100.0,
                },
            },
            attempts: Limit {
                client: Rate {
                    burst: 30,
                    per_second: 0.5,
                },
                global: Rate {
                    burst: 300,
                    per_second: 20.0,
                },
            },
            ping_every: Duration::from_secs(25),
            silent_after: Duration::from_secs(60),
            discovery: Discovery::Off,
            ring_ttl: Duration::from_secs(60),
            decline_cooldown: Duration::from_secs(60),
            rings: Rate {
                burst: 5,
                per_second: 0.1,
            },
            ring_attempts: Limit {
                client: Rate {
                    burst: 10,
                    per_second: 0.1,
                },
                global: Rate {
                    burst: 100,
                    per_second: 2.0,
                },
            },
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let mut config = Self::default();
        if let Some(bind) = var("BRIDGE_BIND") {
            config.bind = bind.parse().map_err(|_| {
                format!("BRIDGE_BIND is not an address like 127.0.0.1:8080: {bind}")
            })?;
        }
        if let Some(origins) = var("BRIDGE_ALLOWED_ORIGINS") {
            config.allowed_origins = list(&origins);
        }
        config.stun_urls = var("BRIDGE_STUN_URLS").map_or(vec![], |v| list(&v));
        config.turn_urls = var("BRIDGE_TURN_URLS").map_or(vec![], |v| list(&v));
        config.turn_secret = var("BRIDGE_TURN_SECRET").unwrap_or_default();
        if !config.turn_urls.is_empty() && config.turn_secret.is_empty() {
            return Err("BRIDGE_TURN_URLS is set but BRIDGE_TURN_SECRET is not".into());
        }
        if let Some(trust) = var("BRIDGE_TRUST_PROXY") {
            config.trust_proxy = match trust.trim() {
                "true" => true,
                "false" => false,
                _ => return Err(format!("BRIDGE_TRUST_PROXY must be true or false: {trust}")),
            };
        }
        if let Some(discovery) = var("BRIDGE_DISCOVERY") {
            config.discovery = match discovery.trim() {
                "off" => Discovery::Off,
                "server" => Discovery::Server,
                "network" => Discovery::Network,
                _ => {
                    return Err(format!(
                        "BRIDGE_DISCOVERY must be off, server or network: {discovery}"
                    ));
                }
            };
        }
        if config.discovery == Discovery::Network && !config.trust_proxy {
            return Err("BRIDGE_DISCOVERY=network needs BRIDGE_TRUST_PROXY=true".into());
        }
        Ok(config)
    }

    /// ICE servers for one device, with short-lived TURN credentials in the format Coturn's
    /// `use-auth-secret` expects: username `<expiry>:<id>`, password base64(HMAC-SHA1).
    pub fn ice_servers(&self) -> Vec<IceServer> {
        let mut servers = vec![];
        if !self.stun_urls.is_empty() {
            servers.push(IceServer {
                urls: self.stun_urls.clone(),
                username: None,
                credential: None,
            });
        }
        if !self.turn_urls.is_empty() {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            let expiry = (now + TURN_CREDENTIAL_TTL).as_secs();
            let username = format!("{expiry}:{}", Uuid::new_v4());
            servers.push(IceServer {
                urls: self.turn_urls.clone(),
                credential: Some(turn_password(&self.turn_secret, &username)),
                username: Some(username),
            });
        }
        servers
    }
}

fn turn_password(secret: &str, username: &str) -> String {
    let mut mac =
        Hmac::<Sha1>::new_from_slice(secret.as_bytes()).expect("HMAC accepts a key of any length");
    mac.update(username.as_bytes());
    BASE64_STANDARD.encode(mac.finalize().into_bytes())
}

fn var(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(|v| v.trim().trim_end_matches('/').to_owned())
        .filter(|v| !v.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_password_matches_openssl() {
        // printf '1700000000:bridge' | openssl dgst -sha1 -hmac secret -binary | base64
        assert_eq!(
            turn_password("secret", "1700000000:bridge"),
            "BRSNO9HAewK34/qWT87/uMBa5Bo="
        );
    }

    #[test]
    fn ice_servers_are_empty_until_configured() {
        assert!(Config::default().ice_servers().is_empty());
    }

    #[test]
    fn list_trims_and_drops_blanks() {
        assert_eq!(list(" http://a/ , ,http://b"), ["http://a", "http://b"]);
    }
}
