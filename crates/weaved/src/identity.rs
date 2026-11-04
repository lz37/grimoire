//! Ed25519 identity: generated once, persisted in the state directory, and used
//! to sign the auth payload.
//!
//! The identity lives in `<state-dir>/identity.toml` with mode 0600 on Unix. It is
//! deliberately not part of the config: the config is the operator's read-only
//! declaration, while `node_id` and the key pair are what a container's writable
//! volume (or a Secret/PVC) has to carry.
//!
//! A config written before that split still carries `node_id`, `public_key` and
//! `private_key`. Those are compatibility inputs: the loader uses them only when
//! the state directory holds no identity yet, writes the result once, and never
//! overwrites an existing file. [`Origin::Migrated`] is what the caller reports as
//! the one-time warning.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use sigil_protocol::{AuthSignature, Nonce, PrivateKey, PublicKey, auth_payload_current};

use crate::config::LegacyIdentity;
use crate::paths;

const SECRET_BYTES: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    #[error("operating system randomness is unavailable: {0}")]
    Random(String),
    #[error("cannot read {path}: {source}")]
    Read {
        path: String,
        source: std::io::Error,
    },
    #[error("cannot write {path}: {source}")]
    Write {
        path: String,
        source: std::io::Error,
    },
    // The parser's own rendering echoes the offending document lines, which hold
    // the private key; only its bare message is retained.
    #[error("cannot parse {path}: {reason}")]
    Parse { path: String, reason: String },
    #[error("cannot encode the identity file: {0}")]
    Encode(#[from] toml::ser::Error),
    #[error("node_id {0:?} is not a UUID")]
    BadNodeId(String),
    #[error("public key in {path} does not match its private key")]
    KeyMismatch { path: String },
    #[error(
        "the config carries public_key but no private_key; a node identity lives in \
         <state-dir>/identity.toml, so remove the key pair from the config"
    )]
    LegacyPublicKeyOnly,
    #[error("{path} already exists; refusing to overwrite (pass --force for a new node identity)")]
    Exists { path: String },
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

/// The node identity the connection loop needs: the wire `node_id` plus the key
/// pair that signs for it. Both halves come from the state directory, so they
/// cannot disagree at runtime.
#[derive(Clone)]
pub struct NodeIdentity {
    node_id: String,
    identity: Identity,
}

impl NodeIdentity {
    /// A brand-new node: a fresh UUID and a fresh key pair.
    pub fn generate() -> Result<Self, IdentityError> {
        Ok(Self {
            node_id: uuid::Uuid::new_v4().to_string(),
            identity: Identity::generate()?,
        })
    }

    /// Build from the pre-state-dir config fields without touching disk.
    ///
    /// A present `node_id` is kept, a present key pair is kept, and whatever is
    /// absent is generated — so a config that only kept its `node_id` still
    /// becomes the same node with a new key. A config that kept only
    /// `public_key` cannot sign and is refused with the instruction that names
    /// the state directory.
    pub fn from_legacy(legacy: &LegacyIdentity) -> Result<Self, IdentityError> {
        if legacy.private_key.is_none() && legacy.public_key.is_some() {
            return Err(IdentityError::LegacyPublicKeyOnly);
        }
        let identity = match &legacy.private_key {
            Some(key) => Identity::from_private_key(key),
            None => Identity::generate()?,
        };
        if let Some(public_key) = &legacy.public_key
            && *public_key != identity.public_key()
        {
            return Err(IdentityError::KeyMismatch {
                path: "the config".to_string(),
            });
        }
        let node_id = match &legacy.node_id {
            Some(node_id) => {
                uuid::Uuid::parse_str(node_id)
                    .map_err(|_| IdentityError::BadNodeId(node_id.clone()))?;
                node_id.clone()
            }
            None => uuid::Uuid::new_v4().to_string(),
        };
        Ok(Self { node_id, identity })
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn public_key(&self) -> PublicKey {
        self.identity.public_key()
    }

    pub fn identity(&self) -> &Identity {
        &self.identity
    }
}

impl std::fmt::Debug for NodeIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "NodeIdentity({}, {})", self.node_id, self.public_key())
    }
}

/// Where a loaded identity came from, so the caller can say so exactly once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// Read from the state directory; nothing changed.
    Existing,
    /// Nothing carried an identity: this start created a new node.
    Created,
    /// The config's legacy fields were moved into the state directory.
    Migrated,
}

