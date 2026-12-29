//! Deterministic TypeScript declarations generated from these Rust wire types.
//!
//! The wire types are the only description of the TypeScript surface: every
//! declaration emitted here is `ts_rs::TS`'s output for a real Rust type,
//! derived next to that type's `Serialize`. A field cannot be added, renamed or
//! retyped for TypeScript without changing what the protocol sends, and a wire
//! type cannot change without changing the generated module.
//!
//! What is hand-written here is what is not a type: the constants table, the
//! `closeReason` helper generated from [`crate::version::close_reason`], the
//! `Frame` alias, and the one discriminator each frame gets from the direction
//! enum's internal tagging. Everything else is ordered ts-rs output.

use ts_rs::{Config, TS};

use crate::error::{
  ErrorCode, ProtocolError, REASON_ALREADY_EXISTS, REASON_NOT_OBSERVED, REASON_STALE_VERSION,
  REASON_WATCH_EXPIRED,
};
use crate::frame::{
  Auth, Cancel, Challenge, Event, FRAME_TYPE_AUTH, FRAME_TYPE_CANCEL, FRAME_TYPE_CHALLENGE,
  FRAME_TYPE_EVENT, FRAME_TYPE_HELLO, FRAME_TYPE_NOTIFY, FRAME_TYPE_REQUEST, FRAME_TYPE_RESPONSE,
  FRAME_TYPE_WELCOME, Heartbeat, Hello, MAX_DESCRIPTION_BYTES, NOTIFY_COMMAND_CANCELLED,
  NOTIFY_COMMAND_CHANNEL_CLOSED, NOTIFY_COMMAND_REQUEST, NOTIFY_CONFIG_CHANGED,
  NOTIFY_JOB_FINISHED, NOTIFY_LSP_EXITED, NOTIFY_MCP_CATALOG_CHANGED, NOTIFY_MCP_IDLE_STOPPED,
  Notify, REASON_METHOD_UNKNOWN, Request, Response, ResponseErrRef, ResponseOkRef, ResultRetention,
  ShellInfo, ShellLimits, SigilToWeaved, WeavedToSigil, Welcome,
};
use crate::keys::{ED25519_PREFIX, PrivateKey, PublicKey};
use crate::node::{MAX_DESCRIPTION_SUMMARY_BYTES, NODE_NAME_REGEX, NodeMeta, NodeStatus};
use crate::nonce::{AuthSignature, Nonce};
use crate::rpc::command::{
  CAPABILITY_COMMAND_BRIDGE, CommandCancelled, CommandChannelClosed, CommandReplyParams,
  CommandRequest, CommandRevokeParams, MAX_COMMAND_CLIENTS, ShellCommands,
};
use crate::rpc::fs::{
  DeleteFailure, DeleteGuard, DeletedEntry, DeletedKind, EntryKind, FsDeleteParams, FsDeleteResult,
  FsEditParams, FsEditResult, FsImageParams, FsImageResult, FsImageTransform, FsListEntry,
  FsListParams, FsListResult, FsPatchParams, FsReadParams, FsReadResult, FsResourceProject,
  FsStatParams, FsStatResult, FsWriteParams, FsWriteResult, ImageMediaType, ListEntryKind,
  PatchApplied, PatchFailure, PatchOperation, PatchReport, PatchTarget, Precondition,
  ReadResolution, WriteOperation,
};
use crate::rpc::job::{
  JobGetParams, JobInfo, JobKillOutcome, JobKillParams, JobKillResult, JobListParams,
  JobListResult, JobListView, JobStatus, JobWaitMode, JobWaitParams, JobWaitResult,
};
use crate::rpc::lsp::{
  FormatStatus, LspAppliedAction, LspCapabilitiesParams, LspCapabilitiesResult,
  LspCodeActionsParams, LspCodeActionsResult, LspDiagnosticFacts, LspDiagnosticsParams,
  LspDiagnosticsResult, LspFileEdits, LspFileOperation, LspFileOperationKind, LspFormat,
  LspHoverResult, LspLocation, LspLocationsResult, LspPoint, LspPositionParams, LspProgress,
  LspProgressKind, LspRange, LspReloadParams, LspReloadResult, LspReloadServer,
  LspRenameFileParams, LspRenameFileResult, LspRenameParams, LspRenameResult, LspRequestParams,
  LspRequestResult, LspServerCapabilities, LspServerHover, LspServerLocations, LspServerStatus,
  LspServerSymbols, LspStatusParams, LspStatusResult, LspSymbol, LspSymbolsParams,
  LspSymbolsResult, LspSync, LspTextEdit,
};
use crate::rpc::mcp::{
  McpCallParams, McpDescribeResult, McpLifecycleResult, McpListParams, McpListResult,
  McpReloadParams, McpResourceContents, McpResourceParams, McpResourceResult, McpResourcesParams,
  McpResourcesResult, McpResult, McpServerResources, McpServerState, McpServerTools,
  McpServersParams, McpSummary, McpToolParams, McpToolSummary,
};
use crate::rpc::methods::METHOD_SPECS;
use crate::rpc::reload::{
  CAPABILITY_SCOPED_RELOAD, REASON_RELOAD_BUSY, REASON_RELOAD_IN_PROGRESS,
  REASON_RELOAD_REVISION_CHANGED, REASON_RELOAD_UNTRACKED_USAGE, ReloadAffectedAgent,
  ReloadCommitParams, ReloadCommitResult, ReloadComponent, ReloadImpact, ReloadImpactComponent,
  ReloadOutcome, ReloadOutcomeComponent, ReloadPreviewParams, ReloadPreviewResult, ReloadStatus,
};
use crate::rpc::result::{
  FactPart, FactPartKind, Facts, IncompleteReason, MAX_RESULT_SUBMISSIONS, ResultInfo,
  ResultListParams, ResultListResult, ResultReadParams, ResultReadResult, ResultReleaseParams,
  ResultReleaseResult,
};
use crate::rpc::search::{
  GrepMode, SearchFileCount, SearchGlobParams, SearchGlobResult, SearchGrepParams,
  SearchGrepResult, SearchGrepRows, SearchLineMatch, SearchPathMatch,
};
use crate::rpc::shared::{
  CONTINUATION_MARK, DEFAULT_RESULT_BYTES, DETAIL_EMPTY, DETAIL_IMAGE_DECODE_FAILED,
  DETAIL_IMAGE_TOO_LARGE, DETAIL_IMAGE_TRANSFORM_INVALID, DETAIL_IMAGE_TRANSFORM_UNSUPPORTED,
  DETAIL_IMAGE_TYPE_MISMATCH, DETAIL_NOT_A_REGULAR_FILE, DETAIL_NOT_ABSOLUTE, DETAIL_NOT_AN_IMAGE,
  DETAIL_NUL, DETAIL_UNSUPPORTED_IMAGE_TYPE, FS_WATCH_TTL_MS, IMAGE_CHUNK_BYTES,
  MAX_DELETE_ENTRIES, MAX_IMAGE_BYTES, MAX_PROGRAM_BYTES, MAX_RETAINED_JOBS, MAX_SEARCH_RESULTS,
  ProgramData, ProgramStatus, REASON_FILE_CHANGED, REASON_JOB_CAPACITY, REASON_JOB_UNKNOWN,
  ReadPage,
};
use crate::rpc::shell::{
  CAPABILITY_SHELL_RESULT_RECOVERY, CAPABILITY_SHELL_SESSION_BASH, CAPABILITY_SHELL_SESSION_PWSH,
  REASON_SHELL_QUEUE_STALE, REASON_SHELL_STATE_LOST, ShellHandoffParams, ShellKind,
  ShellReleaseParams, ShellRunParams, ShellRunResult, ShellStartParams, ShellStartResult,
  ShellState, ShellTail,
};
use crate::rpc::transfer::{
  CAPABILITY_TRANSFER, REASON_TRANSFER_PUBLICATION_UNKNOWN, TRANSFER_CHUNK_BYTES,
  TRANSFER_MAX_ENDPOINTS, TRANSFER_MAX_POSITION, TRANSFER_MAX_TIMEOUT_MS, TRANSFER_PATH_BYTES,
  TransferAbortParams, TransferAbortResult, TransferChunk, TransferDestinationAction,
  TransferDestinationParams, TransferDestinationResult, TransferEntry, TransferGitignore,
  TransferKind, TransferSide, TransferSkip, TransferSourceAction, TransferSourceParams,
  TransferSourceResult,
};
use crate::rpc::workspace::{
  ConfigChange, ConfigChangeFamily, ConfigChangeKind, EnvironmentSource, EnvironmentStatus,
  RequestBinding, WorkspaceCloseParams, WorkspaceEnvironment, WorkspaceIdentityResult,
  WorkspaceInfo, WorkspaceLifecycle, WorkspaceListResult, WorkspaceNameParams, WorkspaceOpenParams,
  WorkspaceReleaseItem, WorkspaceReleaseOutcome, WorkspaceReleaseParams, WorkspaceReleaseResult,
  WorkspaceService, WorkspaceStatus, WorkspaceStatusParams, WorkspaceStatusResult,
  WorkspaceStatusView,
};
use crate::version::{
  CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_OVERLOADED, CLOSE_REPLACED, CLOSE_SHUTDOWN,
  CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS, MAX_FRAME_BYTES, PROTOCOL_VERSION, SIGIL_WS_PATH, close_reason,
};

