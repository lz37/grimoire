//! Sample values shared by this crate's tests.

use crate::keys::PublicKey;

/// The Ed25519 public key every sample frame carries.
///
/// One key for every module that needs a `pubkey`: a fixture is not the thing a
/// test asserts, and a second spelling of it would only make a diff look like a
/// protocol change.
pub(crate) fn public_key() -> PublicKey {
    PublicKey::parse("ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        .expect("valid sample key")
}
