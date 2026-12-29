use std::collections::BTreeMap;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::*;
use crate::error::{ErrorCode, ProtocolError};
use crate::frame::{
  Auth, Cancel, Challenge, Event, Heartbeat, Hello, Notify, Request, Response, ResultRetention,
  ShellInfo, SigilToWeaved, WeavedToSigil, Welcome,
};
use crate::keys::ED25519_KEY_BYTES;
use crate::node::{NodeMeta, NodeStatus};
use crate::nonce::{AuthSignature, NONCE_BYTES, Nonce, SIGNATURE_BYTES};
use crate::rpc::command::{
  CommandCancelled, CommandChannelClosed, CommandReplyParams, CommandRequest, CommandRevokeParams,
  ShellCommands,
};
use crate::rpc::fs::{
  DeleteFailure, DeleteGuard, DeletedEntry, DeletedKind, EntryKind, FsDeleteParams, FsDeleteResult,
  FsEditParams, FsEditResult, FsImageParams, FsImageResult, FsImageTransform, FsPatchParams,
  FsReadParams, FsReadResult, FsStatParams, FsStatResult, FsWriteParams, FsWriteResult,
  ImageMediaType, PatchApplied, PatchFailure, PatchOperation, PatchReport, PatchTarget,
  Precondition, ReadResolution, WriteOperation,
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
  McpReloadParams, McpServerState, McpServerTools, McpServersParams, McpToolParams, McpToolSummary,
};
use crate::rpc::result::{
  FactPart, FactPartKind, Facts, IncompleteReason, ResultInfo, ResultListParams, ResultListResult,
  ResultReadParams, ResultReadResult, ResultReleaseParams, ResultReleaseResult,
};
use crate::rpc::search::{
  GrepMode, SearchFileCount, SearchGlobParams, SearchGlobResult, SearchGrepParams,
  SearchGrepResult, SearchGrepRows, SearchLineMatch, SearchPathMatch,
};
use crate::rpc::shared::{ProgramData, ProgramStatus, ReadPage};
use crate::rpc::shell::{
  ShellHandoffParams, ShellKind, ShellReleaseParams, ShellRunParams, ShellRunResult,
  ShellStartParams, ShellStartResult, ShellState, ShellTail,
};
use crate::rpc::workspace::{
  RequestBinding, WorkspaceCloseParams, WorkspaceIdentityResult, WorkspaceInfo, WorkspaceLifecycle,
  WorkspaceListResult, WorkspaceNameParams, WorkspaceOpenParams, WorkspaceReleaseItem,
  WorkspaceReleaseOutcome, WorkspaceReleaseParams, WorkspaceReleaseResult, WorkspaceService,
  WorkspaceStatus, WorkspaceStatusParams, WorkspaceStatusResult, WorkspaceStatusView,
};
use crate::test_fixtures::public_key;
use crate::version::{
  CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_OVERLOADED, CLOSE_REPLACED, CLOSE_SHUTDOWN,
  CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS, PROTOCOL_VERSION, close_reason,
};

const NODE_ID: &str = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";

mod declarations;
mod enums;
mod fields;
mod frames;
mod output;
mod table;
mod transfer;

use table::samples;

const REQUEST_ID: &str = "01JBQ6Z3K8V7Q2N4M5X6P7R8S9";

fn to_json<T: Serialize>(value: T) -> Value {
  serde_json::to_value(value).expect("sample serialises")
}

fn accepts<T: DeserializeOwned>(value: &Value) -> bool {
  serde_json::from_value::<T>(value.clone()).is_ok()
}

fn hello() -> Box<Hello> {
  let mut shells = BTreeMap::new();
  shells.insert(
    "pwsh".to_string(),
    ShellInfo {
      available: true,
      path: Some("pwsh.exe".to_string()),
    },
  );
  shells.insert(
    "bash".to_string(),
    ShellInfo {
      available: false,
      path: None,
    },
  );
  Box::new(Hello {
    protocol_version: PROTOCOL_VERSION.to_string(),
    node_id: NODE_ID.to_string(),
    name: "win-box".to_string(),
    description: "Windows build box for the dsh link".to_string(),
    machine: "desk-1".to_string(),
    agents_root: Some("C:\\Users\\dev\\.agents".to_string()),
    result_retention: Some(ResultRetention {
      store_id: None,
      idle_ttl_ms: 3_600_000,
      max_lifetime_ms: 86_400_000,
    }),
    pubkey: public_key(),
    os: "windows".to_string(),
    arch: "x86_64".to_string(),
    shells,
    default_workdir: Some("/tmp/project".to_string()),
    shell_limits: Some(ShellLimits {
      node_scope_enabled: true,
      default_shell: ShellKind::Bash,
      max_output_bytes: 4095,
      output_ceiling_bytes: 8192,
    }),
    capabilities: Vec::new(),
  })
}

