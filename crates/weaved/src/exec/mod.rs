//! Request execution: one backend call per request, off the socket loop, with a
//! relative deadline and a cancellable slot.
//!
//! The socket loop must keep reading (and answering heartbeats) while a file is
//! being scanned or a command is running, so every request is handed to a task
//! and every answer comes back through one channel. A task owns exactly one
//! terminal frame: it sends only if its slot is still present, and a cancel
//! removes the slot before the loop writes `cancelled`. Whichever of the two
//! removes the slot is the only one that answers, so a request is settled
//! exactly once.
//!
//! Two shapes of work meet here. Filesystem calls are blocking and finish in
//! their own time; [`Backend::execute`] runs them on the blocking pool and the
//! dispatcher answers `timeout` when their deadline elapses. Commands stream,
//! so [`Backend::stream`] hands back a future that owns its events, its exit
//! status and its cleanup; the dispatcher then only decides whether that future
//! still owns the slot.
//!
//! Nothing is replayed. When a link ends the dispatcher is dropped, its tasks
//! are aborted, and the next link starts with no memory of them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::{Request, Response, WeavedToSigil};
use sigil_protocol::rpc::fs::{
  FsDeleteParams, FsEditParams, FsListParams, FsReadParams, FsStatParams, FsWriteParams,
};
use sigil_protocol::rpc::job::{JobGetParams, JobKillParams, JobListParams, JobListResult};
use sigil_protocol::rpc::lsp::{FormatStatus, LspFormat, LspSync};
use sigil_protocol::rpc::methods::Method;
use sigil_protocol::rpc::reload::CAPABILITY_SCOPED_RELOAD;
use sigil_protocol::rpc::result::{
  ResultInfo, ResultListParams, ResultReadParams, ResultReadResult, ResultReleaseParams,
  ResultReleaseResult,
};
use sigil_protocol::rpc::shared::{REASON_INVALID_PARAMS, REASON_TASK_FAILED};
use sigil_protocol::rpc::shell::CAPABILITY_SHELL_RESULT_RECOVERY;
use sigil_protocol::rpc::workspace::{
  WorkspaceInfo, WorkspaceListParams, WorkspaceListResult, WorkspaceNameParams,
  WorkspaceOpenParams, WorkspaceStatusParams, WorkspaceStatusResult, WorkspaceStatusView,
};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use vfs_core::{JOB_LIST, LSP_LIST, RESULT_LIST, RESULT_READ, Selector, WORKSPACE_STATUS};

use crate::config::EnvironmentConfig;
use crate::job::JobManager;
use crate::notices::{Notices, Ready};
use crate::observe::Watch;
use crate::session::Surface;
use crate::shell::{self, Shells};
use crate::stream::StreamStore;
use crate::workspace::{self, IdleStop, LspRuntime, McpRuntime, Registry, lsp, mcp};
use crate::{fs, search};

/// High-level capabilities this build answers, as `hello.capabilities` advertises them.
///
/// `node.ping` is baseline protocol behavior rather than a capability, so it is
/// not listed. Neither is a node's operator-written description: the registry
/// retains the whole `hello.description`, and the `node` tool answers from it.
/// `fs` covers `fs.list` as well as the per-file methods. `shell` is listed even
/// on a node with no shell installed: the capability exists, and `hello.shells`
/// says which shells can actually run.
/// `workspace` says the `workspace.*` family is answered; it does not promise a
/// running LSP or MCP service. `search` says `search.glob` and `search.grep` are
/// answered against a real tree. `lsp` says `lsp.diagnostics` is answered, which is
/// a promise about the method, not about any workspace having started a server.
/// `image` says `fs.image` streams bytes, which `fs` alone does not promise: the
/// rest of `fs.*` is text. `job` says `shell.start` and the `job.*` family are
/// answered by a job table that outlives a single link. `mcp` says the `mcp.*`
/// family is answered, which is a promise about the methods and not about any
/// workspace having started a server.
pub const CAPABILITIES: [&str; 10] = [
  "fs",
  "image",
  "job",
  "lsp",
  "mcp",
  CAPABILITY_SCOPED_RELOAD,
  "search",
  "shell",
  CAPABILITY_SHELL_RESULT_RECOVERY,
  "workspace",
];

/// `data.reason` for an id that names no result this caller holds.
pub const REASON_RESULT_UNAVAILABLE: &str = "result_unavailable";
/// `data.reason` for a result shape this node cannot encode for the wire.
pub const REASON_ENCODE_FAILED: &str = "encode_failed";
/// `data.reason` for a request whose relative deadline elapsed.
pub const REASON_DEADLINE: &str = "deadline";
/// `data.reason` for a request whose authenticated binding names another node.
pub const REASON_STALE_NODE: &str = "stale_node";

/// Reject a request whose authenticated binding names another node.
pub(crate) fn node_binding_mismatch() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    "request binding names a different node identity",
  )
  .with_data(serde_json::json!({ "reason": REASON_STALE_NODE }))
}

/// A submission requires an authenticated Agent and an exact execution binding.
pub(crate) fn has_submission_owner(request: &Request, workspace: Option<&str>) -> bool {
  request
    .agent
    .as_deref()
    .is_some_and(|agent| !agent.is_empty())
    && request.binding.as_ref().is_some_and(|binding| {
      binding.workspace.as_deref() == workspace
        && match workspace {
          Some(_) => binding
            .registration
            .as_deref()
            .is_some_and(|registration| !registration.is_empty()),
          None => binding.registration.is_none(),
        }
    })
}

/// The workspace registration a request's binding pins, after checking that a
/// bound workspace alias is the workspace the call actually runs in.
///
/// `Ok(None)` means the request carries no binding or only a node identity, so
/// the caller keeps alias-only behaviour. A binding that names a different
/// workspace alias is refused before any state is touched, exactly like a
/// registration token that no longer matches.
pub(crate) fn bound_registration<'a>(
  request: &'a Request,
  scope: &str,
) -> Result<Option<&'a str>, ProtocolError> {
  let Some(binding) = request.binding.as_ref() else {
    return Ok(None);
  };
  if let Some(bound) = binding.workspace.as_deref()
    && bound != scope
  {
    return Err(workspace::stale_binding(scope));
  }
  Ok(binding.registration.as_deref())
}

/// Check that a stored-result request's workspace binding names the durable
/// workspace label it reads, and return the registration it pins.
///
/// A binding that claims a different workspace alias than the call reads is
/// refused immediately. The returned token must still be the current
/// registration when the durable result owner is resolved; a node-scoped
/// result call has no workspace registration to check.
pub(crate) fn check_result_binding<'a>(
  request: &'a Request,
  workspace: Option<&str>,
) -> Result<Option<&'a str>, ProtocolError> {
  let Some(binding) = request.binding.as_ref() else {
    return Ok(None);
  };
  if let Some(bound) = binding.workspace.as_deref() {
    match workspace {
      Some(name) if name == bound => {}
      Some(name) => return Err(workspace::stale_binding(name)),
      None => return Err(workspace::stale_binding(bound)),
    }
  }
  if workspace.is_some() {
    return Ok(binding.registration.as_deref());
  }
  Ok(None)
}

mod backend;
mod dispatch;
mod dispatcher;
mod methods;

pub use backend::*;
pub use dispatcher::*;

#[cfg(test)]
mod tests;