/// Where the exporter writes by default, relative to the workspace root.
pub const DEFAULT_EXPORT_PATH: &str = "packages/sigil/src/protocol.gen.ts";

const GENERATED_HEADER: &str = "\
// GENERATED by crates/sigil-protocol. Do not edit by hand.
// Written by `pnpm --filter sigil gen:protocol` before the package builds.
// NodeNext-safe: one self-contained ESM module, types plus constants, no relative paths.
";

/// One exported constant, rendered as `export const NAME = value`.
#[derive(Debug, Clone, Copy)]
struct Constant {
  name: &'static str,
  doc: Option<&'static str>,
  emit_doc: bool,
  value: ConstantValue,
}

#[derive(Debug, Clone, Copy)]
enum ConstantValue {
  Text(&'static str),
  Number(u64),
}

const fn text(name: &'static str, value: &'static str) -> Constant {
  Constant {
    name,
    doc: None,
    emit_doc: false,
    value: ConstantValue::Text(value),
  }
}

const fn number(name: &'static str, value: u64) -> Constant {
  Constant {
    name,
    doc: None,
    emit_doc: false,
    value: ConstantValue::Number(value),
  }
}

const fn documented(mut constant: Constant, doc: &'static str) -> Constant {
  constant.doc = Some(doc);
  constant.emit_doc = true;
  constant
}

/// Record documentation without emitting it into the frozen generated module.
const fn recorded(mut constant: Constant, doc: &'static str) -> Constant {
  constant.doc = Some(doc);
  constant
}

/// The exported constants. Order is the emitted order and must stay stable.
fn constants() -> Vec<Constant> {
  let mut all = CONSTANTS.to_vec();
  all.extend(
    METHOD_SPECS
      .iter()
      .map(|spec| recorded(text(spec.constant, spec.wire), spec.documentation)),
  );
  all.extend(CONSTANTS_AFTER_METHODS.iter().copied());
  all
}

const CONSTANTS: &[Constant] = &[
  text("PROTOCOL_VERSION", PROTOCOL_VERSION),
  text("SIGIL_WS_PATH", SIGIL_WS_PATH),
  documented(
    number("HEARTBEAT_PING_INTERVAL_MS", HEARTBEAT_PING_INTERVAL_MS),
    "Milliseconds between sigil WebSocket pings.",
  ),
  documented(
    number("HEARTBEAT_PONG_TIMEOUT_MS", HEARTBEAT_PONG_TIMEOUT_MS),
    "Milliseconds without a pong before the link is considered dead.",
  ),
  documented(
    number("MAX_FRAME_BYTES", MAX_FRAME_BYTES as u64),
    "Largest JSON text message accepted on the sigil WebSocket link.",
  ),
  number("CLOSE_UNAUTHORIZED", CLOSE_UNAUTHORIZED as u64),
  number("CLOSE_VERSION_MISMATCH", CLOSE_VERSION_MISMATCH as u64),
  number("CLOSE_REPLACED", CLOSE_REPLACED as u64),
  number("CLOSE_OVERLOADED", CLOSE_OVERLOADED as u64),
  number("CLOSE_SHUTDOWN", CLOSE_SHUTDOWN as u64),
  number("CLOSE_BAD_FRAME", CLOSE_BAD_FRAME as u64),
  number("CLOSE_NAME_CONFLICT", CLOSE_NAME_CONFLICT as u64),
];

const CONSTANTS_AFTER_METHODS: &[Constant] = &[
  text("NOTIFY_MCP_IDLE_STOPPED", NOTIFY_MCP_IDLE_STOPPED),
  text("NOTIFY_LSP_EXITED", NOTIFY_LSP_EXITED),
  text("NOTIFY_MCP_CATALOG_CHANGED", NOTIFY_MCP_CATALOG_CHANGED),
  text("NOTIFY_CONFIG_CHANGED", NOTIFY_CONFIG_CHANGED),
  text("NOTIFY_JOB_FINISHED", NOTIFY_JOB_FINISHED),
  text("NOTIFY_COMMAND_REQUEST", NOTIFY_COMMAND_REQUEST),
  text(
    "NOTIFY_COMMAND_CHANNEL_CLOSED",
    NOTIFY_COMMAND_CHANNEL_CLOSED,
  ),
  text("NOTIFY_COMMAND_CANCELLED", NOTIFY_COMMAND_CANCELLED),
  text("CAPABILITY_COMMAND_BRIDGE", CAPABILITY_COMMAND_BRIDGE),
  text("CAPABILITY_TRANSFER", CAPABILITY_TRANSFER),
  number("TRANSFER_CHUNK_BYTES", TRANSFER_CHUNK_BYTES as u64),
  number("TRANSFER_PATH_BYTES", TRANSFER_PATH_BYTES as u64),
  number("TRANSFER_MAX_TIMEOUT_MS", TRANSFER_MAX_TIMEOUT_MS),
  number("TRANSFER_MAX_POSITION", TRANSFER_MAX_POSITION),
  number("TRANSFER_MAX_ENDPOINTS", TRANSFER_MAX_ENDPOINTS as u64),
  number(
    "TRANSFER_MAX_ENTRIES",
    crate::rpc::transfer::TRANSFER_MAX_ENTRIES as u64,
  ),
  number(
    "TRANSFER_MAX_DEPTH",
    crate::rpc::transfer::TRANSFER_MAX_DEPTH as u64,
  ),
  text(
    "REASON_TRANSFER_PUBLICATION_UNKNOWN",
    REASON_TRANSFER_PUBLICATION_UNKNOWN,
  ),
  text(
    "CAPABILITY_SHELL_SESSION_BASH",
    CAPABILITY_SHELL_SESSION_BASH,
  ),
  text(
    "CAPABILITY_SHELL_SESSION_PWSH",
    CAPABILITY_SHELL_SESSION_PWSH,
  ),
  text(
    "CAPABILITY_SHELL_RESULT_RECOVERY",
    CAPABILITY_SHELL_RESULT_RECOVERY,
  ),
  text("CAPABILITY_SCOPED_RELOAD", CAPABILITY_SCOPED_RELOAD),
  text("REASON_RELOAD_BUSY", REASON_RELOAD_BUSY),
  text("REASON_RELOAD_IN_PROGRESS", REASON_RELOAD_IN_PROGRESS),
  text(
    "REASON_RELOAD_REVISION_CHANGED",
    REASON_RELOAD_REVISION_CHANGED,
  ),
  text(
    "REASON_RELOAD_UNTRACKED_USAGE",
    REASON_RELOAD_UNTRACKED_USAGE,
  ),
  number("MAX_RESULT_SUBMISSIONS", MAX_RESULT_SUBMISSIONS as u64),
  text("REASON_SHELL_QUEUE_STALE", REASON_SHELL_QUEUE_STALE),
  text("REASON_SHELL_STATE_LOST", REASON_SHELL_STATE_LOST),
  number("MAX_COMMAND_CLIENTS", MAX_COMMAND_CLIENTS as u64),
  number("MAX_PROGRAM_BYTES", MAX_PROGRAM_BYTES),
  documented(
    number("MAX_SEARCH_RESULTS", MAX_SEARCH_RESULTS),
    "Most results one `search.*` call may return.",
  ),
  documented(
    number("MAX_RETAINED_JOBS", MAX_RETAINED_JOBS),
    "Most jobs one node retains; the oldest settled one is evicted.",
  ),
  documented(
    number("DEFAULT_RESULT_BYTES", DEFAULT_RESULT_BYTES),
    "Inline budget of one result; a result within it gets no id.",
  ),
  documented(
    text("CONTINUATION_MARK", CONTINUATION_MARK),
    "Prefix the node puts on every folded continuation line of a result.",
  ),
  documented(
    number("MAX_IMAGE_BYTES", MAX_IMAGE_BYTES),
    "Largest image `fs.image` will read.",
  ),
  documented(
    number("IMAGE_CHUNK_BYTES", IMAGE_CHUNK_BYTES),
    "Raw bytes per `fs.image` event, each base64-encoded on its own.",
  ),
  documented(
    number("MAX_DELETE_ENTRIES", MAX_DELETE_ENTRIES as u64),
    "Most entries one `fs.delete` call may enumerate before it refuses.",
  ),
  text("REASON_METHOD_UNKNOWN", REASON_METHOD_UNKNOWN),
  text("REASON_ALREADY_EXISTS", REASON_ALREADY_EXISTS),
  text("REASON_STALE_VERSION", REASON_STALE_VERSION),
  text("REASON_NOT_OBSERVED", REASON_NOT_OBSERVED),
  text("REASON_WATCH_EXPIRED", REASON_WATCH_EXPIRED),
  documented(
    number("FS_WATCH_TTL_MS", FS_WATCH_TTL_MS),
    "Lifetime of a complete file observation before a guarded mutation requires another read.",
  ),
  text("DETAIL_NOT_A_REGULAR_FILE", DETAIL_NOT_A_REGULAR_FILE),
  text("DETAIL_NOT_ABSOLUTE", DETAIL_NOT_ABSOLUTE),
  text("DETAIL_NUL", DETAIL_NUL),
  text("DETAIL_EMPTY", DETAIL_EMPTY),
  text(
    "DETAIL_UNSUPPORTED_IMAGE_TYPE",
    DETAIL_UNSUPPORTED_IMAGE_TYPE,
  ),
  text("DETAIL_NOT_AN_IMAGE", DETAIL_NOT_AN_IMAGE),
  text("DETAIL_IMAGE_TYPE_MISMATCH", DETAIL_IMAGE_TYPE_MISMATCH),
  text("DETAIL_IMAGE_TOO_LARGE", DETAIL_IMAGE_TOO_LARGE),
  text(
    "DETAIL_IMAGE_TRANSFORM_INVALID",
    DETAIL_IMAGE_TRANSFORM_INVALID,
  ),
  text(
    "DETAIL_IMAGE_TRANSFORM_UNSUPPORTED",
    DETAIL_IMAGE_TRANSFORM_UNSUPPORTED,
  ),
  text("DETAIL_IMAGE_DECODE_FAILED", DETAIL_IMAGE_DECODE_FAILED),
  text("REASON_FILE_CHANGED", REASON_FILE_CHANGED),
  text("REASON_JOB_UNKNOWN", REASON_JOB_UNKNOWN),
  text("REASON_JOB_CAPACITY", REASON_JOB_CAPACITY),
  text("ED25519_PREFIX", ED25519_PREFIX),
  text("NODE_NAME_REGEX", NODE_NAME_REGEX),
  documented(
    number("MAX_DESCRIPTION_BYTES", MAX_DESCRIPTION_BYTES as u64),
    "Longest `hello.description` a node may advertise, in bytes.",
  ),
  documented(
    number(
      "MAX_DESCRIPTION_SUMMARY_BYTES",
      MAX_DESCRIPTION_SUMMARY_BYTES as u64,
    ),
    "Longest `NodeMeta.description_summary` a listing keeps, in UTF-8 bytes.",
  ),
];

/// Doc of the `Frame` alias, which is not a Rust type.
const FRAME_DOC: &str = "Every frame; discriminate on `type`.";

fn ts_string_literal(value: &str) -> String {
  let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
  format!("\"{escaped}\"")
}

/// The one ts-rs configuration this module is generated with.
///
/// `u64`/`i64` wire values are JSON numbers, so `number` is their TypeScript
/// type; ts-rs's default (`bigint`) would describe a value the protocol never
/// sends.
fn ts_config() -> Config {
  Config::new().with_large_int("number")
}

/// `ts-rs` copies doc text verbatim into a `/** ... */` block, so a `*/` inside
/// a doc line ends the comment early and leaves the rest of that line as code.
/// Glob documentation (`src/**/*.ts`) contains exactly that.
///
/// Every doc body `ts-rs` writes ends with a ` */` line, and this module's
/// synthetic constants docs are one-liners, so the terminator of each comment is
/// unambiguous: escape the `*/` occurrences before it and keep it.
fn escape_comment_terminators(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut rest = text;
  while let Some(start) = rest.find("/**") {
    let (head, tail) = rest.split_at(start);
    out.push_str(head);
    let end = match tail.find("\n */") {
      Some(end) => end + 4,
      None => match tail.find("*/") {
        Some(end) => end + 2,
        None => {
          out.push_str(tail);
          return out;
        }
      },
    };
    out.push_str(&escape_comment_body(&tail[..end]));
    rest = &tail[end..];
  }
  out.push_str(rest);
  out
}

/// Escape the `*/` occurrences inside one comment, keeping its terminator.
fn escape_comment_body(comment: &str) -> String {
  match comment.rfind("*/") {
    Some(end) => format!("{}*/", comment[..end].replace("*/", "*\\/")),
    None => comment.to_owned(),
  }
}

fn push_doc(out: &mut String, doc: Option<&str>) {
  if let Some(doc) = doc {
    out.push_str("/** ");
    out.push_str(&doc.replace("*/", "*\\/"));
    out.push_str(" */\n");
  }
}

fn push_constant(out: &mut String, constant: &Constant) {
  if constant.emit_doc {
    push_doc(out, constant.doc);
  }
  match constant.value {
    ConstantValue::Text(value) => out.push_str(&format!(
      "export const {} = {} as const;\n",
      constant.name,
      ts_string_literal(value)
    )),
    ConstantValue::Number(value) => {
      out.push_str(&format!("export const {} = {value};\n", constant.name));
    }
  }
  out.push('\n');
}

/// `closeReason()` is generated from the same Rust table as the close codes, so
/// implementations never keep a second copy of the reason text.
fn push_close_reason(out: &mut String) {
  out.push_str("/** Human-readable close reason. Never machine-parsed. */\n");
  out.push_str("export function closeReason(code: number): string {\n  switch (code) {\n");
  for constant in constants() {
    let ConstantValue::Number(value) = constant.value else {
      continue;
    };
    if !constant.name.starts_with("CLOSE_") {
      continue;
    }
    let code = u16::try_from(value).unwrap_or_default();
    out.push_str(&format!(
      "    case {value}:\n      return {};\n",
      ts_string_literal(close_reason(code))
    ));
  }
  out.push_str(&format!(
    "    default:\n      return {};\n  }}\n}}\n\n",
    ts_string_literal(close_reason(0))
  ));
}

/// Emit one type exactly as `ts-rs` describes it: its doc comment, then
/// `export type Name = ...;`.
fn push_type<T: TS>(out: &mut String, cfg: &Config) {
  if let Some(docs) = T::docs() {
    out.push_str(&escape_comment_terminators(&docs));
  }
  out.push_str("export ");
  out.push_str(&escape_comment_terminators(&T::decl(cfg)));
  out.push('\n');
  out.push('\n');
}

/// The object body `ts-rs` derives for `T`, with `type` added as its first
/// field.
///
/// A frame's `type` discriminator is not a Rust field: serde adds it from the
/// direction enum's `tag = "type"`. The declarations below keep the frames
/// self-contained (a frame interface carries the discriminator its union member
/// has on the wire), so the tag is spliced into the derived body.
fn tagged_body<T: TS>(cfg: &Config, tag: &str) -> String {
  let body = T::inline(cfg);
  let open = body
    .find('{')
    .unwrap_or_else(|| panic!("{} is not a named-field object", std::any::type_name::<T>()));
  let close = body
    .rfind('}')
    .unwrap_or_else(|| panic!("{} is not a named-field object", std::any::type_name::<T>()));
  let fields = body[open + 1..close].trim();
  if fields.is_empty() {
    format!("{{ \"type\": {} }}", ts_string_literal(tag))
  } else {
    format!("{{ \"type\": {}, {fields} }}", ts_string_literal(tag))
  }
}

/// Emit one frame interface: the derived body plus its wire discriminator.
fn push_tagged<T: TS>(out: &mut String, cfg: &Config, tag: &str) {
  if let Some(docs) = T::docs() {
    out.push_str(&escape_comment_terminators(&docs));
  }
  out.push_str(&format!(
    "export type {} = {};\n\n",
    T::name(cfg),
    escape_comment_terminators(&tagged_body::<T>(cfg, tag))
  ));
}

/// One variant of an internally tagged enum, as `ts-rs` derived it.
struct TaggedVariant {
  /// TypeScript name of the variant, e.g. `PreconditionVersion`.
  alias: String,
  /// The discriminator value the variant carries on the wire.
  discriminator: String,
  /// The object body derived for the variant.
  body: String,
}

/// `PascalCase` of a wire spelling: the tag `version` names `Version`.
fn pascal_case(value: &str) -> String {
  value
    .split(['_', '-'])
    .filter(|part| !part.is_empty())
    .map(|part| {
      let mut chars = part.chars();
      match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect::<String>(),
        None => String::new(),
      }
    })
    .collect()
}