/// A loaded identity plus the facts the caller reports at startup.
#[derive(Debug, Clone)]
pub struct LoadedIdentity {
    pub node: NodeIdentity,
    pub origin: Origin,
    pub path: PathBuf,
}

/// The file weaved writes and reads; keys are the same strings the wire uses.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct IdentityFile {
    node_id: String,
    public_key: PublicKey,
    private_key: PrivateKey,
}

/// Load the state directory's identity, or create one.
///
/// Order: an existing file wins over everything; then the config's legacy
/// fields; then a fresh identity. The file is written once and never overwritten,
/// because a second identity is a second node. The state directory is created on
/// demand (0700 on Unix), so a read-only config still starts.
pub fn load_or_create(
    state_dir: &Path,
    legacy: Option<&LegacyIdentity>,
) -> Result<LoadedIdentity, IdentityError> {
    let path = state_dir.join(paths::IDENTITY_FILE_NAME);
    match path.try_exists() {
        Ok(true) => return load(&path),
        Ok(false) => {}
        Err(source) => {
            return Err(IdentityError::Read {
                path: display(&path),
                source,
            });
        }
    }

    let node = match legacy {
        Some(legacy) => NodeIdentity::from_legacy(legacy)?,
        None => NodeIdentity::generate()?,
    };
    let origin = match legacy {
        Some(_) => Origin::Migrated,
        None => Origin::Created,
    };
    match store(state_dir, &node, false) {
        Ok(path) => Ok(LoadedIdentity { node, origin, path }),
        // Another start won the race. Its file is this node's identity: the
        // loser must not overwrite it with a key the sigil never trusted.
        Err(IdentityError::Exists { .. }) => load(&path),
        Err(error) => Err(error),
    }
}

/// Read one identity file.
pub fn load(path: &Path) -> Result<LoadedIdentity, IdentityError> {
    let text = std::fs::read_to_string(path).map_err(|source| IdentityError::Read {
        path: display(path),
        source,
    })?;
    let file: IdentityFile = toml::from_str(&text).map_err(|source| IdentityError::Parse {
        path: display(path),
        reason: source.message().to_string(),
    })?;
    let identity = Identity::from_private_key(&file.private_key);
    if identity.public_key() != file.public_key {
        return Err(IdentityError::KeyMismatch {
            path: display(path),
        });
    }
    uuid::Uuid::parse_str(&file.node_id)
        .map_err(|_| IdentityError::BadNodeId(file.node_id.clone()))?;
    Ok(LoadedIdentity {
        node: NodeIdentity {
            node_id: file.node_id,
            identity,
        },
        origin: Origin::Existing,
        path: path.to_path_buf(),
    })
}

/// Write an identity into `state_dir` with mode 0600, creating the directory.
///
/// `force` is the only way to replace one: it issues a new key, which the sigil
/// has to trust again. Without it an existing file is an error and is left
/// untouched.
pub fn store(state_dir: &Path, node: &NodeIdentity, force: bool) -> Result<PathBuf, IdentityError> {
    let path = state_dir.join(paths::IDENTITY_FILE_NAME);
    create_state_dir(state_dir)?;
    let text = toml::to_string(&IdentityFile {
        node_id: node.node_id.clone(),
        public_key: node.public_key(),
        private_key: node.identity.private_key(),
    })?;

    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if force {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let mut file = options.open(&path).map_err(|source| match source.kind() {
        std::io::ErrorKind::AlreadyExists => IdentityError::Exists {
            path: display(&path),
        },
        _ => IdentityError::Write {
            path: display(&path),
            source,
        },
    })?;

    // A forced rewrite may open a file that was created with wider permissions.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(
            |source| IdentityError::Write {
                path: display(&path),
                source,
            },
        )?;
    }

    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|source| IdentityError::Write {
            path: display(&path),
            source,
        })?;
    Ok(path)
}

/// Create the state directory (and its parents) as owner-only.
fn create_state_dir(state_dir: &Path) -> Result<(), IdentityError> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(state_dir)
        .map_err(|source| IdentityError::Write {
            path: display(state_dir),
            source,
        })
}