fn workspace_info() -> WorkspaceInfo {
  WorkspaceInfo {
    name: "proj".to_string(),
    path: "/home/dev/proj".to_string(),
    status: WorkspaceStatus::Degraded,
    lifecycle: WorkspaceLifecycle::Open,
    holder_count: 1,
    lsp: vec![WorkspaceService {
      server: "rust-analyzer".to_string(),
      status: WorkspaceStatus::Running,
    }],
    mcp: vec![WorkspaceService {
      server: "codegraph".to_string(),
      status: WorkspaceStatus::Stopped,
    }],
    environment: Some(WorkspaceEnvironment {
      source: crate::rpc::workspace::EnvironmentSource::Direnv,
      direnv: true,
      status: EnvironmentStatus::Resolved,
    }),
    registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
  }
}

fn job(status: JobStatus) -> JobInfo {
  JobInfo {
    id: "3-1k".to_string(),
    kind: ShellKind::Bash,
    label: "pnpm dev".to_string(),
    description: None,
    status,
    detail: None,
    started_at: 1_761_800_000_000,
    finished_at: None,
    bytes: 4096,
    lines: 42,
    exit_code: Some(0),
  }
}

/// One serialised Rust value per generated object, with the deserialiser for
/// that same Rust type so the declaration can be checked against serde in
/// both directions.
struct Sample {
  name: &'static str,
  json: Value,
  accepts: fn(&Value) -> bool,
  reserialize: fn(&Value) -> Value,
}

fn sample<T: Serialize + DeserializeOwned + 'static>(name: &'static str, value: T) -> Sample {
  Sample {
    name,
    json: to_json(value),
    accepts: accepts::<T>,
    reserialize: |value| {
      to_json(
        serde_json::from_value::<T>(value.clone())
          .unwrap_or_else(|error| panic!("sample value is rejected by serde: {error}")),
      )
    },
  }
}

/// Declarations the sample table does not cover: string aliases, literal
/// unions, the tagged-variant aliases, and the unions built from the objects
/// above. Each is asserted by its own test.
const DEDICATED_TEST_DECLARATIONS: &[&str] = &[
  "PublicKey",
  "PrivateKey",
  "Nonce",
  "AuthSignature",
  "ErrorCode",
  "NodeStatus",
  "EntryKind",
  "ListEntryKind",
  "ReadResolution",
  "WriteOperation",
  "DeletedKind",
  "GrepMode",
  "SearchGrepRows",
  "FormatStatus",
  "ProgramStatus",
  "LspProgressKind",
  "LspFileOperationKind",
  "ShellKind",
  "ReloadComponent",
  "ReloadImpactComponent",
  "ReloadOutcomeComponent",
  "ReloadStatus",
  "PatchOperation",
  "EnvironmentSource",
  "EnvironmentStatus",
  "WorkspaceStatus",
  "WorkspaceLifecycle",
  "WorkspaceStatusView",
  "ConfigChangeFamily",
  "ConfigChangeKind",
  "WorkspaceReleaseOutcome",
  "TransferSide",
  "TransferKind",
  "TransferEntry",
  "TransferSkip",
  "TransferGitignore",
  "TransferSourceAction",
  "TransferSourceResult",
  "TransferDestinationAction",
  "TransferDestinationResult",
  "TransferAbortResult",
  "JobStatus",
  "JobKillOutcome",
  "JobWaitMode",
  "IncompleteReason",
  "FactPartKind",
  "ImageMediaType",
  "PreconditionAbsent",
  "PreconditionVersion",
  "PreconditionObserved",
  "PreconditionExplicitAbsent",
  "PreconditionExplicitVersion",
  "PreconditionResourceAbsent",
  "Precondition",
  "FsImageTransformRect",
  "FsImageTransformScale",
  "FsImageTransform",
  "Response",
  "SigilToWeaved",
  "WeavedToSigil",
  "Frame",
];

/// The declaration of `name` in `module`, without `export` or its trailing `;`.
fn declaration<'a>(module: &'a str, name: &str) -> &'a str {
  let needle = format!("export type {name} = ");
  let start = module
    .find(&needle)
    .unwrap_or_else(|| panic!("no declaration for {name}"));
  let rest = &module[start + "export ".len()..];
  // Declarations are separated by a blank line, and neither a ts-rs doc
  // comment nor a field list can contain one.
  let end = rest.find("\n\n").unwrap_or(rest.len());
  let body = rest[..end].trim();
  body.strip_suffix(';').unwrap_or(body).trim()
}

