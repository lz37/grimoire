//! MCP servers and the `mcp.*` family, over the two scopes weaved owns.
//!
//! A workspace scope is what a project's `.mcp.json` configures: it starts with
//! the workspace and ends with its registration. The node scope is what
//! `weaved.toml` declares under `[mcp.servers]`: it starts with the node, has no
//! registration, is never idle-reclaimed, and is ended only by the node itself.
//! Both scopes are the same runtime and the same entry schema; a request with no
//! `workspace` selects the node scope, and one that names a workspace selects
//! that registration.
//!
//! The pieces:
//!
//! * [`config`] reads `.mcp.json` and a node's `[mcp.servers]` table into the
//!   same typed stdio entries and refuses anything that cannot be one. Open,
//!   reload and listing still start nothing.
//! * [`manager`] owns the process-wide instances — one per (scope, registration,
//!   server) — the lifecycle transitions, the catalog and the calls.
//! * [`catalog`] is one running server's enumerated tools and the generation that
//!   `tools/list_changed` invalidates.
//! * [`client`] is the SDK client half: it starts the child, completes
//!   `initialize`, and remembers that the upstream's catalog changed.
//! * [`tap`] keeps a copy of the frames that crossed the pipe, so a tool or a tool
//!   result reaches the caller as the server wrote it — including members the SDK's
//!   own model drops or fills in.
//!
//! The wire contract this module implements:
//!
//! * `mcp.start`, `mcp.stop` and `mcp.restart` act on the selected servers of one
//!   workspace and answer one state per selected server, in configuration order. A
//!   healthy duplicate start and a stop of a stopped server are idempotent; a
//!   restart always replaces. An omitted `servers` selects every configured server,
//!   an empty array selects none, and a name the workspace does not configure is
//!   `bad_frame` naming the servers that do exist.
//! * `mcp.list` enumerates every page of every selected server's tools and lays
//!   their summaries out as one Markdown table, ordered by server and tool name,
//!   then pages it. It requires those servers to be running and never starts one;
//!   an empty catalog is a valid answer. A continuation selector reads the catalog
//!   this scope last published, so a second page describes the same rows.
//! * `mcp.describe` answers one tool's own JSON plus a page of the schema-ts
//!   document. It enumerates only the named running server, and only on first
//!   use or after `tools/list_changed`. An unknown name is `path_invalid`.
//! * `mcp.resources` lays the selected servers' resources and templates out as one
//!   Markdown table, with the servers that could not answer after it, and pages
//!   that one document.
//! * `mcp.call` runs one tool and answers the upstream's own `CallToolResult`. It
//!   needs no catalog and never starts a server. A tool-level `isError` result stays
//!   a successful call.
//! * `mcp.reload` re-reads `.mcp.json` and reconciles only the servers the
//!   comparison names: an added name starts from an empty slot, a changed one is
//!   stopped and started, a removed or disabled one is closed gracefully, and an
//!   unchanged one is left exactly as it is. Its caller's timeout is a wait, not a
//!   cancel: expiry answers `timeout` with `mcp_reload_in_progress` and the
//!   accepted reconcile continues.
//!
//! `mcp.call` keeps one answer inside the caller's `max_bytes` (default
//! [`DEFAULT_RESULT_BYTES`]): the text blocks are folded into one node-owned
//! [`Stream`], an answer that fits keeps the upstream object as its value and
//! never touches the disk, and a larger one is stored under an `id` and answered
//! with its tail plus an [`McpSummary`]. Blocks that are not text never enter the
//! stored body; they are named in `facts.parts`.
//!
//! `mcp.resource` is a static, re-readable resource: its parts spell one
//! document — each text part byte for byte in response order, a binary payload as
//! one placeholder line — which `selector` pages. It never writes a result and
//! never returns an `id`, however large the resource is.
//!
//! Every one of them runs on the streaming request path, inside the caller's
//! relative deadline and stop latch, so a handshake, a pagination walk, a describe
//! and a call are all bounded and all cancellable.
//!
//! Reclamation is the one lifecycle step no request asks for: when the node's
//! config sets `[mcp] idle_ms`, a ticker in the serving path asks
//! [`McpRuntime::reclaim`] for the servers that sat unused past that threshold,
//! and the node then emits one `notify` frame per server it ended. A server with
//! an operation in flight is never reclaimed, and the next `mcp.list`,
//! `mcp.describe` or `mcp.call` answers `mcp_unavailable` with
//! `data.reason: "idle_stopped"` until something starts it again.

mod catalog;
mod client;
pub(crate) mod config;
mod manager;
mod network;
mod tap;

