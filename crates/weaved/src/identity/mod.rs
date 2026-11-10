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
mod tests;
