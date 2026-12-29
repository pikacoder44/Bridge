//! Random values. `rand::random` is a CSPRNG.

/// Crockford base32: 32 symbols without I, L, O or U.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH: usize = 8;

pub fn pairing_code() -> String {
    // 32 divides 256, so the modulo is unbiased.
    rand::random::<[u8; CODE_LENGTH]>()
        .iter()
        .map(|byte| ALPHABET[usize::from(byte % 32)] as char)
        .collect()
}

/// Whether this could be a pairing code.
pub fn is_code(code: &str) -> bool {
    code.len() == CODE_LENGTH && code.bytes().all(|c| ALPHABET.contains(&c))
}

/// 128 random bits as hex, for member ids and resume tokens.
pub fn random_id() -> String {
    format!("{:032x}", u128::from_be_bytes(rand::random()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_use_the_alphabet_and_differ() {
        let (a, b) = (pairing_code(), pairing_code());
        assert_eq!(a.len(), CODE_LENGTH);
        assert!(a.bytes().all(|c| ALPHABET.contains(&c)));
        assert_ne!(a, b);
        assert_eq!(random_id().len(), 32);
    }
}
