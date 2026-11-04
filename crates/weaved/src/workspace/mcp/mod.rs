//! The workspace's MCP servers: what a project configures, what is running, and
//! the `mcp.*` family answered against it.
//!
//! The pieces:
//!
//! * [`config`] reads `.mcp.json` into typed stdio entries and
//!   refuses anything that cannot be one. Open, reload and listing still start
//!   nothing.
//! * [`manager`] owns the process-wide instances — one per (workspace
//!   registration, server) — the lifecycle transitions, the catalog and the calls.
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
//! * `mcp.list` enumerates every page of every selected server's tools and passes
//!   the upstream `Tool` objects through as their own JSON. It requires those
//!   servers to be running and never starts one; an empty catalog is a valid answer.
//! * `mcp.describe` answers one tool's own JSON from the catalog the server last
//!   enumerated, without enumerating. Before that enumeration, and after a
//!   `tools/list_changed`, there is no current catalog and the answer is
//!   `mcp_unavailable`; a name that is not in it is `path_invalid`.
//! * `mcp.call` runs one tool and answers the upstream's own `CallToolResult`. It
//!   needs no catalog and never starts a server. A tool-level `isError` result stays
//!   a successful call.
//!
//! Every one of them runs on the streaming request path, inside the caller's
//! relative deadline and stop latch, so a handshake, a pagination walk, a describe
//! and a call are all bounded and all cancellable.

mod catalog;
mod client;
mod config;
mod manager;
mod tap;

#[cfg(test)]
mod test_server;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use sigil_protocol::{
    ErrorCode, McpCallParams, McpLifecycleResult, McpListResult, McpServersParams, McpToolParams,
    ProtocolError,
};

use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode, encode};
use crate::workspace::Registry;

pub use self::config::McpServer;
pub use self::manager::McpRuntime;

pub(crate) use self::config::discover;

/// `data.reason` for a request whose `servers` or `server` names something the
/// workspace does not configure.
pub const REASON_INVALID_PARAMS: &str = "invalid_params";

/// `data.reason` for an operation that needs a running server and has none.
pub const REASON_MCP_STOPPED: &str = "mcp_stopped";

/// `data.reason` for a describe before the server listed its tools, and for one
/// after a `tools/list_changed` invalidated the catalog.
pub const REASON_MCP_NOT_LISTED: &str = "mcp_not_listed";

/// `data.reason` for a describe naming a tool the current catalog does not hold.
pub const REASON_MCP_UNKNOWN_TOOL: &str = "mcp_unknown_tool";

/// `data.reason` for a process or handshake that did not come up.
pub const REASON_MCP_START_FAILED: &str = "mcp_start_failed";

/// `data.reason` for a stop whose cleanup did not confirm before the bound.
pub const REASON_MCP_STOP_INCOMPLETE: &str = "mcp_stop_incomplete";

/// `data.reason` for a `tools/list` that failed.
pub const REASON_MCP_LIST_FAILED: &str = "mcp_list_failed";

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

/// One workspace's MCP servers, as the registry knows them right now.
///
/// `registration` is the identity of this generation. A close and a reopen of the
/// same name produce a different value, so a stop, a close or a reload ends exactly
/// the servers it was about and never a newer registration's.
#[derive(Debug, Clone)]
pub struct McpWorkspace {
    /// Registered workspace name.
    pub name: String,
    /// Identity of this registration, distinct from a later one under the name.
    pub registration: u64,
    /// Canonical root: the directory every child is started in.
    pub root: PathBuf,
    /// Configured servers, in configuration order.
    pub servers: Vec<McpServer>,
    /// Effective policy every child of this generation runs under.
    pub access: crate::sandbox::WorkspaceAccess,
}

/// Answer one `mcp.start`.
pub fn start(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    if let Err(error) =
        crate::exec::require_capability(&task.request, sigil_protocol::ProcessCapability::Mcp)
    {
        return Box::pin(async move { Terminal::Err(error) });
    }
    Box::pin(answer(task, move |params: McpServersParams| async move {
        let workspace = registry.mcp(&params.workspace)?;
        let selected = select(&workspace, params.servers.as_deref())?;
        let servers = runtime.start(&workspace, &selected).await?;
        Ok(McpLifecycleResult {
            workspace: params.workspace,
            servers,
        })
    }))
}

/// Answer one `mcp.stop`.
pub fn stop(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(answer(task, move |params: McpServersParams| async move {
        let workspace = registry.mcp(&params.workspace)?;
        let selected = select(&workspace, params.servers.as_deref())?;
        let servers = runtime.stop(&workspace, &selected).await?;
        Ok(McpLifecycleResult {
            workspace: params.workspace,
            servers,
        })
    }))
}