#[cfg(test)]
pub(crate) mod test_server;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::{
  McpCallParams, McpLifecycleResult, McpListParams, McpListResult, McpReloadParams,
  McpResourceParams, McpResourceResult, McpResourcesParams, McpResourcesResult, McpResult,
  McpServersParams, McpSummary, McpToolParams,
};
use sigil_protocol::rpc::result::{FactPart, FactPartKind, Facts};
use sigil_protocol::rpc::shared::{
  DEFAULT_RESULT_BYTES, ProgramData, REASON_INVALID_PARAMS, REASON_TASK_FAILED,
};

pub use self::config::McpServer;
pub(crate) use self::config::{McpTransport, discover};
use self::manager::ReloadJob;
pub use self::manager::{McpCloseReport, McpRuntime, REASON_MCP_RELOAD_IN_PROGRESS};
use crate::exec::{
  REASON_RESULT_UNAVAILABLE, StreamTask, Terminal, cancelled, deadline_error, decode, encode,
};
use crate::stream::{Channel, EndReason, GROUP_BYTES, Stream, StreamStore, Verdict};
use crate::workspace::Registry;

/// `data.reason` for an operation that needs a running server and has none.
pub const REASON_MCP_STOPPED: &str = "mcp_stopped";

/// `data.reason` for an operation that needs a server the node's idle ticker
/// ended because `[mcp] idle_ms` passed without a request touching it.
pub const REASON_MCP_IDLE_STOPPED: &str = "idle_stopped";

/// `data.reason` for a describe naming a tool the current catalog does not hold.
pub const REASON_MCP_UNKNOWN_TOOL: &str = "mcp_unknown_tool";

/// `data.reason` for a process or handshake that did not come up.
pub const REASON_MCP_START_FAILED: &str = "mcp_start_failed";

/// `data.reason` for a stop whose cleanup did not confirm before the bound.
pub const REASON_MCP_STOP_INCOMPLETE: &str = "mcp_stop_incomplete";

/// `data.reason` for a `tools/list` that failed.
pub const REASON_MCP_LIST_FAILED: &str = "mcp_list_failed";

/// `data.reason` for a first tool batch the upstream kept invalidating.
pub const REASON_MCP_CATALOG_CHANGED: &str = "mcp_catalog_changed";

/// `data.reason` for a `resources/list` or `resources/templates/list` that failed.
pub const REASON_MCP_RESOURCES_FAILED: &str = "mcp_resources_failed";

/// `data.reason` for a `resources/read` that the upstream rejected.
pub const REASON_MCP_RESOURCE_FAILED: &str = "mcp_resource_failed";

/// `data.reason` for a `tools/call` that the upstream rejected.
pub const REASON_MCP_CALL_FAILED: &str = "mcp_call_failed";

/// `data.reason` for an upstream result this slice cannot encode or drive.
pub const REASON_MCP_UNSUPPORTED: &str = "mcp_unsupported";

/// `data.reason` for an upstream `Tool` that cannot be encoded as its own JSON.
pub const REASON_MCP_ENCODE_FAILED: &str = "mcp_encode_failed";

/// `data.reason` for an answer whose own frame is not retained, so the native shape
/// cannot be reproduced. This is an explicit failure, never a normalized fallback.
pub const REASON_MCP_FRAME_UNAVAILABLE: &str = "mcp_frame_unavailable";

/// `data.reason` for a request that read a registration the runtime already
/// replaced by a reload or a close.
pub const REASON_STALE_REGISTRATION: &str = "stale_registration";

/// The name the node-resident scope answers as in messages and notices.
pub const NODE_SCOPE_NAME: &str = "node";

/// Which owner a set of MCP servers belongs to.
///
/// The two scopes share the whole runtime — one implementation of start, stop,
/// reload, listing and calling — and differ only in lifetime: a workspace scope
/// ends with its registration and is reclaimed when idle, while the node scope
/// starts with the node, has no registration and is never reclaimed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpScope {
  /// Node-resident servers from the node's own configuration.
  Node,
  /// One workspace registration's servers.
  Workspace,
}

impl McpScope {
  /// The wire spelling of this scope in an error's structured data.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Node => "node",
      Self::Workspace => "workspace",
    }
  }
}

/// The label a node scope files its notices under.
///
/// No workspace name can take this spelling (`NODE_NAME_REGEX` requires a
/// leading alphanumeric), so a node server's catalog notice never merges with a
/// workspace's, even one named `node`.
pub const NODE_NOTICE_LABEL: &str = ":node";

