//! Wire frames: handshake, requests, streaming events, cancellation, terminal
//! responses, and unsolicited notices.
//!
//! Every frame is one JSON text message with a `type` discriminator. The
//! direction enums ([`WeavedToSigil`], [`SigilToWeaved`]) carry that discriminator
//! through serde's internal tagging, so a frame type that is unknown, mistyped or
//! invalid for the current phase simply fails to deserialize; the connection then
//! closes with [`crate::CLOSE_BAD_FRAME`].

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::Value;
use ts_rs::{Config, TS};

use crate::error::ProtocolError;
use crate::keys::PublicKey;
use crate::nonce::{AuthSignature, Nonce};
use crate::rpc::workspace::RequestBinding;

/// `type` value of a hello frame.
pub const FRAME_TYPE_HELLO: &str = "hello";
/// `type` value of a challenge frame.
pub const FRAME_TYPE_CHALLENGE: &str = "challenge";
/// `type` value of an auth frame.
pub const FRAME_TYPE_AUTH: &str = "auth";
/// `type` value of a welcome frame.
pub const FRAME_TYPE_WELCOME: &str = "welcome";
/// `type` value of a request frame.
pub const FRAME_TYPE_REQUEST: &str = "request";
/// `type` value of a response frame.
pub const FRAME_TYPE_RESPONSE: &str = "response";
/// `type` value of an event frame.
pub const FRAME_TYPE_EVENT: &str = "event";
/// `type` value of a cancel frame.
pub const FRAME_TYPE_CANCEL: &str = "cancel";
/// `type` value of an unsolicited notice frame.
pub const FRAME_TYPE_NOTIFY: &str = "notify";

/// `kind` of the notice a node sends when it ended one MCP server that stayed
/// idle past its `[mcp] idle_ms` threshold. `data` carries `workspace`, `server`
/// and `idle_ms`.
pub const NOTIFY_MCP_IDLE_STOPPED: &str = "mcp_idle_stopped";

/// `kind` of the notice a node sends when one language server's session ended.
/// `data` carries `workspace`, `server` and an optional `reason`.
///
/// A workspace close or reload ends its servers deliberately and reports the same
/// notice: the fact a caller acts on — this server is no longer answering — is the
/// same either way. A crash loop is one notice per coalescing window, not one per
/// restart.
pub const NOTIFY_LSP_EXITED: &str = "lsp_exited";

/// `kind` of the notice a node sends when an MCP server invalidated one of its
/// catalogs. `data` carries `workspace`, `server`, and the booleans `tools` and
/// `resources`, which say *which* catalogs the upstream said changed.
///
/// The payload carries no catalog contents: a caller that needs them asks
/// `mcp.list` or `mcp.resources`, which is the same call it would make after
/// noticing a change in any case.
pub const NOTIFY_MCP_CATALOG_CHANGED: &str = "mcp_catalog_changed";

/// A configuration delta, not a running catalog invalidation. `data` carries
/// `changes` and, only for a workspace registration, `workspace`.
pub const NOTIFY_CONFIG_CHANGED: &str = "config_changed";

/// `kind` of the notice a node sends when one background job's result is closed.
///
/// `data` carries `agent`, `id` (the job's result), `status`, `exit_code` when the
/// command ended with one, `bytes` and `lines`. It is sent after the result's
/// `end` record, so a caller that reacts to it can read a closed file. It is keyed
/// per job and never merged with another notice: two jobs finishing inside one
/// coalescing window are two events, and one must not hide the other.
pub const NOTIFY_JOB_FINISHED: &str = "job_finished";

/// A shell CLI invocation awaiting `command.reply` on this link.
pub const NOTIFY_COMMAND_REQUEST: &str = "command_request";

/// A shell's command channel is closed and no longer accepts invocations.
pub const NOTIFY_COMMAND_CHANNEL_CLOSED: &str = "command_channel_closed";

/// A local CLI disconnected while its invocation was still outstanding.
pub const NOTIFY_COMMAND_CANCELLED: &str = "command_cancelled";

/// `error.data.reason` returned for an unsupported method.
pub const REASON_METHOD_UNKNOWN: &str = "method_unknown";

/// One shell known to a node. M0a publishes an empty map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellInfo {
  pub available: bool,
  // Omitted, not null, when the node does not know the path.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub path: Option<String>,
}

