use serde::Serialize;

/// Error codes of the contract (docs/API_CONTRACTS.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorCode {
    BadMessage,
    NotFound,
    SessionFull,
    ResumeFailed,
    PeerUnavailable,
    Expired,
    TooManyAttempts,
    DiscoveryOff,
}

impl ErrorCode {
    pub fn closes_socket(self) -> bool {
        matches!(
            self,
            Self::BadMessage | Self::Expired | Self::TooManyAttempts
        )
    }
}