/// One scope's MCP servers, as the registry knows them right now.
///
/// `registration` is the identity of this generation. A close and a reopen of the
/// same name produce a different value, so a stop, a close or a reload ends exactly
/// the servers it was about and never a newer registration's. A node scope has no
/// generations: its registration is always zero.
#[derive(Debug, Clone)]
pub struct McpWorkspace {
  /// Which owner this scope belongs to.
  pub scope: McpScope,
  /// Registered workspace name, or `node` for the node-resident scope.
  pub name: String,
  /// Identity of this registration, distinct from a later one under the name.
  pub registration: u64,
  /// Canonical root: the directory every child is started in.
  pub root: PathBuf,
  /// Configured servers, in configuration order.
  pub servers: Vec<McpServer>,
  /// Environment every child of this generation is started with.
  pub environment: crate::workspace::Environment,
}

impl McpWorkspace {
  /// Whether this is the node-resident scope.
  pub fn is_node(&self) -> bool {
    self.scope == McpScope::Node
  }

  /// The label a notice about one of these servers files under.
  pub fn notice_label(&self) -> &str {
    match self.scope {
      McpScope::Node => NODE_NOTICE_LABEL,
      McpScope::Workspace => &self.name,
    }
  }

  /// How a message names this scope.
  pub fn described(&self) -> String {
    match self.scope {
      McpScope::Node => "the node-resident MCP servers".to_string(),
      McpScope::Workspace => format!("workspace {:?}", self.name),
    }
  }

  /// One error's `data`, naming this scope and the given fields.
  ///
  /// A workspace scope keeps exactly the payload it always had (`workspace`
  /// and the caller's fields). A node scope has no workspace name to report, so
  /// it says `scope: "node"` instead.
  pub fn error_data(&self, fields: &[(&str, serde_json::Value)]) -> serde_json::Value {
    let mut data = serde_json::Map::new();
    match self.scope {
      McpScope::Workspace => {
        data.insert("workspace".to_string(), serde_json::json!(self.name));
      }
      McpScope::Node => {
        data.insert(
          "scope".to_string(),
          serde_json::json!(McpScope::Node.as_str()),
        );
      }
    }
    for (key, value) in fields {
      data.insert((*key).to_string(), value.clone());
    }
    serde_json::Value::Object(data)
  }
}

/// One server the idle ticker ended.
///
/// This is exactly what one `mcp_idle_stopped` notice carries: the workspace the
/// server was registered in, the server's configured name, and how long it went
/// unused before the node ended it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdleStop {
  pub workspace: String,
  pub server: String,
  pub idle_ms: u64,
}

/// One content block of an answer, as the facts and any stored body see it.
///
/// `bytes` is the payload the block carried: text bytes for a text block, decoded
/// bytes for a base64 payload, and the serialized JSON for structured content. A
/// block with no `text` never enters the body — its bytes are named in
/// [`FactPart`] and nowhere else.
#[derive(Debug)]
pub struct Block {
  pub kind: FactPartKind,
  pub mime: Option<String>,
  pub bytes: u64,
  pub text: Option<String>,
}

/// One tool call's answer: the frame the caller sees, and the blocks to stream.
#[derive(Debug)]
pub struct CallAnswer {
  pub result: serde_json::Value,
  pub blocks: Vec<Block>,
}

/// One resource's answer: the typed value, the parts it held, and what the page
/// covered.
#[derive(Debug)]
pub struct ResourceAnswer {
  pub result: McpResourceResult,
  pub blocks: Vec<Block>,
  pub page: ResourcePage,
  /// The server's own `ReadResourceResult`, retained for an opted-in program reply.
  pub raw: Option<serde_json::Value>,
}

/// What one resource page covered, for the answer's facts.
///
/// A resource answer is never stored, so these numbers describe the page rather
/// than a result file: `bytes_seen` is the text the server sent across every
/// text part, `bytes_kept` is the page carried inline, and `complete` says the
/// page served the whole of it.
#[derive(Debug, Clone, Copy)]
pub struct ResourcePage {
  pub bytes_seen: u64,
  pub bytes_kept: u64,
  pub total_lines: u64,
  pub complete: bool,
}

/// Answer one `mcp.start`.
pub fn start(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpServersParams, _agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      let selected = select(&workspace, params.servers.as_deref())?;
      let servers = runtime.start(&workspace, &selected).await?;
      Ok(McpLifecycleResult {
        workspace: params.workspace,
        servers,
      })
    },
  ))
}

