/// What a reading action is allowed to select.
use std::borrow::Cow;

/// The unit a range counts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CapabilityUnit {
  /// Real lines in a text source.
  RealLine,
  /// One structured item in a list.
  Item,
  /// A rendered document: logical lines and their folded lines.
  Logical,
}

/// The selector rules one reading action declares.
///
/// The action name is a [`Cow`] because the native node declares its
/// capabilities as constants while the WASM adapter receives the action name
/// from the host's JSON, and both must produce the same error projection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Capability {
  /// Stable action name used in errors and descriptions.
  pub action: Cow<'static, str>,
  /// What one range unit means.
  pub unit: CapabilityUnit,
  /// Whether `raw` is meaningful for this source.
  pub raw: bool,
  /// Whether more than one range token is accepted.
  pub multiple_ranges: bool,
  /// The item count an absent selector names.
  pub default_items: u64,
}

impl Capability {
  /// One capability declaration with a name known at compile time.
  #[must_use]
  pub const fn new(
    action: &'static str,
    unit: CapabilityUnit,
    raw: bool,
    multiple_ranges: bool,
    default_items: u64,
  ) -> Self {
    Self {
      action: Cow::Borrowed(action),
      unit,
      raw,
      multiple_ranges,
      default_items,
    }
  }

  /// One capability declaration whose action name arrives at runtime.
  #[must_use]
  pub fn owned(
    action: String,
    unit: CapabilityUnit,
    raw: bool,
    multiple_ranges: bool,
    default_items: u64,
  ) -> Self {
    Self {
      action: Cow::Owned(action),
      unit,
      raw,
      multiple_ranges,
      default_items,
    }
  }
}

const fn items(action: &'static str, default_items: u64) -> Capability {
  Capability::new(action, CapabilityUnit::Item, false, true, default_items)
}

const fn logical(action: &'static str, default_items: u64) -> Capability {
  Capability::new(action, CapabilityUnit::Logical, true, true, default_items)
}

/// `read` on a text file: logical lines, folded lines, and `raw`.
///
/// The frozen `read` contract opens on `folded:1-2000`; an unprefixed range
/// counts source-file lines.
pub const FS_READ: Capability = logical("read.text", 2000);
/// `node.info` describing one node or the global host.
pub const NODE_INFO: Capability = logical("node.info", 2000);
/// `mcp.tool_describe` rendering one tool's document.
pub const MCP_TOOL_DESCRIBE: Capability = logical("mcp.tool_describe", 2000);
/// `read` on a directory.
pub const FS_LIST: Capability = logical("read.directory", 2000);
/// `result` reading one stored result.
pub const RESULT_READ: Capability = logical("result.read", 2000);
/// `result` listing stored results.
pub const RESULT_LIST: Capability = logical("result.list", 2000);
/// `workspace` listing workspaces.
pub const WORKSPACE_LIST: Capability = items("workspace.list", 300);
/// The document of one workspace's live status.
pub const WORKSPACE_STATUS: Capability = logical("workspace.status", 2000);
/// `job` listing background jobs.
pub const JOB_LIST: Capability = logical("job.list", 2000);
/// `mcp` listing tool summaries per server.
pub const MCP_LIST: Capability = logical("mcp.list", 2000);
/// `mcp` listing resources per server.
pub const MCP_RESOURCES: Capability = logical("mcp.resources", 2000);
/// `mcp` reading one text resource.
pub const MCP_RESOURCE_TEXT: Capability = logical("mcp.resource.text", 2000);
/// Configured language servers in one workspace.
pub const LSP_LIST: Capability = logical("lsp.list", 2000);
/// One workspace's live language-server status as a rendered document.
pub const LSP_STATUS: Capability = logical("lsp.status", 2000);
/// One workspace's language-server capabilities as a rendered document.
pub const LSP_CAPABILITIES: Capability = logical("lsp.capabilities", 2000);
/// One raw LSP reply as a rendered document.
pub const LSP_REQUEST: Capability = logical("lsp.request", 2000);
/// `lsp.diagnostics` item ranges per server.
pub const LSP_DIAGNOSTICS: Capability = items("lsp.diagnostics", 300);
/// One server's `lsp.definition` locations.
pub const LSP_DEFINITION: Capability = items("lsp.definition", 300);
/// One server's `lsp.references` locations.
pub const LSP_REFERENCES: Capability = logical("lsp.references", 2000);
/// The server answers to `lsp.hover`.
pub const LSP_HOVER: Capability = items("lsp.hover", 300);
/// One server's `lsp.implementation` locations.
pub const LSP_IMPLEMENTATION: Capability = items("lsp.implementation", 300);
/// One server's `lsp.type_definition` locations.
pub const LSP_TYPE_DEFINITION: Capability = logical("lsp.type_definition", 2000);
/// One server's `lsp.symbols` entries.
pub const LSP_SYMBOLS: Capability = logical("lsp.symbols", 2000);
/// One server's `lsp.code_actions` entries.
pub const LSP_CODE_ACTIONS: Capability = items("lsp.code_actions", 300);

/// `lsp.diagnostics` read as a rendered document.
///
/// The same server result is rendered as text and selected by logical lines: an
/// absent selector opens on `folded:1-2000`, an unprefixed range counts the
/// document's own lines, `folded:` counts them after the display fold, and `raw`
/// drops the `N:` line numbers. The item capability above stays the legacy
/// surface, so one action can serve both without either changing the other.
pub const LSP_DIAGNOSTICS_LOGICAL: Capability = logical("lsp.diagnostics", 2000);
/// `lsp.definition` read as a rendered document.
pub const LSP_DEFINITION_LOGICAL: Capability = logical("lsp.definition", 2000);
/// `lsp.hover` read as a rendered document.
pub const LSP_HOVER_LOGICAL: Capability = logical("lsp.hover", 2000);
/// `lsp.implementation` read as a rendered document.
pub const LSP_IMPLEMENTATION_LOGICAL: Capability = logical("lsp.implementation", 2000);
/// `lsp.code_actions` read as a rendered document.
pub const LSP_CODE_ACTIONS_LOGICAL: Capability = logical("lsp.code_actions", 2000);
/// `glob` results as one document.
pub const SEARCH_GLOB: Capability = logical("glob", 2000);
/// `grep` content matches as one document.
pub const SEARCH_GREP: Capability = logical("grep.content", 2000);
/// `grep` counts by file as one document.
pub const SEARCH_GREP_COUNT: Capability = logical("grep.count", 2000);
