//! Ed25519 key encoding for the wire: `ed25519:` plus 64 lowercase hex characters.
//!
//! The private key has no `Display` and a redacting `Debug`, so it cannot leak
//! through logs or error messages by accident.

use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Prefix for every encoded Ed25519 key.
pub const ED25519_PREFIX: &str = "ed25519:";
/// Raw Ed25519 key length in bytes.
pub const ED25519_KEY_BYTES: usize = 32;
/// Hex characters in an encoded key.
pub const ED25519_KEY_HEX_LEN: usize = ED25519_KEY_BYTES * 2;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeyError {
    #[error("key must start with `ed25519:`")]
    MissingPrefix,
    #[error("expected {expected} lowercase hex characters, found {found}")]
    BadLength { expected: usize, found: usize },
    #[error("key material must be lowercase hex")]
    BadHex,
}

/// Encode raw bytes as lowercase hex.
pub fn encode_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

/// Decode lowercase hex. Uppercase input is rejected: the wire form is fixed.
pub fn decode_lower_hex(text: &str) -> Result<Vec<u8>, KeyError> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return Err(KeyError::BadHex);
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        let high = hex_nibble(pair[0]).ok_or(KeyError::BadHex)?;
        let low = hex_nibble(pair[1]).ok_or(KeyError::BadHex)?;
        out.push((high << 4) | low);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

fn parse_key_bytes(text: &str) -> Result<[u8; ED25519_KEY_BYTES], KeyError> {
    let hex = text
        .strip_prefix(ED25519_PREFIX)
        .ok_or(KeyError::MissingPrefix)?;
    if hex.len() != ED25519_KEY_HEX_LEN {
        return Err(KeyError::BadLength {
            expected: ED25519_KEY_HEX_LEN,
            found: hex.len(),
        });
    }
    let bytes = decode_lower_hex(hex)?;
    let mut out = [0u8; ED25519_KEY_BYTES];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// A node public key: the machine identity on the wire.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(try_from = "String", into = "String")]
// The wire form is the encoded string, not the 32 raw bytes.
#[ts(type = "string")]
pub struct PublicKey([u8; ED25519_KEY_BYTES]);

impl PublicKey {
    pub fn from_bytes(bytes: [u8; ED25519_KEY_BYTES]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; ED25519_KEY_BYTES] {
        &self.0
    }

    pub fn into_bytes(self) -> [u8; ED25519_KEY_BYTES] {
        self.0
    }

    pub fn parse(text: &str) -> Result<Self, KeyError> {
        parse_key_bytes(text).map(Self)
    }
}

impl fmt::Display for PublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(ED25519_PREFIX)?;
        f.write_str(&encode_lower_hex(&self.0))
    }
}

impl fmt::Debug for PublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "PublicKey({self})")
    }
}

impl From<PublicKey> for String {
    fn from(key: PublicKey) -> Self {
        key.to_string()
    }
}

impl TryFrom<String> for PublicKey {
    type Error = KeyError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

impl std::str::FromStr for PublicKey {
    type Err = KeyError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::parse(value)
    }
}

/// A node private key. Only ever stored in the node's 0600 identity file
/// (`<state-dir>/identity.toml`), never in the operator's config.
///
/// Config only: never sent on the wire.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(try_from = "String", into = "String")]
// The wire form is the encoded string, not the 32 raw bytes.
#[ts(type = "string")]
pub struct PrivateKey([u8; ED25519_KEY_BYTES]);

impl PrivateKey {
    pub fn from_bytes(bytes: [u8; ED25519_KEY_BYTES]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; ED25519_KEY_BYTES] {
        &self.0
    }

    pub fn parse(text: &str) -> Result<Self, KeyError> {
        parse_key_bytes(text).map(Self)
    }
}

impl fmt::Debug for PrivateKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PrivateKey(ed25519:<redacted>)")
    }
}

impl From<PrivateKey> for String {
    fn from(key: PrivateKey) -> Self {
        let mut out = String::from(ED25519_PREFIX);
        out.push_str(&encode_lower_hex(key.as_bytes()));
        out
    }
}

impl TryFrom<String> for PrivateKey {
    type Error = KeyError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

    #[test]
    fn public_keys_round_trip_through_the_wire_form() {
        let key: PublicKey = VALID.parse().expect("valid key");
        assert_eq!(key.to_string(), VALID);
        assert_eq!(key.as_bytes().len(), ED25519_KEY_BYTES);
        assert_eq!(
            serde_json::to_string(&key).expect("serialises"),
            format!("\"{}\"", VALID)
        );
        let decoded: PublicKey = serde_json::from_str(&format!("\"{}\"", VALID)).expect("parses");
        assert_eq!(decoded, key);
    }

    #[test]
    fn private_keys_round_trip_but_never_render() {
        let key = PrivateKey::parse(VALID).expect("valid key");
        let encoded: String = key.clone().into();
        assert_eq!(encoded, VALID);
        assert_eq!(PrivateKey::parse(&encoded).expect("re-parses"), key);
        let debug = format!("{key:?}");
        assert!(debug.contains("redacted"));
        assert!(!debug.contains("d75a9801"));
    }

    #[test]
    fn malformed_keys_are_rejected() {
        assert_eq!(PublicKey::parse("9f3a"), Err(KeyError::MissingPrefix));
        assert_eq!(
            PublicKey::parse("ed25519:3b7e"),
            Err(KeyError::BadLength {
                expected: 64,
                found: 4
            })
        );
        let uppercase = format!(
            "ed25519:{}",
            VALID[ED25519_PREFIX.len()..].to_ascii_uppercase()
        );
        assert_eq!(PublicKey::parse(&uppercase), Err(KeyError::BadHex));
        let non_hex = format!("ed25519:{}", "z".repeat(64));
        assert_eq!(PrivateKey::parse(&non_hex), Err(KeyError::BadHex));
    }

    #[test]
    fn hex_helpers_are_exact() {
        assert_eq!(encode_lower_hex(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
        assert_eq!(
            decode_lower_hex("000fa5ff").expect("decodes"),
            vec![0x00, 0x0f, 0xa5, 0xff]
        );
        assert_eq!(decode_lower_hex("abc"), Err(KeyError::BadHex));
        assert_eq!(decode_lower_hex("ABCD"), Err(KeyError::BadHex));
    }
}
