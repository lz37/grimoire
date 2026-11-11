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

pub use auth::{auth_payload, auth_payload_current};
pub use error::{
    ErrorCode, ProtocolError, REASON_ALREADY_EXISTS, REASON_NOT_OBSERVED, REASON_STALE_VERSION,
    REASON_WATCH_EXPIRED,
};
pub use export::{DEFAULT_EXPORT_PATH, protocol_ts};
pub use frame::{
    Auth, Cancel, Challenge, Event, FRAME_TYPE_AUTH, FRAME_TYPE_CANCEL, FRAME_TYPE_CHALLENGE,
    FRAME_TYPE_EVENT, FRAME_TYPE_HELLO, FRAME_TYPE_NOTIFY, FRAME_TYPE_REQUEST, FRAME_TYPE_RESPONSE,
    FRAME_TYPE_WELCOME, Heartbeat, Hello, MAX_DESCRIPTION_BYTES, NOTIFY_JOB_FINISHED,
    NOTIFY_LSP_EXITED, NOTIFY_MCP_CATALOG_CHANGED, NOTIFY_MCP_IDLE_STOPPED, Notify,
    REASON_METHOD_UNKNOWN, Request, Response, ShellInfo, SigilToWeaved, WeavedToSigil, Welcome,
};
pub use keys::{
    ED25519_KEY_BYTES, ED25519_KEY_HEX_LEN, ED25519_PREFIX, KeyError, PrivateKey, PublicKey,
    decode_lower_hex, encode_lower_hex,
};
pub use node::{
    MAX_DESCRIPTION_SUMMARY_BYTES, NODE_NAME_REGEX, NodeMeta, NodeNameError, NodeStatus,
    validate_node_name,
};
pub use nonce::{AuthSignature, Base64ValueError, NONCE_BYTES, Nonce, SIGNATURE_BYTES};
pub use rpc::{
    CONTINUATION_MARK, DEFAULT_RESULT_BYTES, DETAIL_EMPTY, DETAIL_IMAGE_TOO_LARGE,
    DETAIL_IMAGE_TYPE_MISMATCH, DETAIL_LINE_TOO_LONG, DETAIL_NOT_A_REGULAR_FILE,
    DETAIL_NOT_ABSOLUTE, DETAIL_NOT_AN_IMAGE, DETAIL_NOT_UTF8, DETAIL_NUL,
    DETAIL_UNSUPPORTED_IMAGE_TYPE, DeleteFailure, DeletedEntry, DeletedKind, EntryKind,
    EnvironmentStatus, FactPart, FactPartKind, Facts, FormatStatus, FsDeleteParams, FsDeleteResult,
    FsEditParams, FsEditResult, FsImageParams, FsImageResult, FsListEntry, FsListParams,
    FsListResult, FsReadParams, FsReadResult, FsStatParams, FsStatResult, FsWriteParams,
    FsWriteResult, IMAGE_CHUNK_BYTES, ImageMediaType, IncompleteReason, JobGetParams, JobInfo,
    JobKillOutcome, JobKillParams, JobKillResult, JobListParams, JobListResult, JobStatus,
    ListEntryKind, LspDiagnosticsParams, LspDiagnosticsResult, LspFormat, LspHoverResult,
    LspHoverServer, LspLocation, LspLocationsResult, LspLocationsServer, LspPoint,
    LspPositionParams, LspRange, LspServerDiagnostics, LspSync, MAX_DELETE_ENTRIES,
    MAX_IMAGE_BYTES, MAX_LIST_ENTRIES, MAX_RETAINED_JOBS, MAX_SEARCH_RESULTS, METHOD_FS_DELETE,
    METHOD_FS_EDIT, METHOD_FS_IMAGE, METHOD_FS_LIST, METHOD_FS_READ, METHOD_FS_STAT,
    METHOD_FS_WRITE, METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST, METHOD_LSP_DEFINITION,
    METHOD_LSP_DIAGNOSTICS, METHOD_LSP_HOVER, METHOD_LSP_REFERENCES, METHOD_MCP_CALL,
    METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESOURCE, METHOD_MCP_RESOURCES,
    METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP, METHOD_NAMES, METHOD_NODE_DESCRIBE,
    METHOD_NODE_PING, METHOD_RESULT_LIST, METHOD_RESULT_READ, METHOD_RESULT_RELEASE,
    METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, METHOD_SHELL_RUN, METHOD_SHELL_START, METHOD_SPECS,
    METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN, METHOD_WORKSPACE_RELOAD,
    METHOD_WORKSPACE_STATUS, METHODS, McpCallParams, McpLifecycleResult, McpListParams,
    McpListResult, McpResourceContents, McpResourceParams, McpResourceResult, McpResourcesParams,
    McpResourcesResult, McpResult, McpServerResources, McpServerState, McpServerTools,
    McpServersParams, McpSummary, McpToolParams, McpToolSummary, Method, MethodSpec,
    NodeDescribeParams, NodeDescribeResult, Precondition, REASON_FILE_CHANGED,
    REASON_INVALID_PARAMS, REASON_INVALID_SELECTOR, REASON_IO_ERROR, REASON_JOB_CAPACITY,
    REASON_JOB_UNKNOWN, REASON_SELECTOR_UNSUPPORTED, REASON_TASK_FAILED, RESULT_PAGE_BYTES,
    ReadResolution, ResultInfo, ResultListParams, ResultListResult, ResultReadParams,
    ResultReadResult, ResultReleaseParams, ResultReleaseResult, SearchGlobParams, SearchGlobResult,
    SearchGrepParams, SearchGrepResult, SearchLineMatch, SearchPathMatch, ShellKind,
    ShellRunParams, ShellRunResult, ShellStartParams, ShellStartResult, ShellTail,
    WorkspaceEnvironment, WorkspaceInfo, WorkspaceListParams, WorkspaceListResult,
    WorkspaceNameParams, WorkspaceOpenParams, WorkspaceService, WorkspaceStatus, WriteOperation,
};
pub use version::{
    CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_OVERLOADED, CLOSE_REPLACED, CLOSE_SHUTDOWN,
    CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS,
    HEARTBEAT_PONG_TIMEOUT_MS, MAX_FRAME_BYTES, PROTOCOL_VERSION, SIGIL_WS_PATH, close_reason,
    is_compatible_version,
};