/// Node-side shell policy and output limits. Timeout and transport deadlines
/// are specified per command; there is no separate node runtime limit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellLimits {
  /// Whether node-target execution is enabled; does not grant permission.
  pub node_scope_enabled: bool,
  /// The family selected when a caller omits `shell`.
  pub default_shell: crate::rpc::shell::ShellKind,
  /// Maximum accepted `max_bytes` budget for a shell result.
  pub max_output_bytes: u64,
  /// Total output threshold at which collection stops.
  pub output_ceiling_bytes: u64,
}

/// Result-store retention advertised by a node, in milliseconds.
///
/// The node's config owns both numbers; sigil mirrors them so a host result
/// index can retain and expire a node's results under the same rules.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultRetention {
  /// Stable identity of this result directory across process restarts.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub store_id: Option<String>,
  /// Sliding lifetime from the last read.
  pub idle_ttl_ms: u64,
  /// Absolute lifetime from the result's creation.
  pub max_lifetime_ms: u64,
}

/// Longest `hello.description` a node may advertise, in bytes. The node's own
/// config refuses a longer one, so no frame can carry a description sigil would
/// have to truncate.
pub const MAX_DESCRIPTION_BYTES: usize = 4096;

/// First frame from weaved: machine identity and its advertised surface.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Hello {
  pub protocol_version: String,
  pub node_id: String,
  pub name: String,
  /// Operator-written prose about this machine. Empty when the config has
  /// none; `default` keeps a node built before the field existed readable.
  #[serde(default)]
  pub description: String,
  /// Human-facing machine grouping. Several nodes may report the same value
  /// when one physical machine runs several environments (a container, a WSL
  /// distribution, a VM). It never routes anything; it only lets a listing
  /// group nodes. Empty when the operator declares none.
  #[serde(default)]
  pub machine: String,
  /// Absolute path of this platform's agent state root: the directory whose
  /// `AGENTS.md` and `skills/` are the node tier of the instruction plane.
  ///
  /// The platform defines it — `$HOME/.agents` on Unix,
  /// `%USERPROFILE%\.agents` on Windows — and it is always absolute, so a
  /// consumer can address files below it without knowing the node's account.
  /// Absent means the platform has no writable agent state, and then the node
  /// tier does not exist at all rather than being empty.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub agents_root: Option<String>,
  /// How long this node's stored results live, when it advertises a policy.
  /// Absent for an older node; sigil then falls back to its own defaults.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub result_retention: Option<ResultRetention>,
  pub pubkey: PublicKey,
  pub os: String,
  pub arch: String,
  pub shells: BTreeMap<String, ShellInfo>,
  /// The actual node directory used when a command omits `workdir`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub default_workdir: Option<String>,
  /// Absent for nodes that do not report their shell policy.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub shell_limits: Option<ShellLimits>,
  pub capabilities: Vec<String>,
}

/// Fresh nonce sigil asks the node to sign.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Challenge {
  pub nonce: Nonce,
}

/// Proof of private-key possession.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Auth {
  pub signature: AuthSignature,
}

/// Heartbeat budget advertised by sigil, in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Heartbeat {
  pub ping_interval_ms: u64,
  pub pong_timeout_ms: u64,
}

/// Acceptance frame; the connection is authenticated afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Welcome {
  pub node_id: String,
  pub protocol_version: String,
  pub heartbeat: Heartbeat,
}

/// One call from sigil. `deadline_ms` is relative to receipt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Request {
  pub id: String,
  pub method: String,
  /// Method parameters; the method's payload type says what they are.
  #[ts(type = "unknown")]
  pub params: Value,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub agent: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub session: Option<String>,
  pub deadline_ms: u64,
  /// Authenticated binding the host resolved before sending this call. Absent
  /// on calls that did not resolve a node identity or workspace registration.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub binding: Option<RequestBinding>,
}

/// One streaming fragment of the request `id`. `seq` is monotonically
/// increasing within one `(id, stream)` pair; `lost` marks output the node had
/// to drop or could not decode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Event {
  pub id: String,
  pub stream: String,
  pub seq: u64,
  pub data: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub lost: Option<bool>,
}

/// Sigil withdrawing request `id`. A node answers the first cancel for a live
/// request with a terminal `cancelled` response; repeating one is not an error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Cancel {
  pub id: String,
  pub reason: String,
}

/// One unsolicited notice from weaved, about something the node did on its own.
///
/// A notice answers no request and carries no request id, so it can never be
/// mistaken for a `response`: `kind` names the notice and `data` carries its
/// payload, whose shape that kind owns. Notices are best-effort — one emitted
/// while no link exists is not replayed to the next link.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Notify {
  pub kind: String,
  /// The notice's payload; the kind's own contract says what it holds.
  #[ts(type = "unknown")]
  pub data: Value,
}