/// Answer one `mcp.stop`.
pub fn stop(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpServersParams, _agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      let selected = select(&workspace, params.servers.as_deref())?;
      let servers = runtime.stop(&workspace, &selected).await?;
      Ok(McpLifecycleResult {
        workspace: params.workspace,
        servers,
      })
    },
  ))
}

/// Answer one `mcp.restart`.
pub fn restart(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpServersParams, _agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      let selected = select(&workspace, params.servers.as_deref())?;
      let servers = runtime.restart(&workspace, &selected).await?;
      Ok(McpLifecycleResult {
        workspace: params.workspace,
        servers,
      })
    },
  ))
}

/// Answer one `mcp.reload`.
///
/// The accepted reconcile outlives this task: the caller's budget ends its wait
/// and answers `mcp_reload_in_progress`, while every selected server is still
/// being reconciled. The budget is the request's `timeout_ms` when it carries one
/// and its `deadline_ms` otherwise: a caller may give the transport more time than
/// its own wait, so this answer can still cross the link. The budget starts at
/// entry, so the configuration read spends it rather than granting a second, fresh
/// wait afterwards. Nothing here cancels accepted work, and a caller that
/// withdraws only loses its own answer.
pub fn reload(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask {
      request,
      out: _out,
      stop,
      ..
    } = task;
    // The budget starts at entry, so the configuration read spends it rather
    // than granting a second, fresh wait afterwards.
    let started = Instant::now();
    let params: McpReloadParams = match decode(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    // The wait is the caller's own budget when it sent one: the transport
    // deadline that carried this request is deliberately larger, so answering
    // `timeout` is this side's job rather than the link's.
    let budget = Duration::from_millis(params.timeout_ms.unwrap_or(request.deadline_ms).max(1));
    if stop.is_stopped() {
      return Terminal::Err(cancelled("cancelled"));
    }
    let caller = super::usage::Call::get();
    if let Some(caller) = &caller {
      use sigil_protocol::rpc::reload::ReloadComponent::Mcp;

      use super::usage::{Kind, Resource};
      let scope = params.workspace.as_deref();
      let requested = match &params.servers {
        Some(names) => names.iter().map(|name| Some(name.as_str())).collect(),
        None => vec![None],
      };
      for name in requested {
        if let Err(error) = caller.claim(scope, Resource::new(Mcp, name), Kind::Mutation) {
          return Terminal::Err(error);
        }
      }
    }
    // Acceptance is detached rather than cancelled at the deadline: a slow
    // registry read may finish after this caller left, and the reconcile it
    // accepts still belongs to the workspace.
    let accepting = tokio::spawn({
      let params = params.clone();
      let registry = Arc::clone(&registry);
      let runtime = Arc::clone(&runtime);
      async move {
        let jobs = accept(params, registry, runtime).await?;
        if let Some(caller) = caller {
          let settling = jobs.clone();
          tokio::spawn(async move {
            let _caller = caller;
            for job in settling {
              job.join().await;
            }
          });
        }
        Ok::<_, ProtocolError>(jobs)
      }
    });
    tokio::pin!(accepting);
    let jobs = tokio::select! {
        biased;
        () = stop.stopped() => return Terminal::Err(cancelled("cancelled")),
        outcome = &mut accepting => match outcome {
            Ok(Ok(jobs)) => jobs,
            Ok(Err(error)) => return Terminal::Err(error),
            Err(error) => return Terminal::Err(task_failed(error)),
        },
        () = tokio::time::sleep(budget.saturating_sub(started.elapsed())) => {
            return Terminal::Err(reload_in_progress(&params, budget));
        }
    };
    // Every server of one call shares the one deadline, and each job is itself
    // shared: a concurrent caller joins it instead of restarting the server.
    let waiting = async move {
      let mut servers = Vec::with_capacity(jobs.len());
      for job in jobs {
        let left = budget.saturating_sub(started.elapsed());
        match job.wait(left).await {
          Some(state) => servers.push(state),
          None => return None,
        }
      }
      Some(servers)
    };
    tokio::pin!(waiting);
    tokio::select! {
        biased;
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        outcome = &mut waiting => match outcome {
            Some(servers) => encode(Ok::<_, ProtocolError>(McpLifecycleResult {
                workspace: params.workspace.clone(),
                servers,
            })),
            None => Terminal::Err(reload_in_progress(&params, budget)),
        },
    }
  })
}

