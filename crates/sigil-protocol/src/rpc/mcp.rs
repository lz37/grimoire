use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::result::{FactPart, Facts};
#[expect(unused_imports, reason = "named by the doc links below")]
use super::shared::DEFAULT_RESULT_BYTES;
use super::shared::{ProgramData, ReadPage};
use super::workspace::WorkspaceStatus;
use crate::error::ProtocolError;

/// Parameters of `mcp.start`, `mcp.stop`, `mcp.restart` and `mcp.list`: which
/// configured MCP servers are selected, and which scope holds them.
///
/// `servers` absent means every server the scope configures; an empty array
/// means none, which is a successful call that changes nothing. The two are
/// different requests, so the field distinguishes "all" from "none" instead of
/// collapsing both into an empty list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpServersParams {
  /// Workspace whose MCP servers are selected. Absent selects the node-resident
  /// servers, which the node started with itself and never reclaims.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Servers to act on, by their configured names; absent selects every one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<String>>,
}

/// Parameters of `mcp.reload`: one workspace and which of its servers are
/// reconciled against the configuration on disk.
///
/// `servers` absent reconciles every server the previous and the re-read
/// configuration name; an empty array reconciles none. Expiry answers `timeout`
/// with `data.reason: "mcp_reload_in_progress"` while the accepted reconcile
/// continues.
///
/// `timeout_ms` is the caller's wait budget, separate from the request's
/// `deadline_ms` on purpose: the transport deadline carries headroom past the
/// budget so the structured `timeout` answer still crosses the link, while the
/// node spends exactly the budget the caller asked for. Absent falls back to
/// `deadline_ms`, which is the whole budget for a caller that sends no field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpReloadParams {
  /// Workspace whose `.mcp.json` is re-read. Absent re-reads the node's own
  /// `[mcp.servers]` table instead, for the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Servers to reconcile, by their configured names; absent selects every one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<String>>,
  /// Caller's wait budget in milliseconds; absent spends `deadline_ms` instead.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub timeout_ms: Option<u64>,
}

/// One MCP server's state after `mcp.start`, `mcp.stop` or `mcp.restart`.
///
/// `status` is the same [`WorkspaceStatus`] a workspace reports for its MCP
/// servers. `error` is per server, so one server that failed to start or stop is
/// reported next to the servers whose calls succeeded, and the others' results
/// stay intact.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerState {
  pub server: String,
  pub status: WorkspaceStatus,
  /// Why this server did not reach the requested state; absent on success.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// `mcp.start`, `mcp.stop` and `mcp.restart` result: one state per selected
/// server, in the order the scope configures them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpLifecycleResult {
  /// The workspace answered for; absent means the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub servers: Vec<McpServerState>,
}

/// One tool as a discovery result: enough to choose it, not its full schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpToolSummary {
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub description: Option<String>,
  /// Unconditional top-level required argument names explicitly declared by
  /// the server. Absence does not imply that a complex schema needs no arguments.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub required: Option<Vec<String>>,
}

/// One running MCP server's selected tool summaries.
///
/// `tools` holds the rows the answer's page covered, in document order;
/// `total` counts every tool that server listed, so a caller can tell how much
/// of the catalog the window left unread. The page itself — one Markdown table
/// across every selected server — carries the continuation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerTools {
  pub server: String,
  pub tools: Vec<McpToolSummary>,
  /// Number of tools the server listed, not the number returned.
  #[serde(default)]
  pub total: u32,
}

/// Parameters of `mcp.list`: one scope, optional server selection, and a tool window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpListParams {
  /// Workspace whose servers are listed; absent lists the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<String>>,
  /// Logical or folded ranges of the rendered catalog document; absent names
  /// the default page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
}

/// `mcp.list` result: one selected page per server that is running.
///
/// `page` is the one Markdown document the node laid out: a table of every
/// selected server's tool summaries, ordered by server and tool name, with the
/// selector's window already applied. `servers` reports which of those rows the
/// page covered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpListResult {
  /// The workspace answered for; absent means the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub servers: Vec<McpServerTools>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub pending_config: Option<Vec<super::workspace::ConfigChange>>,
  pub page: ReadPage,
}

/// Parameters of `mcp.describe`: the one tool whose full description is wanted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpToolParams {
  /// Workspace whose MCP server holds the tool; absent selects the
  /// node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Configured server name.
  pub server: String,
  /// Tool name as the server's catalog spells it.
  pub tool: String,
  /// Logical or folded ranges of the rendered document; absent names the
  /// default page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
}

/// Answer of `mcp.describe`: the tool's own JSON plus its model-facing page.
///
/// `tool` is the catalog entry unchanged. `page` is the deterministic Markdown
/// document `schema-ts` already renders — the TypeScript argument type and the
/// raw schema block — read as one page of the shared line driver, so the node
/// and the host page the same text the same way.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpDescribeResult {
  #[ts(type = "Record<string, unknown>")]
  pub tool: serde_json::Value,
  pub page: ReadPage,
}

/// Parameters of `mcp.call`: the tool to run and the arguments to run it with.
///
/// `arguments` is the JSON object the tool's `inputSchema` describes, passed
/// through as given; absent means `{}`, so a tool that takes no arguments needs
/// no empty object on the wire. A tool-level `isError` result is still a
/// successful call — it is the upstream's answer, not a transport failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpCallParams {
  /// Workspace whose MCP server holds the tool; absent selects the
  /// node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Configured server name.
  pub server: String,
  /// Tool name as the server's catalog spells it.
  pub tool: String,
  /// The tool's own argument object; read as `{}` when absent.
  #[serde(default)]
  #[ts(type = "Record<string, unknown>", optional = nullable)]
  pub arguments: serde_json::Map<String, serde_json::Value>,
  /// Inline budget of the whole answer (`X`). Absent means
  /// [`DEFAULT_RESULT_BYTES`]. An answer that crosses it is stored on the node,
  /// under the `id` the result carries, and `value` becomes its summary.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub max_bytes: Option<u64>,
  /// Program-data budget in bytes. When requested, the answer's `program`
  /// carries the upstream answer's raw JSON bounded by this budget, before
  /// inline storage or display projection. Absent means no program data.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// Parameters of `mcp.resources`: one workspace, which of its servers, and a
