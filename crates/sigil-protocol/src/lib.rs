//! Wire protocol for the sigil <-> weaved link (M0a slice).
//!
//! This crate is the single source of truth for the wire contract between the dsh
//! plugin (sigil) and the node agent (weaved): frame types, key/signature encoding
//! rules, the authentication payload, close/error codes and the node metadata a
//! registry exposes. [`export`] turns those Rust definitions into the TypeScript
//! declarations the plugin consumes, so there is exactly one hand-written copy of
//! the contract.
//!
//! Encoding rules ([`version`], [`keys`], [`nonce`]):
//!
//! - `protocol_version` is the string `"0"`.
//! - Public and private keys are `ed25519:` followed by 64 lowercase hex characters.
//! - Nonces are 32 random bytes in standard padded base64.
//! - Signatures are 64 raw Ed25519 bytes in standard padded base64.
//! - The signed payload is `raw_nonce || utf8(node_id) || utf8(protocol_version)`.

pub mod auth;
pub mod error;
pub mod export;
pub mod frame;
pub mod keys;
pub mod node;
pub mod nonce;
pub mod version;

pub use auth::{auth_payload, auth_payload_current};
pub use error::{ErrorCode, ProtocolError};
pub use export::{DEFAULT_EXPORT_PATH, protocol_ts};
pub use frame::{
    Auth, Challenge, FRAME_TYPE_AUTH, FRAME_TYPE_CHALLENGE, FRAME_TYPE_HELLO, FRAME_TYPE_REQUEST,
    FRAME_TYPE_RESPONSE, FRAME_TYPE_WELCOME, Heartbeat, Hello, METHOD_NODE_PING,
    REASON_METHOD_UNKNOWN, Request, Response, ShellInfo, SigilToWeaved, WeavedToSigil, Welcome,
};
pub use keys::{
    ED25519_KEY_BYTES, ED25519_KEY_HEX_LEN, ED25519_PREFIX, KeyError, PrivateKey, PublicKey,
    decode_lower_hex, encode_lower_hex,
};
pub use node::{NODE_NAME_REGEX, NodeMeta, NodeNameError, NodeStatus, validate_node_name};
pub use nonce::{AuthSignature, Base64ValueError, NONCE_BYTES, Nonce, SIGNATURE_BYTES};
pub use version::{
    CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_OVERLOADED, CLOSE_REPLACED, CLOSE_SHUTDOWN,
    CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS,
    HEARTBEAT_PONG_TIMEOUT_MS, PROTOCOL_VERSION, SIGIL_WS_PATH, close_reason,
    is_compatible_version,
};