/// Split the derived form of an internally tagged enum into one entry per
/// variant.
///
/// `ts-rs` renders such an enum as a union of variant objects, which is exactly
/// the shape this module exposes with one name per variant. The bodies are taken
/// verbatim from `ts-rs`; only the names are added, so a variant cannot be
/// renamed or retyped here. A variant body that is no longer one tagged object
/// (say, a variant that gains a union-typed field) fails the assertion instead of
/// emitting a wrong alias.
fn tagged_variants<T: TS>(cfg: &Config, prefix: &str, tag: &str) -> Vec<TaggedVariant> {
  let type_name = std::any::type_name::<T>();
  let inline = T::inline(cfg);
  let mut variants = Vec::new();
  for member in inline.split(" | ") {
    let body = member.trim();
    let needle = format!("\"{tag}\": ");
    assert_eq!(
      body.matches(needle.as_str()).count(),
      1,
      "{type_name} is not a single `{tag}`-tagged object: {body}"
    );
    let discriminator = body
      .split_once(needle.as_str())
      .and_then(|(_, rest)| rest.strip_prefix('"'))
      .and_then(|rest| rest.split('"').next())
      .unwrap_or_else(|| panic!("{type_name} has an unreadable `{tag}`: {body}"));
    variants.push(TaggedVariant {
      alias: format!("{prefix}{}", pascal_case(discriminator)),
      discriminator: discriminator.to_owned(),
      body: body.to_owned(),
    });
  }
  assert!(!variants.is_empty(), "{type_name} has no variants to name");
  variants
}

