//! The one method table: constant, internal variant, wire spelling and doc.
//!
//! Everything that names an RPC method reads from this table. The generated
//! TypeScript constants and the node's dispatch policy compare against
//! [`METHODS`]; [`MethodSpec`] exposes the same row for tests and exporters.

/// One RPC method row.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct MethodSpec {
  /// Rust constant name, without `METHOD_`.
  pub constant: &'static str,
  /// Wire spelling.
  pub wire: &'static str,
  /// Human documentation carried by the constant.
  pub documentation: &'static str,
}

macro_rules! methods {
    (
        $(
            $constant:ident => $variant:ident => $wire:literal => $doc:literal
        ),* $(,)?
    ) => {
        $(
            #[doc = $doc]
            pub const $constant: &str = $wire;
        )*

        /// One internal method identity.
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub enum Method {
            $($variant),*
        }

        impl Method {
            /// Every method, in table order.
            pub const ALL: &'static [Self] = &[$(Self::$variant),*];

            /// The wire spelling.
            #[must_use]
            pub const fn wire(self) -> &'static str {
                match self {
                    $(Self::$variant => $wire),*
                }
            }

            /// The wire spelling, named for callers that parse a method.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                self.wire()
            }

            /// Parse one wire method name.
            #[must_use]
            pub fn parse(value: &str) -> Option<Self> {
                Self::ALL.iter().copied().find(|method| method.wire() == value)
            }
        }

        /// Every RPC method this protocol version defines, in table order.
        pub const METHODS: &[&str] = &[$($wire),*];

        /// Constant name and wire spelling, in table order.
        pub const METHOD_NAMES: &[(&str, &str)] = &[$((stringify!($constant), $wire)),*];

        /// The same table with its Rust constant name and documentation.
        pub const METHOD_SPECS: &[MethodSpec] = &[
            $(
                MethodSpec {
                    constant: stringify!($constant),
                    wire: $wire,
                    documentation: $doc,
                }
            ),*
        ];
    };
}

