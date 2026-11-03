//! Nonce and signature encoding: standard padded base64 only.
//!
//! A nonce is 32 raw random bytes chosen by sigil. A signature is 64 raw Ed25519
//! bytes. Signatures get a redacting `Debug` because they are never logged.

use std::fmt;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Raw nonce length in bytes.
pub const NONCE_BYTES: usize = 32;
/// Raw Ed25519 signature length in bytes.
pub const SIGNATURE_BYTES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Base64ValueError {
    #[error("value is not standard padded base64: {reason}")]
    Base64 { reason: String },
    #[error("expected {expected} raw bytes, found {found}")]
    Length { expected: usize, found: usize },
}

fn decode_std(text: &str, expected: usize) -> Result<Vec<u8>, Base64ValueError> {
    let bytes = STANDARD
        .decode(text)
        .map_err(|err| Base64ValueError::Base64 {
            reason: err.to_string(),
        })?;
    if bytes.len() != expected {
        return Err(Base64ValueError::Length {
            expected,
            found: bytes.len(),
        });
    }
    Ok(bytes)
}

/// The per-connection challenge nonce.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(try_from = "String", into = "String")]
// The wire form is standard padded base64, not 32 raw bytes.
#[ts(type = "string")]
pub struct Nonce([u8; NONCE_BYTES]);

impl Nonce {
    pub fn from_bytes(bytes: [u8; NONCE_BYTES]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; NONCE_BYTES] {
        &self.0
    }

    pub fn parse(text: &str) -> Result<Self, Base64ValueError> {
        let bytes = decode_std(text, NONCE_BYTES)?;
        let mut out = [0u8; NONCE_BYTES];
        out.copy_from_slice(&bytes);
        Ok(Self(out))
    }

    pub fn to_base64(&self) -> String {
        STANDARD.encode(self.0)
    }
}

impl fmt::Debug for Nonce {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Nonce({})", self.to_base64())
    }
}

impl From<Nonce> for String {
    fn from(nonce: Nonce) -> Self {
        nonce.to_base64()
    }
}

impl TryFrom<String> for Nonce {
    type Error = Base64ValueError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

/// The Ed25519 signature over the authentication payload.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(try_from = "String", into = "String")]
// The wire form is standard padded base64, not 64 raw bytes.
#[ts(type = "string")]
pub struct AuthSignature([u8; SIGNATURE_BYTES]);

impl AuthSignature {
    pub fn from_bytes(bytes: [u8; SIGNATURE_BYTES]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; SIGNATURE_BYTES] {
        &self.0
    }

    pub fn parse(text: &str) -> Result<Self, Base64ValueError> {
        let bytes = decode_std(text, SIGNATURE_BYTES)?;
        let mut out = [0u8; SIGNATURE_BYTES];
        out.copy_from_slice(&bytes);
        Ok(Self(out))
    }

    pub fn to_base64(&self) -> String {
        STANDARD.encode(self.0)
    }
}

impl fmt::Debug for AuthSignature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AuthSignature(<redacted>)")
    }
}

impl From<AuthSignature> for String {
    fn from(signature: AuthSignature) -> Self {
        signature.to_base64()
    }
}

impl TryFrom<String> for AuthSignature {
    type Error = Base64ValueError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Standard padded base64 of the raw bytes `0x00..=0x1f`.
    const NONCE_B64: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    /// Standard padded base64 of the raw bytes `0x00..=0x3f`.
    const SIGNATURE_B64: &str =
        "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==";

    fn sequential<const N: usize>() -> [u8; N] {
        let mut out = [0u8; N];
        for (index, slot) in out.iter_mut().enumerate() {
            *slot = index as u8;
        }
        out
    }

    #[test]
    fn nonces_use_standard_padded_base64() {
        let nonce = Nonce::from_bytes(sequential::<NONCE_BYTES>());
        assert_eq!(nonce.to_base64(), NONCE_B64);
        assert_eq!(Nonce::parse(NONCE_B64).expect("parses"), nonce);
        assert_eq!(
            serde_json::to_string(&nonce).expect("serialises"),
            format!("\"{}\"", NONCE_B64)
        );
        let debug = format!("{nonce:?}");
        assert!(debug.contains(NONCE_B64));
    }

    #[test]
    fn signatures_use_standard_padded_base64_and_stay_redacted() {
        let signature = AuthSignature::from_bytes(sequential::<SIGNATURE_BYTES>());
        assert_eq!(signature.to_base64(), SIGNATURE_B64);
        assert_eq!(
            AuthSignature::parse(SIGNATURE_B64).expect("parses"),
            signature
        );
        let round_tripped: AuthSignature =
            serde_json::from_str(&serde_json::to_string(&signature).expect("serialises"))
                .expect("parses");
        assert_eq!(round_tripped, signature);
        assert_eq!(format!("{signature:?}"), "AuthSignature(<redacted>)");
    }

    #[test]
    fn wrong_lengths_and_non_base64_are_rejected() {
        let short = STANDARD.encode([0u8; 8]);
        assert_eq!(
            Nonce::parse(&short),
            Err(Base64ValueError::Length {
                expected: NONCE_BYTES,
                found: 8
            })
        );
        assert!(matches!(
            AuthSignature::parse(NONCE_B64),
            Err(Base64ValueError::Length {
                expected: SIGNATURE_BYTES,
                found: 32
            })
        ));
        assert!(matches!(
            Nonce::parse("not base64!!"),
            Err(Base64ValueError::Base64 { .. })
        ));
        let unpadded = NONCE_B64.trim_end_matches('=');
        assert!(matches!(
            Nonce::parse(unpadded),
            Err(Base64ValueError::Base64 { .. })
        ));
    }
}