/// resource item window. The node caches the complete upstream enumeration and
/// never exposes its pagination tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourcesParams {
  /// Workspace whose MCP servers are asked; absent selects the node-resident
  /// scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Servers to ask, by their configured names; absent selects every one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<String>>,
  /// Resource item ranges; absent names the default window.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
}

/// One server's selected resource page.
///
/// `resources` and `templates` are the server's own `resources/list` and
/// `resources/templates/list` objects, unchanged, for the rows the answer's page
/// covered. A template is listed, never expanded: the caller decides which URI
/// to build and read. `total` counts every resource that server listed, and
/// `error` is why its listing could not be produced at all, in which case it
/// contributes no rows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerResources {
  pub server: String,
  // The server's own `resources/list` objects, passed through untyped.
  #[ts(type = "Array<unknown>")]
  pub resources: Vec<serde_json::Value>,
  // The server's own `resources/templates/list` objects, passed through untyped.
  #[ts(type = "Array<unknown>")]
  pub templates: Vec<serde_json::Value>,
  /// Number of resources the server listed, not the number returned.
  #[serde(default)]
  pub total: u32,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// `mcp.resources` result: one page per selected server that is running.
///
/// `page` is the one Markdown document the node laid out: a table of every
/// selected server's resources and templates, ordered by server and address,
/// followed by the servers whose listing failed. `servers` reports which of
/// those rows the page covered.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResourcesResult {
  /// The workspace answered for; absent means the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub servers: Vec<McpServerResources>,
  pub page: ReadPage,
}

/// Parameters of `mcp.resource`: one resource URI of one server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourceParams {
  /// Workspace whose MCP server holds the resource; absent selects the
  /// node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Configured server name.
  pub server: String,
  /// The resource URI exactly as the server listed it, or as a template expands it.
  pub uri: String,
  /// Text resource line ranges; absent names the default window.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Program-data budget in bytes. When requested, the answer's `program`
  /// carries the upstream `ReadResourceResult` raw JSON, including every
  /// content part's text or base64 blob, bounded by this budget before display
  /// paging. Absent means no program data.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One part of a resource's contents.
///
/// This names the part, not its payload: every text part and every binary part
/// keeps the `uri` and `mimeType` the server sent, in response order, so a
/// caller can tell what the answer held. The display payload lives in the page —
/// a text part's own bytes, or the placeholder line a binary part becomes —
/// while the raw text or base64 blob is available through `McpResult.program`
/// when the request opted in; `facts.parts` counts the bytes the server sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourceContents {
  pub uri: String,
  /// The MCP spelling, kept in camelCase like the rest of the upstream's own
  /// field names (`selectorFallback` is the other one).
  #[serde(rename = "mimeType", default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub mime_type: Option<String>,
}

/// `mcp.resource` result: one server's contents for one URI.
///
/// This is the `value` shape of a [`McpResult`]: the node builds it, and the
/// answer always carries it. `page` is the one document the server's parts spell
/// in response order — text preserved byte for byte, a binary payload replaced
/// by the placeholder line naming its media type and base64 length — read as one
/// page of the shared line driver. A resource is never replaced by a stored
/// result. When the request opted into program data, `McpResult.program` carries
/// the raw upstream `ReadResourceResult` before this page projection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResourceResult {
  pub server: String,
  pub contents: Vec<McpResourceContents>,
  pub page: ReadPage,
}

/// What one `mcp.call` or `mcp.resource` answers.
///
/// `value` is the upstream's own answer: the recorded `CallToolResult` for a call,
/// and a [`McpResourceResult`] for a resource. Only a call is dynamic execution: an
/// answer that crossed the caller's inline budget is stored on the node, `id`
/// addresses it, `facts.parts` says which blocks it holds, and `value` becomes the
/// [`McpSummary`] because the upstream object itself is no longer inline. A
/// resource is static: its text is paged directly and `id` is never present;
/// when requested, `program` carries its raw upstream `ReadResourceResult`
/// including every text and binary content part, bounded or limited to fit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResult {
  /// The upstream's own answer, or its [`McpSummary`] once a call was stored.
  #[ts(type = "unknown")]
  pub value: serde_json::Value,
  /// The stored call result; a resource never carries one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub id: Option<String>,
  /// What the answer held, including one entry per content block.
  pub facts: Facts,
  /// Trusted program data requested by this call, before storage or display
  /// projection; absent unless the request opted in.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
}

/// What a stored MCP answer puts in `value` in place of the upstream result.
///
/// The upstream object is not inlined any more, so this is the honest half: the
/// text tail the node kept, how much the upstream sent, whether the whole of it is
/// readable through `result`, and every content block in response order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpSummary {
  /// Keep the tool's rejection distinct from a failed transport even after spilling.
  #[serde(rename = "isError", default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub is_error: Option<bool>,
  /// The text tail the node kept inline; the rest is readable through `result`.
  pub result: String,
  /// Payload bytes the upstream's answer carried, across every block. A binary
  /// block counts its decoded bytes, not its base64 spelling.
  pub bytes: u64,
  /// The stored result holds every byte of text the answer carried.
  pub complete: bool,
  /// Every content block, in response order.
  pub parts: Vec<FactPart>,
}