/// Answer one `mcp.restart`.
pub fn restart(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    if let Err(error) =
        crate::exec::require_capability(&task.request, sigil_protocol::ProcessCapability::Mcp)
    {
        return Box::pin(async move { Terminal::Err(error) });
    }
    Box::pin(answer(task, move |params: McpServersParams| async move {
        let workspace = registry.mcp(&params.workspace)?;
        let selected = select(&workspace, params.servers.as_deref())?;
        let servers = runtime.restart(&workspace, &selected).await?;
        Ok(McpLifecycleResult {
            workspace: params.workspace,
            servers,
        })
    }))
}

/// Answer one `mcp.list`.
pub fn list(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(answer(task, move |params: McpServersParams| async move {
        let workspace = registry.mcp(&params.workspace)?;
        let selected = select(&workspace, params.servers.as_deref())?;
        let servers = runtime.list(&workspace, &selected).await?;
        Ok(McpListResult {
            workspace: params.workspace,
            servers,
        })
    }))
}

/// Answer one `mcp.describe`.
pub fn describe(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(answer(task, move |params: McpToolParams| async move {
        let workspace = registry.mcp(&params.workspace)?;
        let server = select_one(&workspace, &params.server)?;
        runtime.describe(&workspace, server, &params.tool).await
    }))
}

