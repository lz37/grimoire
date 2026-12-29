//! Classify node methods as link-owned, inline, or streamed.
//!
//! `execute` and `stream` match the generated enums, not string constants. A
//! method missing from this table cannot be constructed, and a new protocol
//! variant without a class row fails the exhaustive `Class::of` match.

use sigil_protocol::error::ProtocolError;
use sigil_protocol::frame::REASON_METHOD_UNKNOWN;
use sigil_protocol::rpc::methods::Method;

macro_rules! classes {
    (
        inline { $($inline:ident),* $(,)? }
        stream { $($stream:ident),* $(,)? }
    ) => {
        /// A method answered by `execute`.
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub enum InlineMethod {
            $($inline),*
        }

        /// A method answered by `stream`.
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub enum StreamMethod {
            $($stream),*
        }

        /// The dispatch class of one method.
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub enum Class {
            CommandReply,
            CommandRevoke,
            ShellRelease,
            Transfer,
            Inline(InlineMethod),
            Stream(StreamMethod),
        }

        impl Class {
            /// Classify every protocol method exhaustively.
            #[must_use]
            pub fn of(method: Method) -> Self {
                match method {
                    Method::CommandReply => Class::CommandReply,
                    Method::CommandRevoke => Class::CommandRevoke,
                    Method::ShellRelease | Method::ShellHandoff => Class::ShellRelease,
                    Method::TransferSource | Method::TransferDestination | Method::TransferAbort => Class::Transfer,
                    $(Method::$inline => Class::Inline(InlineMethod::$inline),)*
                    $(Method::$stream => Class::Stream(StreamMethod::$stream),)*
                }
            }
        }
    };
}

classes! {
    inline {
        NodePing,
        FsStat, FsList, FsRead, FsWrite, FsEdit, FsApplyPatch, FsDelete, FsDeleteGuarded,
        JobList, JobGet, JobKill,
        ResultRead, ResultList, ResultRelease,
        WorkspaceOpen, WorkspaceReload, WorkspaceStatus, WorkspaceIdentity, WorkspaceList
    }
    stream {
        FsImage,
        WorkspaceClose, WorkspaceRelease,
        ShellRun, ShellStart, JobWait,
        SearchGlob, SearchGrep,
        LspDiagnostics, LspDefinition, LspReferences, LspHover,
        LspImplementation, LspTypeDefinition, LspSymbols, LspCodeActions,
        LspRename, LspRenameFile, LspRequest, LspStatus, LspCapabilities, LspReload,
        McpStart, McpStop, McpRestart, McpList, McpDescribe, McpCall, McpResources, McpResource,
        McpReload, ReloadPreview, ReloadCommit
    }
}

/// `method_unknown` for a name outside the protocol registry.
pub(crate) fn unknown(method: &str) -> ProtocolError {
  ProtocolError::upstream(REASON_METHOD_UNKNOWN, format!("unknown method: {method}"))
}