/// Re-read the configuration and accept one reconcile per selected server.
///
/// The whole file is parsed and the caller's selection is validated before
/// anything is installed, so a broken `.mcp.json` and a name this target does not
/// configure both leave the registry exactly as it was. That ordering is what
/// keeps a selective reload honest: committing the parsed table first would make
/// an entry this call did not reconcile look already current, so the reload that
/// later names that server would answer `unchanged` while its old process kept
/// running. The commit revalidates the registration the parse read, so a close or
/// reopen that lands in between is still `stale_registration`.
///
/// Commit and acceptance are one blocking transaction, for the same reason a
/// close starts its worker in the admission's synchronous section: a caller that
/// is withdrawn while this thread reads the file must never leave a committed
/// configuration with no accepted reconcile. Acceptance spawns the reconcile
/// tasks, so the blocking thread re-enters the runtime handle it was called from.
async fn accept(
  params: McpReloadParams,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> Result<Vec<Arc<ReloadJob>>, ProtocolError> {
  let McpReloadParams {
    workspace,
    servers: requested,
    ..
  } = params;
  let spawner = tokio::runtime::Handle::current();
  tokio::task::spawn_blocking(move || {
    let staged = match workspace {
      Some(name) => registry.prepare_mcp_reload(&name)?,
      // The node-resident table is re-read from the config file. It has no
      // generations, so there is no registration to revalidate.
      None => registry.prepare_node_mcp_reload()?,
    };
    runtime.check_reload(staged.previous(), staged.current(), requested.as_deref())?;
    registry.commit_mcp_reload(&staged, requested.as_deref())?;
    let _entered = spawner.enter();
    runtime.accept_reload(
      Arc::clone(&registry),
      staged.previous(),
      staged.current(),
      requested.as_deref(),
    )
  })
  .await
  .map_err(task_failed)?
}

/// `timeout` for a caller whose wait expired while the reconcile continues.
///
/// The payload is the shape the host plane's own reload timeout answers with —
/// `reason`, `target`, `timeout` and the `server` a named reload selected — so a
/// model reads one timeout on either plane. `target` is the flat spelling the
/// core addresses targets by: `ws:<workspace>` for a workspace scope, and the
/// node scope's own name for the node-resident one, which has no workspace name
/// to spell. The family's older scope fields stay: every other refusal of this
/// family carries them, and diagnostics built on them must keep working.
fn reload_in_progress(params: &McpReloadParams, budget: Duration) -> ProtocolError {
  let timeout = budget.as_millis() as u64;
  let target = reload_target(params);
  let mut data = json!({
      "reason": REASON_MCP_RELOAD_IN_PROGRESS,
      "target": target,
      "timeout": timeout,
  });
  match &params.workspace {
    Some(name) => data["workspace"] = json!(name),
    None => data["scope"] = json!(NODE_SCOPE_NAME),
  }
  // One named server keeps the family's `server` spelling, which a host-plane
  // reload always answers with; a multi-server selection keeps the list, which
  // a single `server` cannot express.
  match params.servers.as_deref() {
    None | Some([]) => {}
    Some([only]) => data["server"] = json!(only),
    Some(names) => data["servers"] = json!(names),
  }
  let described = match &params.workspace {
    Some(name) => format!("workspace {name:?}"),
    None => "the node-resident MCP servers".to_string(),
  };
  ProtocolError::new(
    ErrorCode::Timeout,
    format!(
      "the MCP reload of {described} is still running after {timeout} ms; it continues, so observe it with mcp_ls"
    ),
  )
  .with_data(data)
}

/// The flat target spelling of one reload: `ws:<workspace>`, or the node scope's
/// own name for the node-resident servers, whose node name this process does not
/// know.
fn reload_target(params: &McpReloadParams) -> String {
  match &params.workspace {
    Some(name) => format!("ws:{name}"),
    None => NODE_SCOPE_NAME.to_string(),
  }
}

fn task_failed(error: tokio::task::JoinError) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("the MCP reload task failed: {error}"),
  )
  .with_data(json!({ "reason": REASON_TASK_FAILED }))
}

/// Answer one `mcp.list`.
pub fn list(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpListParams, _agent| async move {
      let (workspace, mut pending_config) =
        tokio::task::spawn_blocking(move || registry.mcp_snapshot(params.workspace.as_deref()))
          .await
          .map_err(task_failed)??;
      let requested = params.servers;
      if let (Some(changes), Some(names)) = (&mut pending_config, &requested) {
        changes.retain(|change| {
          change
            .server
            .as_ref()
            .is_none_or(|name| names.contains(name))
        });
        if changes.is_empty() {
          pending_config = None;
        }
      }
      // A stopped or newly declared server can make list fail. The error stays
      // authoritative, but must not hide the only repair path for a node scope.
      let listed = match select(&workspace, requested.as_deref()) {
        Ok(selected) => {
          runtime
            .list(&workspace, &selected, params.selector.as_deref())
            .await
        }
        Err(error) => Err(error),
      };
      let (servers, page) = listed.map_err(|mut error| {
        if let Some(changes) = &pending_config {
          let data = error.data.get_or_insert_with(|| serde_json::json!({}));
          if let Some(fields) = data.as_object_mut() {
            fields.insert("pending_config".into(), serde_json::json!(changes));
          }
        }
        error
      })?;
      Ok(McpListResult {
        pending_config,
        workspace: (!workspace.is_node()).then_some(workspace.name),
        servers,
        page,
      })
    },
  ))
}