methods! {
    METHOD_NODE_PING => NodePing => "node.ping" => "The baseline RPC method. Protocol behavior, not a node capability.",
    METHOD_FS_STAT => FsStat => "fs.stat" => "Stat one path on the node.",
    METHOD_FS_LIST => FsList => "fs.list" => "List one directory's immediate entries.",
    METHOD_FS_READ => FsRead => "fs.read" => "Read a line range from one file.",
    METHOD_FS_WRITE => FsWrite => "fs.write" => "Create or replace one file under a version precondition.",
    METHOD_FS_EDIT => FsEdit => "fs.edit" => "Replace text inside one file under a version precondition.",
    METHOD_FS_APPLY_PATCH => FsApplyPatch => "fs.apply_patch" => "Validate an entire patch, then conditionally commit its files in order.",
    METHOD_FS_DELETE => FsDelete => "fs.delete" => "Remove one entry, or one directory tree, from the node.",
    METHOD_FS_DELETE_GUARDED => FsDeleteGuarded => "fs.delete_guarded" => "Remove an entry; regular files require a current observed version.",
    METHOD_TRANSFER_SOURCE => TransferSource => "transfer.source" => "Enumerate, pull or seal one source on this link.",
    METHOD_TRANSFER_DESTINATION => TransferDestination => "transfer.destination" => "Stage or publish one entry on this link.",
    METHOD_TRANSFER_ABORT => TransferAbort => "transfer.abort" => "Discard one link-owned transfer endpoint and its uncommitted stage.",
    METHOD_SHELL_RUN => ShellRun => "shell.run" => "Run one command and collect its bounded output.",
    METHOD_SHELL_START => ShellStart => "shell.start" => "Start one command as a job and return its id.",
    METHOD_SHELL_HANDOFF => ShellHandoff => "shell.handoff" => "Request ownership transfer for one live foreground command on this link.",
    METHOD_SHELL_RELEASE => ShellRelease => "shell.release" => "Retire the calling Agent's foreground shell state on this link.",
    METHOD_COMMAND_REPLY => CommandReply => "command.reply" => "Deliver output and status to an invocation on this link.",
    METHOD_COMMAND_REVOKE => CommandRevoke => "command.revoke" => "Revoke a shell command channel on this link.",
    METHOD_JOB_LIST => JobList => "job.list" => "List one node's jobs.",
    METHOD_JOB_GET => JobGet => "job.get" => "Read one job's state.",
    METHOD_JOB_KILL => JobKill => "job.kill" => "Stop one job.",
    METHOD_JOB_WAIT => JobWait => "job.wait" => "Wait for jobs to settle, without stopping them.",
    METHOD_RESULT_READ => ResultRead => "result.read" => "Read a page of one stored result.",
    METHOD_RESULT_LIST => ResultList => "result.list" => "List one node's stored results.",
    METHOD_RESULT_RELEASE => ResultRelease => "result.release" => "Release one stored result.",
    METHOD_FS_IMAGE => FsImage => "fs.image" => "Stream one image's bytes and metadata.",
    METHOD_WORKSPACE_OPEN => WorkspaceOpen => "workspace.open" => "Bind one directory to a workspace alias.",
    METHOD_WORKSPACE_CLOSE => WorkspaceClose => "workspace.close" => "Unbind one workspace alias.",
    METHOD_WORKSPACE_RELOAD => WorkspaceReload => "workspace.reload" => "Re-read a workspace's service configuration.",
    METHOD_WORKSPACE_STATUS => WorkspaceStatus => "workspace.status" => "Read one workspace's live state.",
    METHOD_WORKSPACE_IDENTITY => WorkspaceIdentity => "workspace.identity" => "Observe one workspace's physical identity and normalized Git remote.",
    METHOD_WORKSPACE_LIST => WorkspaceList => "workspace.list" => "List one node's workspaces.",
    METHOD_WORKSPACE_RELEASE => WorkspaceRelease => "workspace.release" => "Release every workspace lease one disposed agent still holds.",
    METHOD_SEARCH_GLOB => SearchGlob => "search.glob" => "List paths matching a glob under one root.",
    METHOD_SEARCH_GREP => SearchGrep => "search.grep" => "Search file contents under one root.",
    METHOD_LSP_DIAGNOSTICS => LspDiagnostics => "lsp.diagnostics" => "Read language-server diagnostics for one document.",
    METHOD_LSP_DEFINITION => LspDefinition => "lsp.definition" => "Find a symbol's definition.",
    METHOD_LSP_REFERENCES => LspReferences => "lsp.references" => "Find a symbol's references.",
    METHOD_LSP_HOVER => LspHover => "lsp.hover" => "Read hover text at one position.",
    METHOD_LSP_IMPLEMENTATION => LspImplementation => "lsp.implementation" => "Find a symbol's implementations.",
    METHOD_LSP_TYPE_DEFINITION => LspTypeDefinition => "lsp.type_definition" => "Find a symbol's type definition.",
    METHOD_LSP_SYMBOLS => LspSymbols => "lsp.symbols" => "List one document's symbols, or search workspace symbols.",
    METHOD_LSP_CODE_ACTIONS => LspCodeActions => "lsp.code_actions" => "List code actions at one position, and apply one.",
    METHOD_LSP_RENAME => LspRename => "lsp.rename" => "Rename a symbol across its references.",
    METHOD_LSP_RENAME_FILE => LspRenameFile => "lsp.rename_file" => "Move one file and rewrite the imports that name it.",
    METHOD_LSP_REQUEST => LspRequest => "lsp.request" => "Send one raw LSP method with its own JSON parameters.",
    METHOD_LSP_STATUS => LspStatus => "lsp.status" => "Read every language server's lifecycle and indexing state.",
    METHOD_LSP_CAPABILITIES => LspCapabilities => "lsp.capabilities" => "Read every language server's initialized capabilities.",
    METHOD_LSP_RELOAD => LspReload => "lsp.reload" => "Re-read LSP configuration and reconcile the selected servers.",
    METHOD_MCP_START => McpStart => "mcp.start" => "Start the selected MCP servers of one workspace.",
    METHOD_MCP_STOP => McpStop => "mcp.stop" => "Stop the selected MCP servers of one workspace.",
    METHOD_MCP_RESTART => McpRestart => "mcp.restart" => "Replace the selected MCP servers with fresh processes.",
    METHOD_MCP_LIST => McpList => "mcp.list" => "Enumerate the tools of the selected running MCP servers.",
    METHOD_MCP_DESCRIBE => McpDescribe => "mcp.describe" => "Describe one tool of one running, enumerated MCP server.",
    METHOD_MCP_CALL => McpCall => "mcp.call" => "Call one tool of one running MCP server.",
    METHOD_MCP_RESOURCES => McpResources => "mcp.resources" => "List the resources and templates of the selected MCP servers.",
    METHOD_MCP_RESOURCE => McpResource => "mcp.resource" => "Read one resource from one running MCP server.",
    METHOD_MCP_RELOAD => McpReload => "mcp.reload" => "Re-read MCP configuration and reconcile the selected servers.",
    METHOD_RELOAD_PREVIEW => ReloadPreview => "reload.preview" => "Observe one target reload's current revision and affected Agents.",
    METHOD_RELOAD_COMMIT => ReloadCommit => "reload.commit" => "Apply one target reload if its approved revision is still current.",
}