fn display(path: &Path) -> String {
    path.display().to_string()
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

    use crate::test_support;

    fn nonce(seed: u8) -> Nonce {
        Nonce::from_bytes([seed; NONCE_BYTES])
    }

    fn legacy() -> LegacyIdentity {
        LegacyIdentity {
            node_id: Some("8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string()),
            public_key: Some(
                PublicKey::parse(
                    "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
                )
                .expect("valid public key"),
            ),
            private_key: Some(
                PrivateKey::parse(
                    "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
                )
                .expect("valid private key"),
            ),
        }
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777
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
    fn private_key_round_trips_through_the_wire_form() {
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

    // ---- the state directory ------------------------------------------

    #[test]
    fn a_created_identity_lives_in_the_state_directory_with_owner_only_mode() {
        let state = test_support::temp_dir("identity-created").join("state");
        let loaded = load_or_create(&state, None).expect("creates");

        assert_eq!(loaded.origin, Origin::Created);
        assert_eq!(loaded.path, state.join(paths::IDENTITY_FILE_NAME));
        assert!(loaded.path.exists());
        assert!(uuid::Uuid::parse_str(loaded.node.node_id()).is_ok());
        #[cfg(unix)]
        assert_eq!(mode(&loaded.path), 0o600, "identity must be owner-only");
        #[cfg(unix)]
        assert_eq!(mode(&state), 0o700, "the state directory is owner-only");
    }

    #[test]
    fn a_second_start_reuses_the_identity_and_changes_nothing() {
        let state = test_support::temp_dir("identity-reuse");
        let first = load_or_create(&state, None).expect("creates");
        let bytes = std::fs::read(&first.path).expect("reads");

        let second = load_or_create(&state, None).expect("loads");
        assert_eq!(second.origin, Origin::Existing);
        assert_eq!(second.node.node_id(), first.node.node_id());
        assert_eq!(second.node.public_key(), first.node.public_key());
        assert_eq!(std::fs::read(&second.path).expect("reads"), bytes);
    }

    #[test]
    fn legacy_fields_migrate_once_and_are_never_rewritten() {
        let state = test_support::temp_dir("identity-migrate");
        let legacy = legacy();

        let first = load_or_create(&state, Some(&legacy)).expect("migrates");
        assert_eq!(first.origin, Origin::Migrated);
        assert_eq!(first.node.node_id(), legacy.node_id.as_deref().unwrap());
        assert_eq!(first.node.public_key(), legacy.public_key.clone().unwrap());
        let bytes = std::fs::read(&first.path).expect("reads");
        #[cfg(unix)]
        assert_eq!(mode(&first.path), 0o600);

        // The second start reports nothing and keeps the migrated identity, even
        // if the config still carries the old fields.
        let second = load_or_create(&state, Some(&legacy)).expect("loads");
        assert_eq!(second.origin, Origin::Existing);
        assert_eq!(second.node.node_id(), first.node.node_id());
        assert_eq!(std::fs::read(&second.path).expect("reads"), bytes);

        // A different legacy key cannot replace the stored identity.
        let other = NodeIdentity::generate().expect("entropy available");
        let stolen = LegacyIdentity {
            node_id: Some(other.node_id().to_string()),
            public_key: Some(other.public_key()),
            private_key: other.identity().private_key().into(),
        };
        let third = load_or_create(&state, Some(&stolen)).expect("loads");
        assert_eq!(third.origin, Origin::Existing);
        assert_eq!(third.node.public_key(), first.node.public_key());
        assert_eq!(std::fs::read(&third.path).expect("reads"), bytes);
    }

    #[test]
    fn a_keyless_config_starts_by_creating_an_identity() {
        // No legacy fields at all is exactly what a current config produces.
        let state = test_support::temp_dir("identity-keyless");
        let loaded = load_or_create(&state, None).expect("creates");
        assert_eq!(loaded.origin, Origin::Created);
        assert!(loaded.path.is_file());
    }

    #[test]
    fn an_existing_identity_is_not_overwritten_without_force() {
        let state = test_support::temp_dir("identity-force");
        let first = load_or_create(&state, None).expect("creates");
        let before = std::fs::read(&first.path).expect("reads");

        let other = NodeIdentity::generate().expect("entropy available");
        let error = store(&state, &other, false).expect_err("refuses to overwrite");
        assert!(matches!(error, IdentityError::Exists { .. }));
        assert_eq!(std::fs::read(&first.path).expect("reads"), before);

        store(&state, &other, true).expect("force replaces the identity");
        let after = load(&first.path).expect("loads");
        assert_eq!(after.node.node_id(), other.node_id());
        assert_ne!(after.node.public_key(), first.node.public_key());
        #[cfg(unix)]
        assert_eq!(mode(&first.path), 0o600, "a forced rewrite is tightened");
    }

    #[test]
    fn a_legacy_node_id_alone_is_kept_and_gets_a_key_pair() {
        let state = test_support::temp_dir("identity-keep-id");
        let legacy = LegacyIdentity {
            node_id: Some("8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string()),
            ..LegacyIdentity::default()
        };
        let loaded = load_or_create(&state, Some(&legacy)).expect("migrates");
        assert_eq!(loaded.origin, Origin::Migrated);
        assert_eq!(
            loaded.node.node_id(),
            "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f"
        );
    }

    #[test]
    fn a_legacy_key_pair_halves_that_disagree_are_refused() {
        let other = NodeIdentity::generate().expect("entropy available");
        let mismatched = LegacyIdentity {
            node_id: None,
            public_key: Some(other.public_key()),
            private_key: legacy().private_key,
        };
        let error = NodeIdentity::from_legacy(&mismatched).expect_err("halves disagree");
        assert!(matches!(error, IdentityError::KeyMismatch { .. }));
        assert_eq!(
            error.to_string(),
            "public key in the config does not match its private key"
        );
    }

    #[test]
    fn a_legacy_public_key_without_the_private_half_is_refused() {
        let legacy = LegacyIdentity {
            public_key: legacy().public_key,
            ..LegacyIdentity::default()
        };
        let error = NodeIdentity::from_legacy(&legacy).expect_err("cannot sign");
        assert!(matches!(error, IdentityError::LegacyPublicKeyOnly));
        assert!(error.to_string().contains("identity.toml"));
    }

    #[test]
    fn a_legacy_node_id_that_is_not_a_uuid_is_refused() {
        let legacy = LegacyIdentity {
            node_id: Some("not-a-uuid".to_string()),
            ..LegacyIdentity::default()
        };
        assert!(matches!(
            NodeIdentity::from_legacy(&legacy),
            Err(IdentityError::BadNodeId(id)) if id == "not-a-uuid"
        ));
    }

    #[test]
    fn an_identity_file_with_disagreeing_halves_is_refused() {
        let state = test_support::temp_dir("identity-file-halves");
        let node = NodeIdentity::generate().expect("entropy available");
        let path = store(&state, &node, false).expect("stores");

        let other = NodeIdentity::generate().expect("entropy available");
        let secret: String = node.identity().private_key().into();
        let text = format!(
            "node_id = {:?}\npublic_key = \"{}\"\nprivate_key = \"{secret}\"\n",
            node.node_id(),
            other.public_key()
        );
        std::fs::write(&path, text).expect("writes");
        let error = load(&path).expect_err("halves disagree");
        assert!(matches!(error, IdentityError::KeyMismatch { .. }));
    }

    #[test]
    fn an_identity_file_with_a_bad_node_id_is_refused() {
        let state = test_support::temp_dir("identity-file-node-id");
        let node = NodeIdentity::generate().expect("entropy available");
        let path = store(&state, &node, false).expect("stores");
        let secret: String = node.identity().private_key().into();
        let text = format!(
            "node_id = \"not-a-uuid\"\npublic_key = \"{}\"\nprivate_key = \"{secret}\"\n",
            node.public_key()
        );
        std::fs::write(&path, text).expect("writes");
        assert!(matches!(load(&path), Err(IdentityError::BadNodeId(_))));
    }

    #[test]
    fn parse_errors_do_not_echo_the_document() {
        let state = test_support::temp_dir("identity-parse-secret");
        let path = state.join(paths::IDENTITY_FILE_NAME);
        std::fs::write(
            &path,
            "private_key = \"ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60\"\nnode_id = ",
        )
        .expect("writes");
        let error = load(&path).expect_err("invalid TOML");
        let message = error.to_string();
        assert!(matches!(error, IdentityError::Parse { .. }));
        assert!(
            !message.contains("9d61b19d"),
            "parse errors must not echo the document: {message}"
        );
    }

    #[test]
    fn the_debug_form_carries_the_node_id_and_only_the_public_key() {
        let node = NodeIdentity::generate().expect("entropy available");
        let debug = format!("{node:?}");
        assert!(debug.contains(node.node_id()));
        assert!(debug.contains(&node.public_key().to_string()));
        let secret: String = node.identity().private_key().into();
        assert!(!debug.contains(&secret["ed25519:".len()..]));
    }
}