/// Answer one `mcp.describe`.
pub fn describe(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpToolParams, _agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      let server = select_one(&workspace, &params.server)?;
      runtime
        .describe(&workspace, server, &params.tool, params.selector.as_deref())
        .await
    },
  ))
}

/// Answer one `mcp.resources`: one page of every selected server's rows and the
/// servers that could not answer.
pub fn resources(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpResourcesParams, _agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      let selected = select(&workspace, params.servers.as_deref())?;
      let (servers, page) = runtime
        .resources(&workspace, &selected, params.selector.as_deref())
        .await?;
      Ok(McpResourcesResult {
        workspace: params.workspace,
        servers,
        page,
      })
    },
  ))
}

/// Answer one `mcp.resource`: one URI of one server.
///
/// The answer is one page of the document the resource's parts spell, and never a
/// stored result: the selector bounds the page, lines it left unread come back as
/// `next_selector`, and the response carries no `id` however large the resource
/// is. A multipart answer is that one document in response order, so its page can
/// cross a part boundary; the facts still name every part with the bytes the
/// server sent. When `program_bytes` is present, `program` carries the raw
/// upstream `ReadResourceResult`, including every text and base64 blob part,
/// bounded by that budget without being replaced by the page.
pub fn resource(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpResourceParams, _agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      let server = select_one(&workspace, &params.server)?;
      let answer = runtime
        .resource(
          &workspace,
          server,
          &params.uri,
          params.selector.as_deref(),
          params.program_bytes.is_some(),
        )
        .await?;
      let program = match (params.program_bytes, answer.raw.as_ref()) {
        (Some(max_bytes), Some(raw)) => Some(bounded_program(raw, max_bytes)),
        _ => None,
      };
      Ok(McpResult {
        value: encode_value(answer.result)?,
        id: None,
        // Nothing of a resource is stored, so every part is named but none is
        // marked as living in a result file. The page numbers say how much of
        // the resource's text this page served and whether any is left.
        facts: Facts {
          bytes_seen: answer.page.bytes_seen,
          bytes_kept: answer.page.bytes_kept,
          total_lines: answer.page.total_lines,
          source_complete: answer.page.complete,
          parts: facts_of(&answer.blocks, false),
          ..Facts::default()
        },
        program,
      })
    },
  ))
}

/// Answer one `mcp.call`.
pub fn call(
  task: StreamTask,
  registry: Arc<Registry>,
  runtime: Arc<McpRuntime>,
  streams: Arc<StreamStore>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(answer(
    task,
    move |params: McpCallParams, agent| async move {
      let workspace = target(&registry, params.workspace.as_deref())?;
      // Capture ownership from the target resolved before the call, so a close
      // and reopen of the same alias while the server runs cannot move the
      // stored answer onto the new root.
      let owner = match workspace.scope {
        McpScope::Workspace => {
          crate::stream::ResultOwner::workspace(agent.as_deref(), &workspace.name, &workspace.root)
        }
        McpScope::Node => crate::stream::ResultOwner::node(agent.as_deref()),
      };
      let program_bytes = params.program_bytes;
      let server = select_one(&workspace, &params.server)?;
      // A budget the node cannot honour is a refused request, never something
      // that runs the tool and fails afterwards.
      let budget = response_budget(&streams, params.max_bytes)?;
      let answer = runtime
        .call(&workspace, server, &params.tool, params.arguments)
        .await?;
      // Program data is the upstream answer's own JSON, measured before the
      // inline result is folded or a display summary replaces it. No program
      // request means no copy of that answer.
      let program = program_bytes.map(|max_bytes| bounded_program(&answer.result, max_bytes));
      let mut result = bounded(&streams, owner, budget, answer.result, &answer.blocks)?;
      result.program = program;
      Ok(result)
    },
  ))
}