/// Answer one `mcp.call`.
pub fn call(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    if let Err(error) =
        crate::exec::require_capability(&task.request, sigil_protocol::ProcessCapability::Mcp)
    {
        return Box::pin(async move { Terminal::Err(error) });
    }
    Box::pin(answer(task, move |params: McpCallParams| async move {
        let workspace = registry.mcp(&params.workspace)?;
        let server = select_one(&workspace, &params.server)?;
        runtime
            .call(&workspace, server, &params.tool, params.arguments)
            .await
    }))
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
    F: FnOnce(P) -> Fut,
    Fut: Future<Output = Result<T, ProtocolError>>,
{
    let StreamTask {
        request,
        out: _out,
        stop,
    } = task;
    let params: P = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    if stop.is_stopped() {
        return Terminal::Err(cancelled("cancelled"));
    }
    let deadline = Duration::from_millis(request.deadline_ms);
    tokio::select! {
        biased;
        // The loop already answered `cancelled`; this task only drops its work.
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
        outcome = work(params) => encode(outcome),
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
    Ok(workspace
        .servers
        .iter()
        .filter(|server| names.contains(&server.name))
        .collect())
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
            "workspace {:?} configures no MCP server named {}",
            workspace.name,
            names.join(", ")
        ),
    )
    .with_data(json!({
        "reason": REASON_INVALID_PARAMS,
        "field": "servers",
        "workspace": workspace.name,
        "unknown": names,
        "known": workspace
            .servers
            .iter()
            .map(|server| server.name.as_str())
            .collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::Value;
    use sigil_protocol::{
        METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESTART,
        METHOD_MCP_START, METHOD_MCP_STOP, Request, WorkspaceStatus,
    };
    use tokio::sync::mpsc;

    use crate::exec::StopSignal;
    use crate::workspace::mcp::test_server::{Fixture, Harness, eventually, project};

    fn request(id: &str, method: &str, params: Value, deadline_ms: u64) -> Request {
        Request {
            id: id.to_string(),
            method: method.to_string(),
            params,
            agent: None,
            session: None,
            grant_roots: None,
            grant_capabilities: Some(sigil_protocol::ProcessCapability::ALL.to_vec()),
            deadline_ms,
        }
    }

    /// One streaming request, plus the latch that withdraws it.
    fn task(request: Request) -> (StreamTask, StopSignal) {
        let (out, _events) = mpsc::channel(8);
        let stop = StopSignal::new();
        (
            StreamTask {
                request,
                out,
                stop: stop.clone(),
            },
            stop,
        )
    }

    fn call_params(workspace: &str, arguments: Value) -> Value {
        json!({
            "workspace": workspace,
            "server": "alpha",
            "tool": "echo",
            "arguments": arguments,
        })
    }

    #[tokio::test]
    async fn every_mcp_method_is_answered_on_the_streaming_path() {
        let harness = Harness::new();
        harness.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-stream", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);

        let (stream, _stop) = task(request(
            "s1",
            METHOD_MCP_START,
            json!({ "workspace": workspace.name }),
            5_000,
        ));
        let Terminal::Ok(value) = start(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("start must succeed");
        };
        let lifecycle: McpLifecycleResult =
            serde_json::from_value(value).expect("lifecycle result shape");
        assert_eq!(lifecycle.workspace, workspace.name);
        assert_eq!(lifecycle.servers[0].status, WorkspaceStatus::Running);

        let (stream, _stop) = task(request(
            "l1",
            METHOD_MCP_LIST,
            json!({ "workspace": workspace.name }),
            5_000,
        ));
        let Terminal::Ok(value) = list(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("list must succeed");
        };
        let listed: McpListResult = serde_json::from_value(value).expect("list result shape");
        assert_eq!(listed.servers[0].server, "alpha");
        assert_eq!(listed.servers[0].tools[0]["name"], "echo");

        let (stream, _stop) = task(request(
            "d1",
            METHOD_MCP_DESCRIBE,
            json!({ "workspace": workspace.name, "server": "alpha", "tool": "echo" }),
            5_000,
        ));
        let Terminal::Ok(value) =
            describe(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("describe must succeed");
        };
        assert_eq!(value["name"], "echo");

        let (stream, _stop) = task(request(
            "c0",
            METHOD_MCP_CALL,
            call_params(&workspace.name, json!({ "text": "hello" })),
            5_000,
        ));
        let Terminal::Ok(value) = call(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("call must succeed");
        };
        assert_eq!(value["content"][0]["text"], "ok");

        let (stream, _stop) = task(request(
            "r1",
            METHOD_MCP_RESTART,
            json!({ "workspace": workspace.name, "servers": ["alpha"] }),
            5_000,
        ));
        let Terminal::Ok(value) =
            restart(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("restart must succeed");
        };
        let restarted: McpLifecycleResult =
            serde_json::from_value(value).expect("lifecycle result shape");
        assert_eq!(restarted.servers[0].status, WorkspaceStatus::Running);

        let (stream, _stop) = task(request(
            "p1",
            METHOD_MCP_STOP,
            json!({ "workspace": workspace.name }),
            5_000,
        ));
        let Terminal::Ok(value) = stop(stream, registry, runtime).await else {
            panic!("stop must succeed");
        };
        let stopped: McpLifecycleResult =
            serde_json::from_value(value).expect("lifecycle result shape");
        assert_eq!(stopped.servers[0].status, WorkspaceStatus::Stopped);
    }

    #[tokio::test]
    async fn a_deadline_bounds_a_slow_handshake() {
        let harness = Harness::new();
        let handle = harness.server(
            "alpha",
            Fixture::default().slow_initialize(Duration::from_secs(30)),
        );
        let (registry, workspace) = project("mcp-slow-initialize", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);

        let (stream, _stop) = task(request(
            "s3",
            METHOD_MCP_START,
            json!({ "workspace": workspace.name }),
            150,
        ));
        let terminal = start(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("a handshake that outlives the deadline must answer timeout");
        };
        assert_eq!(error.code.as_str(), "timeout");
        assert_eq!(handle.initializes(), 1, "the handshake was attempted");
        assert_eq!(
            harness
                .runtime
                .status(&workspace.name, workspace.registration, "alpha"),
            WorkspaceStatus::Stopped,
            "a start that never finished installs no instance"
        );
    }

    #[tokio::test]
    async fn a_deadline_bounds_a_slow_call_and_tells_the_upstream() {
        let harness = Harness::new();
        let handle = harness.server(
            "alpha",
            Fixture::default().slow_calls(Duration::from_secs(30)),
        );
        let (registry, workspace) = project("mcp-deadline", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);
        runtime
            .start(&workspace, &[&workspace.servers[0]])
            .await
            .expect("start");

        let (stream, _stop) = task(request(
            "c1",
            METHOD_MCP_CALL,
            call_params(&workspace.name, json!({ "text": "hello" })),
            100,
        ));
        let terminal = call(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("a call that outlives the deadline must answer timeout");
        };
        assert_eq!(error.code.as_str(), "timeout");
        assert_eq!(error.reason(), Some("deadline"));
        eventually("the upstream to be told the call was abandoned", || {
            handle.cancelled() >= 1
        })
        .await;
    }

    #[tokio::test]
    async fn a_withdrawn_request_answers_cancelled_and_stops_the_call() {
        let harness = Harness::new();
        let handle = harness.server(
            "alpha",
            Fixture::default().slow_calls(Duration::from_secs(30)),
        );
        let (registry, workspace) = project("mcp-cancel", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);
        runtime
            .start(&workspace, &[&workspace.servers[0]])
            .await
            .expect("start");

        let (stream, stop) = task(request(
            "c2",
            METHOD_MCP_CALL,
            call_params(&workspace.name, json!({})),
            30_000,
        ));
        let answering = tokio::spawn(call(stream, registry, runtime));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !answering.is_finished(),
            "the call must still be waiting for the slow tool"
        );
        stop.stop();
        let terminal = answering.await.expect("the answering task");
        let Terminal::Err(error) = terminal else {
            panic!("a withdrawn request must answer cancelled");
        };
        assert_eq!(error.code.as_str(), "cancelled");
        eventually("the upstream to be told the call was cancelled", || {
            handle.cancelled() >= 1
        })
        .await;
    }

    #[tokio::test]
    async fn a_request_withdrawn_before_it_starts_never_runs_a_program() {
        let harness = Harness::new();
        let handle = harness.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-cancel-before", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);

        let (stream, stop) = task(request(
            "s2",
            METHOD_MCP_START,
            json!({ "workspace": workspace.name }),
            5_000,
        ));
        stop.stop();
        let terminal = start(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("a withdrawn start must answer cancelled");
        };
        assert_eq!(error.code.as_str(), "cancelled");
        assert_eq!(
            handle.initializes(),
            0,
            "a request that was already withdrawn must not start a process"
        );
    }

    #[tokio::test]
    async fn a_call_without_the_mcp_capability_is_denied_before_dispatch() {
        let harness = Harness::new();
        let handle = harness.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-call-capability", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);

        let mut denied = request(
            "c5",
            METHOD_MCP_CALL,
            call_params(&workspace.name, json!({})),
            5_000,
        );
        denied.grant_capabilities = Some(vec![sigil_protocol::ProcessCapability::Shell]);
        let (stream, _stop) = task(denied);
        let terminal = call(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("a call without mcp capability must fail");
        };
        assert_eq!(error.code.as_str(), "grant_denied");
        assert_eq!(error.reason(), Some("process_not_granted"));
        assert_eq!(handle.initializes(), 0);
    }

    #[tokio::test]
    async fn a_call_needs_no_catalog_and_never_starts_a_server() {
        let harness = Harness::new();
        let handle = harness.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-call-nostart", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);

        let (stream, _stop) = task(request(
            "c3",
            METHOD_MCP_CALL,
            call_params(&workspace.name, json!({})),
            5_000,
        ));
        let terminal = call(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("a call to a stopped server must fail");
        };
        assert_eq!(error.code.as_str(), "mcp_unavailable");
        assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));
        assert_eq!(handle.initializes(), 0);
    }

    #[tokio::test]
    async fn arguments_that_are_not_an_object_are_a_broken_frame() {
        let harness = Harness::new();
        harness.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-arguments", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);

        let (stream, _stop) = task(request(
            "c4",
            METHOD_MCP_CALL,
            call_params(&workspace.name, json!([1, 2])),
            5_000,
        ));
        let terminal = call(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("arguments must be an object");
        };
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(
            error.data.expect("structured data")["reason"],
            "invalid_params"
        );
    }

    #[test]
    fn a_missing_arguments_field_is_an_empty_object() {
        let params: McpCallParams = serde_json::from_value(json!({
            "workspace": "proj",
            "server": "alpha",
            "tool": "echo",
        }))
        .expect("the field is optional");
        assert!(params.arguments.is_empty());
    }

    #[tokio::test]
    async fn an_unknown_workspace_is_the_familys_own_error() {
        let harness = Harness::new();
        let runtime = Arc::clone(&harness.runtime);
        let registry = Arc::new(Registry::new());

        let (stream, _stop) = task(request(
            "l2",
            METHOD_MCP_LIST,
            json!({ "workspace": "nope" }),
            5_000,
        ));
        let terminal = list(stream, registry, runtime).await;
        let Terminal::Err(error) = terminal else {
            panic!("an unknown workspace must fail");
        };
        assert_eq!(error.code.as_str(), "ws_unknown");
    }

    #[test]
    fn a_selection_of_no_servers_changes_nothing_and_an_unknown_name_is_broken() {
        let (_registry, workspace) = project("mcp-selection", &["alpha", "beta"]);

        assert!(
            select(&workspace, Some(&[]))
                .expect("an empty selection")
                .is_empty()
        );
        assert_eq!(
            select(&workspace, None)
                .expect("every configured server")
                .len(),
            2
        );

        let duplicate = vec!["alpha".to_string(), "alpha".to_string()];
        let chosen = select(&workspace, Some(&duplicate)).expect("one server, named twice");
        assert_eq!(chosen.len(), 1, "a repeated name is still one server");
        assert_eq!(chosen[0].name, "alpha");

        let error = select(&workspace, Some(&["nope".to_string()])).expect_err("unknown name");
        assert_eq!(error.code.as_str(), "bad_frame");
        let data = error.data.expect("structured data");
        assert_eq!(data["unknown"], json!(["nope"]));
        assert_eq!(data["known"], json!(["alpha", "beta"]));

        let error = select_one(&workspace, "nope").expect_err("unknown name");
        assert_eq!(error.code.as_str(), "bad_frame");
    }
}