/// Variant docs `ts-rs` does not surface. `ts-rs` keeps only container and field
/// docs, so these lines (the doc comments on `rpc::Precondition`'s variants) live
/// here, like the constant docs; the bodies beside them are derived. The `observed`
/// line is the short form: the field-level contract is in the Rust doc, and the
/// union's own comment below carries the rest.
fn precondition_variant_doc(discriminator: &str) -> Option<&'static str> {
  match discriminator {
    "absent" => Some("The path must not exist yet."),
    "version" => Some("The path must still be at exactly this version."),
    "explicit_absent" => Some("Absent guard that publishes only explicit-version evidence."),
    "explicit_version" => Some("Version guard that publishes only explicit-version evidence."),
    "resource_absent" => Some("Internal create-only guard for Skill and Command resources."),
    "observed" => Some(
      "The path must still be at the version this connection last read it at; a path that \
             does not exist yet is created.",
    ),
    _ => None,
  }
}

/// `Precondition` is internally tagged, so `ts-rs` derives its variants inline.
/// The protocol publishes one name per variant, so the derived bodies are lifted
/// into named aliases and the union is rebuilt from those names.
fn push_precondition(out: &mut String, cfg: &Config) {
  let variants = tagged_variants::<Precondition>(cfg, "Precondition", "kind");
  let mut aliases = Vec::with_capacity(variants.len());
  for variant in &variants {
    push_doc(out, precondition_variant_doc(&variant.discriminator));
    out.push_str(&format!(
      "export type {} = {};\n\n",
      variant.alias,
      escape_comment_terminators(&variant.body)
    ));
    aliases.push(variant.alias.clone());
  }
  if let Some(docs) = Precondition::docs() {
    out.push_str(&escape_comment_terminators(&docs));
  }
  out.push_str(&format!(
    "export type Precondition = {};\n\n",
    aliases.join(" | ")
  ));
}