/// The caller's byte budget, inside the node's retention rules.
///
/// The node owns the retention rules, so the caller's budget has to sit inside
/// them: the same refusal `shell.run` gives, not a silent clamp, because a budget
/// the node cannot honour is a broken request. A call spends it as its stored
/// result's inline budget.
fn response_budget(
  streams: &Arc<StreamStore>,
  max_bytes: Option<u64>,
) -> Result<u64, ProtocolError> {
  match max_bytes {
    None => Ok(DEFAULT_RESULT_BYTES),
    Some(value) if crate::stream::valid_budget(value, streams.limits()) => Ok(value),
    Some(value) => Err(
      ProtocolError::new(
        ErrorCode::BadFrame,
        format!(
          "max_bytes {value} is outside the retention rules ({}..{})",
          4 * vfs_core::fold::FOLD_WIDTH,
          streams.limits().retain
        ),
      )
      .with_data(serde_json::json!({
          "reason": REASON_INVALID_PARAMS,
          "field": "max_bytes",
          "max_bytes": streams.limits().retain,
          "min_bytes": 4 * vfs_core::fold::FOLD_WIDTH,
      })),
    ),
  }
}

/// Keep an answer inside the caller's inline budget.
///
/// The blocks that carry text are folded into one node-owned result, exactly like a
/// command's output: a small answer never leaves memory, has no id, and keeps the
/// upstream object as its value. An answer that crosses `max_bytes` is stored, and
/// the value becomes the summary a caller can read the tail from. Blocks that are
/// not text are never written to the body; they are named in `facts.parts`.
fn bounded(
  streams: &Arc<StreamStore>,
  owner: crate::stream::ResultOwner,
  budget: u64,
  value: serde_json::Value,
  blocks: &[Block],
) -> Result<McpResult, ProtocolError> {
  let stream = Stream::foreground(Arc::clone(streams), Some(owner.key()), budget);
  let mut truncated = false;
  'blocks: for block in blocks {
    let Some(text) = &block.text else {
      continue;
    };
    // The chunk size is the memory bound, not a preference: the folder only
    // hands a segment over when it fills, so a whole megabyte in one write would
    // let one still-open line grow past the stop threshold before it is checked.
    let mut rest = text.as_bytes();
    while !rest.is_empty() {
      let take = rest.len().min(GROUP_BYTES);
      if stream.write(Channel::Body, &rest[..take]) == Verdict::Ceiling {
        // The answer already arrived in full; there is no process left to
        // cancel, so the ceiling only marks the stored result incomplete.
        truncated = true;
        break 'blocks;
      }
      rest = &rest[take..];
    }
    // One block is one line (or more, when its own text has breaks): the
    // separator only closes a line the block left open, so a trailing newline
    // never becomes a second, empty one.
    if !text.ends_with('\n') && stream.write(Channel::Body, b"\n") == Verdict::Ceiling {
      truncated = true;
      break;
    }
  }
  let mut facts = stream.finish(if truncated {
    EndReason::Ceiling
  } else {
    EndReason::SourceEnd
  });
  // A stream whose spill or close could not reach storage stays open; the
  // upstream already answered, so the caller must not replay the tool call.
  if !stream.closed() {
    return Err(result_unavailable_after_execution());
  }
  let id = stream.id();
  // `stored` describes the node-owned result, so it is only true when one exists:
  // a fitting answer carries its blocks in `value` and stores none of them.
  facts.parts = facts_of(blocks, id.is_some());
  let value = match &id {
    None => value,
    Some(_) => {
      let summary = McpSummary {
        is_error: value.get("isError").and_then(serde_json::Value::as_bool),
        result: stream.tail().body,
        bytes: blocks.iter().map(|block| block.bytes).sum(),
        complete: facts.incomplete_reason.is_none()
          && !facts.head_dropped
          && !facts.partial_first_line,
        parts: facts.parts.clone(),
      };
      encode_value(summary).map_err(|_| result_unavailable_after_execution())?
    }
  };
  Ok(McpResult {
    value,
    id,
    facts,
    program: None,
  })
}

/// The raw upstream object as program data, or an explicit limit when it does
/// not fit the opted-in budget; a limit never carries a rendered page in place
/// of the payload.
fn bounded_program(value: &serde_json::Value, max_bytes: u64) -> ProgramData {
  if ProgramData::fits(value, max_bytes) {
    ProgramData::complete(value.clone())
  } else {
    ProgramData::limit()
  }
}

/// The upstream answered, but the answer could not be boxed or stored.
///
/// This is deliberately distinct from a refusal before dispatch and from an
/// upstream failure: the tool may already have had its effect, so a caller must
/// not retry it to "recover" the result.
fn result_unavailable_after_execution() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Gone,
    "the MCP tool call completed, but its result could not be stored; do not repeat the tool call",
  )
  .with_data(json!({
    "reason": REASON_RESULT_UNAVAILABLE,
    "execution_completed": true,
  }))
}

