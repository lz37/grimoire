//! What a reading action is allowed to select.

/// The unit a range counts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CapabilityUnit {
    /// Real lines in a text source.
    RealLine,
    /// One structured item in a list.
    Item,
}

/// The selector rules one reading action declares.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Capability {
    /// Stable action name used in errors and descriptions.
    pub action: &'static str,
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
    /// One capability declaration.
    #[must_use]
    pub const fn new(
        action: &'static str,
        unit: CapabilityUnit,
        raw: bool,
        multiple_ranges: bool,
        default_items: u64,
    ) -> Self {
        Self {
            action,
            unit,
            raw,
            multiple_ranges,
            default_items,
        }
    }
}

const fn line(action: &'static str, default_items: u64) -> Capability {
    Capability::new(action, CapabilityUnit::RealLine, true, true, default_items)
}

const fn items(action: &'static str, default_items: u64) -> Capability {
    Capability::new(action, CapabilityUnit::Item, false, true, default_items)
}

/// `read` on a text file.
pub const FS_READ: Capability = line("read.text", 300);
/// `read` on a directory.
pub const FS_LIST: Capability = items("read.directory", 2000);
/// `result` reading one stored result.
pub const RESULT_READ: Capability = line("result.read", 300);
/// `result` listing stored results.
pub const RESULT_LIST: Capability = items("result.list", 300);
/// `workspace` listing workspaces.
pub const WORKSPACE_LIST: Capability = items("workspace.list", 300);
/// `job` listing background jobs.
pub const JOB_LIST: Capability = items("job.list", 64);
/// `mcp` listing tool summaries per server.
pub const MCP_LIST: Capability = items("mcp.list", 32);
/// `mcp` listing resources per server.
pub const MCP_RESOURCES: Capability = items("mcp.resources", 32);
/// `mcp` reading one text resource.
pub const MCP_RESOURCE_TEXT: Capability = line("mcp.resource.text", 300);
/// `lsp.diagnostics` item ranges per server.
pub const LSP_DIAGNOSTICS: Capability = items("lsp.diagnostics", 300);
/// One server's `lsp.definition` locations.
pub const LSP_DEFINITION: Capability = items("lsp.definition", 300);
/// One server's `lsp.references` locations.
pub const LSP_REFERENCES: Capability = items("lsp.references", 300);
/// The server answers to `lsp.hover`.
pub const LSP_HOVER: Capability = items("lsp.hover", 300);
/// `glob` match items.
pub const SEARCH_GLOB: Capability = items("glob", 1000);
/// `grep` content match items.
pub const SEARCH_GREP: Capability = items("grep.content", 1000);
