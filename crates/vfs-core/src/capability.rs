//! What one reading action is called, for its error projection.

use std::borrow::Cow;

/// The action one reading surface declares.
///
/// Every text surface shares one selector grammar, so the action name is the
/// whole declaration: it is the stable identifier a refusal reports. The name is
/// a [`Cow`] because the native node declares its capabilities as constants
/// while the WASM adapter receives the action name from the host's JSON, and
/// both must produce the same error projection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Capability {
  /// Stable action name used in errors and descriptions.
  pub action: Cow<'static, str>,
}

impl Capability {
  /// One capability declaration with a name known at compile time.
  #[must_use]
  pub const fn new(action: &'static str) -> Self {
    Self {
      action: Cow::Borrowed(action),
    }
  }

  /// One capability declaration whose action name arrives at runtime.
  #[must_use]
  pub fn owned(action: String) -> Self {
    Self {
      action: Cow::Owned(action),
    }
  }
}

/// `read` on a text file.
pub const FS_READ: Capability = Capability::new("read.text");
/// `node.info` describing one node or the global host.
pub const NODE_INFO: Capability = Capability::new("node.info");
/// `mcp.tool_describe` rendering one tool's document.
pub const MCP_TOOL_DESCRIBE: Capability = Capability::new("mcp.tool_describe");
/// `read` on a directory.
pub const FS_LIST: Capability = Capability::new("read.directory");
/// `result` reading one stored result.
pub const RESULT_READ: Capability = Capability::new("result.read");
/// `result` listing stored results.
pub const RESULT_LIST: Capability = Capability::new("result.list");
/// The document of one workspace's live status.
pub const WORKSPACE_STATUS: Capability = Capability::new("workspace.status");
/// `job` listing background jobs.
pub const JOB_LIST: Capability = Capability::new("job.list");
/// `mcp` listing tool summaries per server.
pub const MCP_LIST: Capability = Capability::new("mcp.list");
/// `mcp` listing resources per server.
pub const MCP_RESOURCES: Capability = Capability::new("mcp.resources");
/// `mcp` reading one text resource.
pub const MCP_RESOURCE_TEXT: Capability = Capability::new("mcp.resource.text");
/// Configured language servers in one workspace.
pub const LSP_LIST: Capability = Capability::new("lsp.list");
/// One workspace's live language-server status as a rendered document.
pub const LSP_STATUS: Capability = Capability::new("lsp.status");
/// One workspace's language-server capabilities as a rendered document.
pub const LSP_CAPABILITIES: Capability = Capability::new("lsp.capabilities");
/// One raw LSP reply as a rendered document.
pub const LSP_REQUEST: Capability = Capability::new("lsp.request");
/// `lsp.diagnostics` read as a rendered document.
pub const LSP_DIAGNOSTICS: Capability = Capability::new("lsp.diagnostics");
/// One server's `lsp.definition` locations.
pub const LSP_DEFINITION: Capability = Capability::new("lsp.definition");
/// One server's `lsp.references` locations.
pub const LSP_REFERENCES: Capability = Capability::new("lsp.references");
/// The server answers to `lsp.hover`.
pub const LSP_HOVER: Capability = Capability::new("lsp.hover");
/// One server's `lsp.implementation` locations.
pub const LSP_IMPLEMENTATION: Capability = Capability::new("lsp.implementation");
/// One server's `lsp.type_definition` locations.
pub const LSP_TYPE_DEFINITION: Capability = Capability::new("lsp.type_definition");
/// One server's `lsp.symbols` entries.
pub const LSP_SYMBOLS: Capability = Capability::new("lsp.symbols");
/// One server's `lsp.code_actions` entries.
pub const LSP_CODE_ACTIONS: Capability = Capability::new("lsp.code_actions");
/// `glob` results as one document.
pub const SEARCH_GLOB: Capability = Capability::new("glob");
/// `grep` content matches as one document.
pub const SEARCH_GREP: Capability = Capability::new("grep.content");
/// `grep` counts by file as one document.
pub const SEARCH_GREP_COUNT: Capability = Capability::new("grep.count");