/// Variant docs for `FsImageTransform`, for the same reason
/// [`precondition_variant_doc`] exists: `ts-rs` keeps container and field docs,
/// and these are the variant-level contract lines.
fn image_transform_variant_doc(discriminator: &str) -> Option<&'static str> {
  match discriminator {
    "rect" => Some("Crop exactly `width`x`height` display pixels starting at `x`,`y`."),
    "scale" => Some("Resize the whole image by `scale`, keeping the aspect ratio."),
    _ => None,
  }
}

/// `FsImageTransform` is internally tagged like `Precondition`, so its variants
/// get the same treatment: one published name per variant, and a union rebuilt
/// from those names.
fn push_image_transform(out: &mut String, cfg: &Config) {
  let variants = tagged_variants::<FsImageTransform>(cfg, "FsImageTransform", "kind");
  let mut aliases = Vec::with_capacity(variants.len());
  for variant in &variants {
    push_doc(out, image_transform_variant_doc(&variant.discriminator));
    out.push_str(&format!(
      "export type {} = {};\n\n",
      variant.alias,
      escape_comment_terminators(&variant.body)
    ));
    aliases.push(variant.alias.clone());
  }
  if let Some(docs) = FsImageTransform::docs() {
    out.push_str(&escape_comment_terminators(&docs));
  }
  out.push_str(&format!(
    "export type FsImageTransform = {};\n\n",
    aliases.join(" | ")
  ));
}

