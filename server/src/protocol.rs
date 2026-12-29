//! Wire messages. The contract is documented in docs/API_CONTRACTS.md and mirrored in
//! web/lib/protocol.ts: change all three together.

use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};

use crate::errors::ErrorCode;

pub const MAX_NAME_CHARS: usize = 40;

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ClientMessage {
    Create {
        name: String,
    },
    Join {
        code: String,
        name: String,
    },
    Resume {
        resume_token: String,
    },
    Invite,
    Rename {
        name: String,
    },
    Signal {
        to: String,
        data: Value,
    },
    Leave,
    Announce {
        name: String,
        kind: DeviceKind,
        visible: bool,
    },
    Ring {
        to: String,
        code: String,
    },
    AnswerRing {
        from: String,
        accept: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Phone,
    Tablet,
    Computer,
}

#[derive(Debug, Clone, Serialize)]
pub struct RadarDevice {
    pub id: String,
    pub name: String,
    pub kind: DeviceKind,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RingResult {
    Delivered,
    Accepted,
    Declined,
    Busy,
    Gone,
    Limited,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ServerMessage {
    Welcome {
        peer_id: String,
        resume_token: String,
        peers: Vec<PeerInfo>,
        ice_servers: Vec<IceServer>,
        invite: Option<Invite>,
    },
    Invite {
        invite: Option<Invite>,
    },
    PeerJoined {
        peer: PeerInfo,
    },
    PeerUpdated {
        peer: PeerInfo,
    },
    PeerLeft {
        peer_id: String,
    },
    Signal {
        from: String,
        data: Box<RawValue>,
    },
    Error {
        code: ErrorCode,
    },
    Present {
        devices: Vec<RadarDevice>,
    },
    Ringing {
        from: RadarDevice,
        code: String,
    },
    RingResult {
        to: String,
        result: RingResult,
    },
    RingEnded {
        from: String,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub online: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub code: String,
    pub expires_in_seconds: u64,
}

#[derive(Debug, Serialize)]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

/// The trimmed device name, or None if it is empty, too long or could disguise itself.
/// The hidden set matches `HIDDEN` in web/lib/protocol.ts.
pub fn clean_name(name: &str) -> Option<String> {
    let name = name.trim();
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    let length = name.chars().count();
    ((1..=MAX_NAME_CHARS).contains(&length) && !name.chars().any(hidden)).then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_trimmed_and_bounded() {
        assert_eq!(clean_name("  Phone "), Some("Phone".into()));
        assert_eq!(clean_name(&"é".repeat(40)), Some("é".repeat(40)));
        for bad in [
            "",
            "   ",
            "a\nb",
            "a\u{202e}b",
            "a\u{2066}b",
            &"x".repeat(41),
        ] {
            assert_eq!(clean_name(bad), None, "{bad:?}");
        }
    }
}
