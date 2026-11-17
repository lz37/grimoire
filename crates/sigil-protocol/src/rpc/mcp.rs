use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::result::{FactPart, Facts};
#[expect(unused_imports, reason = "named by the doc links below")]
use super::shared::DEFAULT_RESULT_BYTES;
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
}

/// One running MCP server's selected tool summaries.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerTools {
  pub server: String,
  pub tools: Vec<McpToolSummary>,
  /// Number of tools the server listed, not the number returned.
  #[serde(default)]
  pub total: u32,
  /// The selector left tools unread.
  #[serde(default)]
  pub truncated: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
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
  /// Tool item ranges; absent names the default window.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
}

/// `mcp.list` result: one selected page per server that is running.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpListResult {
  /// The workspace answered for; absent means the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub servers: Vec<McpServerTools>,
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
}

/// Answer of `mcp.describe`: the tool's own JSON plus its model-facing SDK text.
///
/// `tool` is the catalog entry unchanged; `sdk` is the deterministic Markdown
/// document with the TypeScript argument type and the raw schema block. The host
/// projects `sdk`, not the raw object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpDescribeResult {
  #[ts(type = "Record<string, unknown>")]
  pub tool: serde_json::Value,
  pub sdk: String,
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
/// `resources/templates/list` objects, unchanged. A template is listed, never
/// expanded: the caller decides which URI to build and read. Templates appear
/// only in the first batch.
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
  /// The selector left resources unread.
  #[serde(default)]
  pub truncated: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// `mcp.resources` result: one page per selected server that is running.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResourcesResult {
  /// The workspace answered for; absent means the node-resident scope.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub servers: Vec<McpServerResources>,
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
  /// Byte budget of the text page (`X`). Absent means
  /// [`DEFAULT_RESULT_BYTES`]. It bounds one page, never the answer as a whole:
  /// text left unread comes back as `next_selector`, and a resource is never
  /// stored as a result.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub max_bytes: Option<u64>,
}

/// One part of a resource's contents.
///
/// A resource answer has one text page, not one per part: the text of every text
/// part is the one document and the page can cross a part boundary. The page is
/// carried by the first text part, whose own `uri` and `mimeType` stay attached;
/// every other text part keeps its identity with an empty `text`, and every part
/// is still named in `facts.parts` with the payload size the server sent.
///
/// A binary part is never returned as base64: `text` carries one placeholder line,
/// `[Binary content: <mime>, <n> base64 chars]`, so a caller can
/// tell what it did not get and how large it was without decoding a payload this
/// protocol does not carry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourceContents {
  pub uri: String,
  /// The MCP spelling, kept in camelCase like the rest of the upstream's own
  /// field names (`selectorFallback` is the other one).
  #[serde(rename = "mimeType", default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub mime_type: Option<String>,
  /// This part's page text: the whole page for the first text part, empty for a
  /// later text part of the same page, and the binary placeholder for a blob.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub text: Option<String>,
}

/// `mcp.resource` result: one server's contents for one URI.
///
/// This is the `value` shape of a [`McpResult`]: the node builds it, and the
/// answer always carries it. Text is paged by `selector` and `next_selector`; a
/// resource is never replaced by a stored result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResourceResult {
  pub server: String,
  pub contents: Vec<McpResourceContents>,
  /// First line this page selected, when one was selected.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub first_line: Option<u64>,
  /// Last line of this page, or 0 when it returned none.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub last_line: Option<u64>,
  /// Number of lines in the text resource.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub total_lines: Option<u64>,
  /// The page stopped at its byte budget or left text unread.
  #[serde(default)]
  pub truncated: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
}

/// What one `mcp.call` or `mcp.resource` answers.
///
/// `value` is the upstream's own answer: the recorded `CallToolResult` for a call,
/// and a [`McpResourceResult`] for a resource. Only a call is dynamic execution: an
/// answer that crossed the caller's inline budget is stored on the node, `id`
/// addresses it, `facts.parts` says which blocks it holds, and `value` becomes the
/// [`McpSummary`] because the upstream object itself is no longer inline. A
/// resource is static: its text is paged directly and `id` is never present.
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
}

/// What a stored MCP answer puts in `value` in place of the upstream result.
///
/// The upstream object is not inlined any more, so this is the honest half: the
/// text tail the node kept, how much the upstream sent, whether the whole of it is
/// readable through `result`, and every content block in response order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpSummary {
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
