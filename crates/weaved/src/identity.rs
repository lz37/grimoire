//! Ed25519 identity: generate, load from config, sign the auth payload (M0a).

use ed25519_dalek::{Signer, SigningKey};
use sigil_protocol::{AuthSignature, Nonce, PrivateKey, PublicKey, auth_payload_current};

const SECRET_BYTES: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    #[error("operating system randomness is unavailable: {0}")]
    Random(String),
}

/// One node's key material. Neither `Debug` nor any error path may print the
/// secret half. Cloneable so each reconnect can build its own `Session`.
#[derive(Clone)]
pub struct Identity {
    signing_key: SigningKey,
}

impl Identity {
    pub fn generate() -> Result<Self, IdentityError> {
        let mut secret = [0u8; SECRET_BYTES];
        getrandom::fill(&mut secret).map_err(|err| IdentityError::Random(err.to_string()))?;
        Ok(Self::from_private_key(&PrivateKey::from_bytes(secret)))
    }

    pub fn from_private_key(private_key: &PrivateKey) -> Self {
        Self {
            signing_key: SigningKey::from_bytes(private_key.as_bytes()),
        }
    }

    pub fn private_key(&self) -> PrivateKey {
        PrivateKey::from_bytes(self.signing_key.to_bytes())
    }

    pub fn public_key(&self) -> PublicKey {
        PublicKey::from_bytes(self.signing_key.verifying_key().to_bytes())
    }

    /// Sign `raw_nonce || node_id || protocol_version`.
    pub fn sign_auth(&self, nonce: &Nonce, node_id: &str) -> AuthSignature {
        let payload = auth_payload_current(nonce, node_id);
        AuthSignature::from_bytes(self.signing_key.sign(&payload).to_bytes())
    }
}

impl std::fmt::Debug for Identity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Identity({})", self.public_key())
    }
}

/// What sigil does with an `auth` frame; kept here so the signature path is
/// exercised by tests rather than only by the remote peer.
#[cfg(test)]
pub fn verify_auth(
    public_key: &PublicKey,
    nonce: &Nonce,
    node_id: &str,
    signature: &AuthSignature,
) -> Result<(), ed25519_dalek::SignatureError> {
    use ed25519_dalek::{Signature, VerifyingKey};

    let verifying_key = VerifyingKey::from_bytes(public_key.as_bytes())?;
    let signature = Signature::from_bytes(signature.as_bytes());
    verifying_key.verify_strict(&auth_payload_current(nonce, node_id), &signature)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::NONCE_BYTES;

    fn nonce(seed: u8) -> Nonce {
        Nonce::from_bytes([seed; NONCE_BYTES])
    }

    #[test]
    fn generated_identity_signs_what_it_can_verify() {
        let identity = Identity::generate().expect("entropy available");
        let signature = identity.sign_auth(&nonce(1), "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
        verify_auth(
            &identity.public_key(),
            &nonce(1),
            "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f",
            &signature,
        )
        .expect("valid signature");
    }

    #[test]
    fn signatures_are_bound_to_nonce_and_node_id() {
        let identity = Identity::generate().expect("entropy available");
        let node_id = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";
        let signature = identity.sign_auth(&nonce(1), node_id);

        assert!(verify_auth(&identity.public_key(), &nonce(2), node_id, &signature).is_err());
        assert!(
            verify_auth(
                &identity.public_key(),
                &nonce(1),
                "00000000-0000-4000-8000-000000000000",
                &signature
            )
            .is_err()
        );
    }

    #[test]
    fn another_nodes_signature_is_rejected() {
        let mine = Identity::generate().expect("entropy available");
        let theirs = Identity::generate().expect("entropy available");
        let signature = theirs.sign_auth(&nonce(3), "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
        assert!(
            verify_auth(
                &mine.public_key(),
                &nonce(3),
                "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f",
                &signature
            )
            .is_err()
        );
        assert_ne!(mine.public_key(), theirs.public_key());
    }

    #[test]
    fn private_key_round_trips_through_the_config_form() {
        let identity = Identity::generate().expect("entropy available");
        let private_key = identity.private_key();
        let reloaded = Identity::from_private_key(&private_key);
        assert_eq!(reloaded.public_key(), identity.public_key());
        let encoded: String = private_key.into();
        assert!(encoded.starts_with("ed25519:"));
    }

    #[test]
    fn debug_output_shows_only_the_public_key() {
        let identity = Identity::generate().expect("entropy available");
        let debug = format!("{identity:?}");
        assert!(debug.contains(&identity.public_key().to_string()));
        let private_key: String = identity.private_key().into();
        assert!(!debug.contains(&private_key["ed25519:".len()..]));
    }
}