/// The declared type of one field, e.g. `string | null`.
fn field_type(decl: &str, field: &str) -> String {
  let text: Vec<char> = strip_comments(decl).chars().collect();
  let needle: Vec<char> = field.chars().collect();
  let mut start = 0;
  while start + needle.len() <= text.len() {
    if text[start..start + needle.len()] == needle[..] {
      let mut before = start;
      while before > 0 && text[before - 1].is_whitespace() {
        before -= 1;
      }
      let at_field_start = before == 0 || matches!(text[before - 1], '{' | ',');
      let mut after = start + needle.len();
      while after < text.len() && text[after].is_whitespace() {
        after += 1;
      }
      if after < text.len() && text[after] == '?' {
        after += 1;
        while after < text.len() && text[after].is_whitespace() {
          after += 1;
        }
      }
      if at_field_start && after < text.len() && text[after] == ':' {
        after += 1;
        while after < text.len() && text[after].is_whitespace() {
          after += 1;
        }
        let mut depth = 0usize;
        let mut end = after;
        while end < text.len() {
          match text[end] {
            '<' | '(' | '[' | '{' => depth += 1,
            '>' | ')' | ']' => depth = depth.saturating_sub(1),
            '}' if depth == 0 => break,
            '}' => depth -= 1,
            ',' if depth == 0 => break,
            _ => {}
          }
          end += 1;
        }
        return text[after..end]
          .iter()
          .collect::<String>()
          .trim()
          .to_string();
      }
    }
    start += 1;
  }
  panic!("no field {field} in {decl}")
}

/// Every `export type Name = ...` name in the module, in emitted order.
fn declared_names(module: &str) -> Vec<String> {
  let needle = "export type ";
  let mut names = Vec::new();
  let mut rest = module;
  while let Some(start) = rest.find(needle) {
    rest = &rest[start + needle.len()..];
    let end = rest
      .find(|ch: char| !(ch.is_alphanumeric() || ch == '_'))
      .unwrap_or(rest.len());
    names.push(rest[..end].to_string());
  }
  names
}

fn strip_comments(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut rest = text;
  while let Some(start) = rest.find("/**") {
    out.push_str(&rest[..start]);
    match rest[start..].find("*/") {
      Some(end) => rest = &rest[start + end + 2..],
      None => return out,
    }
  }
  out.push_str(rest);
  out
}

/// The fields `ts-rs` declared inside a top-level object literal, and
/// whether each was marked optional.
fn declared_fields(decl: &str) -> Vec<(String, bool)> {
  let text: Vec<char> = strip_comments(decl).chars().collect();
  let mut fields = Vec::new();
  let mut depth = 0usize;
  let mut at_field_start = false;
  let mut index = 0usize;
  while index < text.len() {
    let ch = text[index];
    match ch {
      '{' => {
        depth += 1;
        at_field_start = depth == 1;
        index += 1;
      }
      '}' => {
        depth = depth.saturating_sub(1);
        at_field_start = false;
        index += 1;
      }
      ',' if depth == 1 => {
        at_field_start = true;
        index += 1;
      }
      '|' if depth == 0 => {
        at_field_start = false;
        index += 1;
      }
      ch if ch.is_whitespace() => index += 1,
      _ if at_field_start && (ch.is_alphanumeric() || ch == '_' || ch == '"') => {
        let (name, mut next) = read_field_name(&text, index);
        while next < text.len() && text[next].is_whitespace() {
          next += 1;
        }
        if next < text.len() && text[next] == ':' {
          let optional = name.ends_with('?');
          fields.push((name.trim_end_matches('?').to_string(), optional));
          index = next + 1;
        } else {
          index += 1;
        }
        at_field_start = false;
      }
      _ => {
        at_field_start = false;
        index += 1;
      }
    }
  }
  fields
}

/// Read a field name (bare or quoted) starting at `start`, returning it with
/// a trailing `?` when the field is optional.
fn read_field_name(text: &[char], start: usize) -> (String, usize) {
  let mut index = start;
  let mut name = String::new();
  if text[index] == '"' {
    index += 1;
    while index < text.len() && text[index] != '"' {
      name.push(text[index]);
      index += 1;
    }
    index += 1;
  } else {
    while index < text.len()
      && (text[index].is_alphanumeric() || text[index] == '_' || text[index] == '$')
    {
      name.push(text[index]);
      index += 1;
    }
  }
  while index < text.len() && text[index].is_whitespace() {
    index += 1;
  }
  if index < text.len() && text[index] == '?' {
    name.push('?');
    index += 1;
  }
  (name, index)
}