/// Terminal answer to exactly one request: success carries `result`, failure
/// carries `error`.
///
/// `type` is added by [`WeavedToSigil`], which is the only way a response reaches
/// the wire, so this type serialises the payload alone.
#[derive(Debug, Clone, PartialEq)]
pub enum Response {
  Ok { id: String, result: Value },
  Err { id: String, error: ProtocolError },
}

impl Response {
  pub fn ok(id: impl Into<String>, result: Value) -> Self {
    Response::Ok {
      id: id.into(),
      result,
    }
  }

  pub fn err(id: impl Into<String>, error: ProtocolError) -> Self {
    Response::Err {
      id: id.into(),
      error,
    }
  }

  pub fn id(&self) -> &str {
    match self {
      Response::Ok { id, .. } | Response::Err { id, .. } => id,
    }
  }

  pub fn is_ok(&self) -> bool {
    matches!(self, Response::Ok { .. })
  }
}

/// Successful terminal answer to one request.
#[derive(Serialize, TS)]
#[ts(rename = "ResponseOk")]
pub(crate) struct ResponseOkRef<'a> {
  id: &'a str,
  // Wire form: the literal `true`, not any boolean.
  #[ts(type = "true")]
  ok: bool,
  #[ts(type = "unknown")]
  result: &'a Value,
}

/// Failed terminal answer to one request.
#[derive(Serialize, TS)]
#[ts(rename = "ResponseErr")]
pub(crate) struct ResponseErrRef<'a> {
  id: &'a str,
  // Wire form: the literal `false`, not any boolean.
  #[ts(type = "false")]
  ok: bool,
  error: &'a ProtocolError,
}

/// The response body is hand-written (above), so its TypeScript declaration is
/// hand-written too: the two serialisation shapes this module actually emits.
/// Every field still comes from [`ResponseOkRef`] and [`ResponseErrRef`], so the
/// declaration cannot describe a body the serialiser does not produce.
impl TS for Response {
  type WithoutGenerics = Self;
  type OptionInnerType = Self;

  fn docs() -> Option<String> {
    Some(ts_rs::format_docs(&[
      " Terminal answer to exactly one request: success carries `result`, failure carries \
             `error`.",
    ]))
  }

  fn name(_: &Config) -> String {
    "Response".to_owned()
  }

  fn decl(cfg: &Config) -> String {
    format!("type Response = {};", Self::inline(cfg))
  }

  fn inline(cfg: &Config) -> String {
    format!(
      "{} | {}",
      <ResponseOkRef<'static> as TS>::name(cfg),
      <ResponseErrRef<'static> as TS>::name(cfg)
    )
  }
}

impl Serialize for Response {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    match self {
      Response::Ok { id, result } => ResponseOkRef {
        id,
        ok: true,
        result,
      }
      .serialize(serializer),
      Response::Err { id, error } => ResponseErrRef {
        id,
        ok: false,
        error,
      }
      .serialize(serializer),
    }
  }
}

#[derive(Deserialize)]
struct RawResponse {
  id: String,
  ok: bool,
  #[serde(default)]
  result: Option<Value>,
  #[serde(default)]
  error: Option<ProtocolError>,
  /// Present only when a response is deserialised on its own, outside a
  /// direction enum.
  #[serde(rename = "type", default)]
  frame_type: Option<String>,
}

impl<'de> Deserialize<'de> for Response {
  fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
    let raw = RawResponse::deserialize(deserializer)?;
    if let Some(frame_type) = raw.frame_type.as_deref()
      && frame_type != FRAME_TYPE_RESPONSE
    {
      return Err(de::Error::custom(format!(
        "expected frame type `{}`, found `{frame_type}`",
        FRAME_TYPE_RESPONSE
      )));
    }
    match (raw.ok, raw.result, raw.error) {
      (true, Some(result), None) => Ok(Response::Ok { id: raw.id, result }),
      (false, None, Some(error)) => Ok(Response::Err { id: raw.id, error }),
      _ => Err(de::Error::custom(
        "response must carry `result` when ok and `error` when not ok",
      )),
    }
  }
}

/// Frames weaved sends to sigil.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WeavedToSigil {
  Hello(Box<Hello>),
  Auth(Auth),
  Response(Response),
  Event(Event),
  Notify(Notify),
}

/// Frames sigil sends to weaved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SigilToWeaved {
  Challenge(Challenge),
  Welcome(Welcome),
  Request(Request),
  Cancel(Cancel),
}

#[cfg(test)]
mod tests;
