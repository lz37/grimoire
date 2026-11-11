//! Wire protocol for the sigil <-> weaved link.
//!
//! This crate is the single source of truth for the wire contract between the dsh
//! plugin (sigil) and the node agent (weaved): frame types, key/signature encoding
//! rules, the authentication payload, close/error codes, the M1 per-call RPC
//! payload shapes (`fs.*`, `shell.run`), the M2a `workspace.*` shapes with the
//! optional workspace binding on `fs.*` and `shell.run`, the M3a `search.*` pair,
//! the `lsp.diagnostics` method with its per-server write/edit receipts, the
//! `shell.start` and `job.*` background-job family, the `fs.image` byte stream, the
//! `mcp.*` lifecycle, catalog, description and call family, and the node metadata a
//! registry exposes. [`export`] turns those Rust definitions
//! into the TypeScript declarations the plugin consumes, so there is exactly one
//! hand-written copy of the contract.
//!
//! Encoding rules ([`version`], [`keys`], [`nonce`]):
//!
//! - `protocol_version` is the string `"3"`; a peer that speaks `"2"` is refused
//!   at the handshake.
//! - Public and private keys are `ed25519:` followed by 64 lowercase hex characters.
//! - Nonces are 32 random bytes in standard padded base64.
//! - Signatures are 64 raw Ed25519 bytes in standard padded base64.
//! - The signed payload is `raw_nonce || utf8(node_id) || utf8(protocol_version)`.
//!
//! The RPC surface is frozen as shapes ([`rpc`]). Weaved answers `fs.*`
//! (including the `fs.delete` removal), `shell.run`, `shell.start`, the `job.*`
//! family, the M2a `workspace.*` family, the
//! M3a `search.*` pair, `lsp.diagnostics` and the `mcp.*` family; a node says so in
//! `hello.capabilities`, so no caller may assume a node supports a method just
//! because its payload type exists.

pub mod auth;
pub mod error;
pub mod export;
pub mod frame;
pub mod keys;
pub mod node;
pub mod nonce;
pub mod rpc;
pub mod version;

#[cfg(test)]
mod test_fixtures;