/// The per-block half of the facts, in response order.
fn facts_of(blocks: &[Block], stored: bool) -> Vec<FactPart> {
  blocks
    .iter()
    .enumerate()
    .map(|(index, block)| FactPart {
      index: index as u64,
      kind: block.kind,
      mime: block.mime.clone(),
      bytes: block.bytes,
      stored: stored && block.text.is_some(),
    })
    .collect()
}

/// One value as JSON, with the family's own error when it cannot be encoded.
fn encode_value<T: Serialize>(value: T) -> Result<serde_json::Value, ProtocolError> {
  serde_json::to_value(value).map_err(|error| {
    ProtocolError::new(
      ErrorCode::UpstreamError,
      format!("cannot encode an MCP answer: {error}"),
    )
    .with_data(json!({ "reason": REASON_MCP_ENCODE_FAILED }))
  })
}

/// Decode, decide whether the request still matters, and answer inside its deadline.
///
/// The three controls are the request's, not the server's: a withdrawn request
/// answers `cancelled` before it starts a process, the relative deadline answers
/// `timeout` at the deadline, and the work is dropped when either wins, so a
/// pending `tools/call` sends `notifications/cancelled` upstream through the SDK
/// rather than running to completion for nobody.
async fn answer<P, T, F, Fut>(task: StreamTask, work: F) -> Terminal
where
  P: DeserializeOwned,
  T: Serialize,
  F: FnOnce(P, Option<String>) -> Fut,
  Fut: Future<Output = Result<T, ProtocolError>>,
{
  let StreamTask {
    request,
    out: _out,
    stop,
    ..
  } = task;
  let params: P = match decode(&request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  if stop.is_stopped() {
    return Terminal::Err(cancelled("cancelled"));
  }
  let agent = request.agent.clone();
  let deadline = Duration::from_millis(request.deadline_ms);
  tokio::select! {
      biased;
      // The loop already answered `cancelled`; this task only drops its work.
      () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
      () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
      outcome = work(params, agent) => encode(outcome),
  }
}

/// The MCP scope one request names.
///
/// An absent workspace selects the node-resident runtime: the servers the node
/// started with itself. A present one keeps selecting that workspace, exactly as
/// before.
fn target(registry: &Registry, workspace: Option<&str>) -> Result<McpWorkspace, ProtocolError> {
  match workspace {
    Some(name) => registry.mcp(name),
    None => Ok(registry.node_mcp()),
  }
}

/// The configured servers one request selects, in configuration order.
///
/// Absent selects every server the workspace configures; an empty list selects
/// none, which is a successful request that changes nothing. A name the workspace
/// does not configure is a broken request, not an empty selection.
fn select<'a>(
  workspace: &'a McpWorkspace,
  requested: Option<&[String]>,
) -> Result<Vec<&'a McpServer>, ProtocolError> {
  let Some(names) = requested else {
    return Ok(workspace.servers.iter().collect());
  };
  if names.is_empty() {
    return Ok(Vec::new());
  }
  let mut unknown: Vec<&str> = names
    .iter()
    .filter(|name| !workspace.servers.iter().any(|server| &server.name == *name))
    .map(String::as_str)
    .collect();
  unknown.sort_unstable();
  unknown.dedup();
  if !unknown.is_empty() {
    return Err(unknown_servers(workspace, &unknown));
  }
  Ok(
    workspace
      .servers
      .iter()
      .filter(|server| names.contains(&server.name))
      .collect(),
  )
}

/// The one configured server a `mcp.describe` or `mcp.call` names.
fn select_one<'a>(workspace: &'a McpWorkspace, name: &str) -> Result<&'a McpServer, ProtocolError> {
  workspace
    .servers
    .iter()
    .find(|server| server.name == name)
    .ok_or_else(|| unknown_servers(workspace, &[name]))
}

fn unknown_servers(workspace: &McpWorkspace, names: &[&str]) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!(
      "{} configures no MCP server named {}",
      workspace.described(),
      names.join(", ")
    ),
  )
  .with_data(workspace.error_data(&[
    ("reason", json!(REASON_INVALID_PARAMS)),
    ("field", json!("servers")),
    ("unknown", json!(names)),
    (
      "known",
      json!(
              workspace
                  .servers
                  .iter()
                  .map(|server| server.name.as_str())
                  .collect::<Vec<_>>()
          ),
    ),
  ]))
}

#[cfg(test)]
mod tests;