/// Every type the module exports, in emitted order.
fn push_declarations(out: &mut String, cfg: &Config) {
  // Encoded keys, nonces and signatures are strings on the wire.
  push_type::<PublicKey>(out, cfg);
  push_type::<PrivateKey>(out, cfg);
  push_type::<Nonce>(out, cfg);
  push_type::<AuthSignature>(out, cfg);

  // Handshake and frame payloads.
  push_type::<ShellInfo>(out, cfg);
  push_type::<ShellLimits>(out, cfg);
  push_type::<Heartbeat>(out, cfg);
  push_type::<ResultRetention>(out, cfg);
  push_tagged::<Hello>(out, cfg, FRAME_TYPE_HELLO);
  push_tagged::<Challenge>(out, cfg, FRAME_TYPE_CHALLENGE);
  push_tagged::<Auth>(out, cfg, FRAME_TYPE_AUTH);
  push_tagged::<Welcome>(out, cfg, FRAME_TYPE_WELCOME);
  push_type::<RequestBinding>(out, cfg);
  push_tagged::<Request>(out, cfg, FRAME_TYPE_REQUEST);
  push_tagged::<Event>(out, cfg, FRAME_TYPE_EVENT);
  push_tagged::<Notify>(out, cfg, FRAME_TYPE_NOTIFY);
  push_tagged::<Cancel>(out, cfg, FRAME_TYPE_CANCEL);
  push_tagged::<ResponseOkRef<'static>>(out, cfg, FRAME_TYPE_RESPONSE);
  push_tagged::<ResponseErrRef<'static>>(out, cfg, FRAME_TYPE_RESPONSE);
  push_type::<ProtocolError>(out, cfg);
  push_type::<NodeMeta>(out, cfg);

  // Per-call payloads.
  push_type::<ProgramStatus>(out, cfg);
  push_type::<ProgramData>(out, cfg);
  push_type::<FsStatParams>(out, cfg);
  push_type::<FsStatResult>(out, cfg);
  push_type::<FsListParams>(out, cfg);
  push_type::<FsListEntry>(out, cfg);
  push_type::<FsListResult>(out, cfg);
  push_type::<FsReadParams>(out, cfg);
  push_type::<FsReadResult>(out, cfg);
  push_type::<FsWriteParams>(out, cfg);
  push_type::<LspSync>(out, cfg);
  push_type::<LspFormat>(out, cfg);
  push_type::<FsWriteResult>(out, cfg);
  push_type::<FsEditParams>(out, cfg);
  push_type::<FsEditResult>(out, cfg);
  push_type::<DeleteGuard>(out, cfg);
  push_type::<PatchOperation>(out, cfg);
  push_type::<PatchApplied>(out, cfg);
  push_type::<PatchFailure>(out, cfg);
  push_type::<PatchTarget>(out, cfg);
  push_type::<PatchReport>(out, cfg);
  push_type::<FsPatchParams>(out, cfg);
  push_type::<ShellHandoffParams>(out, cfg);
  push_type::<EnvironmentSource>(out, cfg);
  push_type::<FsDeleteParams>(out, cfg);
  push_type::<DeletedEntry>(out, cfg);
  push_type::<DeleteFailure>(out, cfg);
  push_type::<FsDeleteResult>(out, cfg);
  push_type::<TransferSide>(out, cfg);
  push_type::<TransferKind>(out, cfg);
  push_type::<TransferEntry>(out, cfg);
  push_type::<TransferSkip>(out, cfg);
  push_type::<TransferGitignore>(out, cfg);
  push_type::<TransferChunk>(out, cfg);
  push_type::<TransferSourceAction>(out, cfg);
  push_type::<TransferSourceParams>(out, cfg);
  push_type::<TransferSourceResult>(out, cfg);
  push_type::<TransferDestinationAction>(out, cfg);
  push_type::<TransferDestinationParams>(out, cfg);
  push_type::<TransferDestinationResult>(out, cfg);
  push_type::<TransferAbortParams>(out, cfg);
  push_type::<TransferAbortResult>(out, cfg);
  push_type::<Facts>(out, cfg);
  push_type::<FactPart>(out, cfg);
  push_type::<ShellTail>(out, cfg);
  push_type::<ShellCommands>(out, cfg);
  push_type::<CommandRequest>(out, cfg);
  push_type::<CommandChannelClosed>(out, cfg);
  push_type::<CommandCancelled>(out, cfg);
  push_type::<CommandRevokeParams>(out, cfg);
  push_type::<CommandReplyParams>(out, cfg);
  push_type::<ShellState>(out, cfg);
  push_type::<ShellRunParams>(out, cfg);
  push_type::<ShellRunResult>(out, cfg);
  push_type::<ShellStartParams>(out, cfg);
  push_type::<ShellStartResult>(out, cfg);
  push_type::<ShellReleaseParams>(out, cfg);
  push_type::<JobInfo>(out, cfg);
  push_type::<JobListParams>(out, cfg);
  push_type::<JobListView>(out, cfg);
  push_type::<JobListResult>(out, cfg);
  push_type::<JobGetParams>(out, cfg);
  push_type::<JobKillParams>(out, cfg);
  push_type::<JobKillResult>(out, cfg);
  push_type::<JobWaitParams>(out, cfg);
  push_type::<JobWaitResult>(out, cfg);
  push_type::<ResultReadParams>(out, cfg);
  push_type::<ResultReadResult>(out, cfg);
  push_type::<ResultInfo>(out, cfg);
  push_type::<ResultListParams>(out, cfg);
  push_type::<ResultListResult>(out, cfg);
  push_type::<ResultReleaseParams>(out, cfg);
  push_type::<ResultReleaseResult>(out, cfg);
  push_type::<FsImageParams>(out, cfg);
  push_image_transform(out, cfg);
  push_type::<FsImageResult>(out, cfg);
  push_type::<ConfigChangeFamily>(out, cfg);
  push_type::<ConfigChangeKind>(out, cfg);
  push_type::<ConfigChange>(out, cfg);
  push_type::<WorkspaceService>(out, cfg);
  push_type::<WorkspaceInfo>(out, cfg);
  push_type::<WorkspaceOpenParams>(out, cfg);
  push_type::<WorkspaceNameParams>(out, cfg);
  push_type::<WorkspaceIdentityResult>(out, cfg);
  push_type::<WorkspaceStatusParams>(out, cfg);
  push_type::<WorkspaceStatusResult>(out, cfg);
  push_type::<WorkspaceStatusView>(out, cfg);
  push_type::<WorkspaceCloseParams>(out, cfg);
  push_type::<WorkspaceReleaseParams>(out, cfg);
  push_type::<WorkspaceReleaseItem>(out, cfg);
  push_type::<WorkspaceReleaseResult>(out, cfg);
  push_type::<WorkspaceListResult>(out, cfg);
  push_type::<SearchGlobParams>(out, cfg);
  push_type::<SearchPathMatch>(out, cfg);
  push_type::<SearchGlobResult>(out, cfg);
  push_type::<SearchGrepParams>(out, cfg);
  push_type::<GrepMode>(out, cfg);
  push_type::<SearchFileCount>(out, cfg);
  push_type::<SearchGrepRows>(out, cfg);
  push_type::<SearchLineMatch>(out, cfg);
  push_type::<SearchGrepResult>(out, cfg);
  push_type::<LspDiagnosticsParams>(out, cfg);
  push_type::<LspDiagnosticFacts>(out, cfg);
  push_type::<LspDiagnosticsResult>(out, cfg);
  push_type::<ReadPage>(out, cfg);
  push_type::<LspPositionParams>(out, cfg);
  push_type::<LspPoint>(out, cfg);
  push_type::<LspRange>(out, cfg);
  push_type::<LspLocation>(out, cfg);
  push_type::<LspServerLocations>(out, cfg);
  push_type::<LspLocationsResult>(out, cfg);
  push_type::<LspServerHover>(out, cfg);
  push_type::<LspHoverResult>(out, cfg);
  push_type::<LspSymbolsParams>(out, cfg);
  push_type::<LspSymbol>(out, cfg);
  push_type::<LspServerSymbols>(out, cfg);
  push_type::<LspSymbolsResult>(out, cfg);
  push_type::<LspTextEdit>(out, cfg);
  push_type::<LspFileEdits>(out, cfg);
  push_type::<LspFileOperation>(out, cfg);
  push_type::<LspCodeActionsParams>(out, cfg);
  push_type::<LspAppliedAction>(out, cfg);
  push_type::<LspCodeActionsResult>(out, cfg);
  push_type::<LspRenameParams>(out, cfg);
  push_type::<LspRenameResult>(out, cfg);
  push_type::<LspRenameFileParams>(out, cfg);
  push_type::<LspRenameFileResult>(out, cfg);
  push_type::<LspRequestParams>(out, cfg);
  push_type::<LspRequestResult>(out, cfg);
  push_type::<LspProgress>(out, cfg);
  push_type::<LspStatusParams>(out, cfg);
  push_type::<LspServerStatus>(out, cfg);
  push_type::<LspStatusResult>(out, cfg);
  push_type::<LspCapabilitiesParams>(out, cfg);
  push_type::<LspServerCapabilities>(out, cfg);
  push_type::<LspCapabilitiesResult>(out, cfg);
  push_type::<LspReloadParams>(out, cfg);
  push_type::<LspReloadServer>(out, cfg);
  push_type::<LspReloadResult>(out, cfg);
  push_type::<McpServersParams>(out, cfg);
  push_type::<McpServerState>(out, cfg);
  push_type::<McpLifecycleResult>(out, cfg);
  push_type::<McpToolSummary>(out, cfg);
  push_type::<McpServerTools>(out, cfg);
  push_type::<McpListParams>(out, cfg);
  push_type::<McpListResult>(out, cfg);
  push_type::<McpReloadParams>(out, cfg);
  push_type::<McpToolParams>(out, cfg);
  push_type::<McpDescribeResult>(out, cfg);
  push_type::<McpCallParams>(out, cfg);
  push_type::<McpResourcesParams>(out, cfg);
  push_type::<McpServerResources>(out, cfg);
  push_type::<McpResourcesResult>(out, cfg);
  push_type::<McpResourceParams>(out, cfg);
  push_type::<McpResourceContents>(out, cfg);
  push_type::<McpResourceResult>(out, cfg);
  push_type::<McpResult>(out, cfg);
  push_type::<McpSummary>(out, cfg);
  push_type::<ReloadComponent>(out, cfg);
  push_type::<ReloadPreviewParams>(out, cfg);
  push_type::<ReloadCommitParams>(out, cfg);
  push_type::<ReloadImpactComponent>(out, cfg);
  push_type::<ReloadImpact>(out, cfg);
  push_type::<ReloadAffectedAgent>(out, cfg);
  push_type::<ReloadPreviewResult>(out, cfg);
  push_type::<ReloadOutcomeComponent>(out, cfg);
  push_type::<ReloadStatus>(out, cfg);
  push_type::<ReloadOutcome>(out, cfg);
  push_type::<ReloadCommitResult>(out, cfg);

  // Wire enums: literal unions.
  push_type::<ErrorCode>(out, cfg);
  push_type::<NodeStatus>(out, cfg);
  push_type::<EntryKind>(out, cfg);
  push_type::<ListEntryKind>(out, cfg);
  push_type::<ReadResolution>(out, cfg);
  push_type::<WriteOperation>(out, cfg);
  push_type::<DeletedKind>(out, cfg);
  push_type::<FormatStatus>(out, cfg);
  push_type::<LspProgressKind>(out, cfg);
  push_type::<LspFileOperationKind>(out, cfg);
  push_type::<ShellKind>(out, cfg);
  push_type::<EnvironmentStatus>(out, cfg);
  push_type::<WorkspaceStatus>(out, cfg);
  push_type::<WorkspaceLifecycle>(out, cfg);
  push_type::<WorkspaceReleaseOutcome>(out, cfg);
  push_type::<JobStatus>(out, cfg);
  push_type::<JobKillOutcome>(out, cfg);
  push_type::<JobWaitMode>(out, cfg);
  push_type::<IncompleteReason>(out, cfg);
  push_type::<FactPartKind>(out, cfg);
  push_type::<ImageMediaType>(out, cfg);

  // Unions of the payloads above.
  push_type::<WorkspaceEnvironment>(out, cfg);
  push_type::<FsResourceProject>(out, cfg);
  push_precondition(out, cfg);
  push_type::<Response>(out, cfg);
  push_type::<SigilToWeaved>(out, cfg);
  push_type::<WeavedToSigil>(out, cfg);

  push_doc(out, Some(FRAME_DOC));
  out.push_str(&format!(
    "export type Frame = {} | {};\n\n",
    <WeavedToSigil as TS>::name(cfg),
    <SigilToWeaved as TS>::name(cfg)
  ));
}

/// Render the generated TypeScript module. Deterministic: same input, same bytes.
pub fn protocol_ts() -> String {
  let cfg = ts_config();
  let mut out = String::new();
  out.push_str(GENERATED_HEADER);
  out.push('\n');
  for constant in constants() {
    push_constant(&mut out, &constant);
  }
  push_close_reason(&mut out);
  push_declarations(&mut out, &cfg);
  while out.ends_with("\n\n") {
    out.pop();
  }
  if !out.ends_with('\n') {
    out.push('\n');
  }
  // ts-rs pads some multiline declarations with spaces before the newline.
  // Keep its declarations verbatim otherwise, but never emit diff-unclean
  // trailing whitespace into the generated source.
  out = out
    .lines()
    .map(str::trim_end)
    .collect::<Vec<_>>()
    .join("\n");
  out.push('\n');
  out
}

#[cfg(test)]
mod tests;
