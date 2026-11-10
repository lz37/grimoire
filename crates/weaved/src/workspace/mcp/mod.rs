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
//! `mcp.call` and `mcp.resource` keep one answer inside the caller's `max_bytes`
//! (default [`DEFAULT_RESULT_BYTES`]): the text blocks are folded into one
//! node-owned [`Stream`], an answer that fits keeps the upstream object as its
//! value and never touches the disk, and a larger one is stored under an `id` and
//! answered with its tail plus an [`McpSummary`]. Blocks that are not text never
//! enter the stored body; they are named in `facts.parts`.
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
    DEFAULT_RESULT_BYTES, ErrorCode, FactPart, FactPartKind, McpCallParams, McpLifecycleResult,
    McpListResult, McpResourceParams, McpResourceResult, McpResourcesParams, McpResourcesResult,
    McpResult, McpServersParams, McpSummary, McpToolParams, ProtocolError,
};

use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode, encode};
use crate::stream::store::{Channel, EndReason, StreamStore};
use crate::stream::writer::{GROUP_BYTES, Stream, Verdict};
use crate::workspace::Registry;

pub use self::config::McpServer;
pub use self::manager::McpRuntime;

pub(crate) use self::config::discover;

/// `data.reason` for a request whose `servers` or `server` names something the
/// workspace does not configure.
pub const REASON_INVALID_PARAMS: &str = "invalid_params";

/// `data.reason` for an operation that needs a running server and has none.
pub const REASON_MCP_STOPPED: &str = "mcp_stopped";

/// `data.reason` for an operation that needs a server the node's idle ticker
/// ended because `[mcp] idle_ms` passed without a request touching it.
pub const REASON_MCP_IDLE_STOPPED: &str = "idle_stopped";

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
    /// Environment every child of this generation is started with.
    pub environment: crate::workspace::Environment,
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

/// One content block of an answer, as the stored body and the facts see it.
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

/// One resource's answer: the typed value and the blocks to stream.
#[derive(Debug)]
pub struct ResourceAnswer {
    pub result: McpResourceResult,
    pub blocks: Vec<Block>,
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
            let workspace = registry.mcp(&params.workspace)?;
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
            let workspace = registry.mcp(&params.workspace)?;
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
            let workspace = registry.mcp(&params.workspace)?;
            let selected = select(&workspace, params.servers.as_deref())?;
            let servers = runtime.restart(&workspace, &selected).await?;
            Ok(McpLifecycleResult {
                workspace: params.workspace,
                servers,
            })
        },
    ))
}

/// Answer one `mcp.list`.
pub fn list(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(answer(
        task,
        move |params: McpServersParams, _agent| async move {
            let workspace = registry.mcp(&params.workspace)?;
            let selected = select(&workspace, params.servers.as_deref())?;
            let servers = runtime.list(&workspace, &selected).await?;
            Ok(McpListResult {
                workspace: params.workspace,
                servers,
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
            let workspace = registry.mcp(&params.workspace)?;
            let server = select_one(&workspace, &params.server)?;
            runtime.describe(&workspace, server, &params.tool).await
        },
    ))
}

/// Answer one `mcp.resources`.
///
/// One page per selected server, plus that server's templates on the first page.
/// A server that is stopped, or that never declared the `resources` capability, is
/// reported in its own entry: the other servers still answer.
pub fn resources(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(answer(
        task,
        move |params: McpResourcesParams, _agent| async move {
            let workspace = registry.mcp(&params.workspace)?;
            let selected = select(&workspace, params.servers.as_deref())?;
            let servers = runtime
                .resources(&workspace, &selected, params.cursor)
                .await?;
            Ok(McpResourcesResult {
                workspace: params.workspace,
                servers,
            })
        },
    ))
}

/// Answer one `mcp.resource`: one URI of one server.
pub fn resource(
    task: StreamTask,
    registry: Arc<Registry>,
    runtime: Arc<McpRuntime>,
    streams: Arc<StreamStore>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(answer(
        task,
        move |params: McpResourceParams, agent| async move {
            let workspace = registry.mcp(&params.workspace)?;
            let server = select_one(&workspace, &params.server)?;
            let answer = runtime.resource(&workspace, server, &params.uri).await?;
            let value = encode_value(answer.result)?;
            bounded(&streams, agent, params.max_bytes, value, &answer.blocks)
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
            let workspace = registry.mcp(&params.workspace)?;
            let server = select_one(&workspace, &params.server)?;
            let answer = runtime
                .call(&workspace, server, &params.tool, params.arguments)
                .await?;
            bounded(
                &streams,
                agent,
                params.max_bytes,
                answer.result,
                &answer.blocks,
            )
        },
    ))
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
    agent: Option<String>,
    max_bytes: Option<u64>,
    value: serde_json::Value,
    blocks: &[Block],
) -> Result<McpResult, ProtocolError> {
    // The node owns the retention rules, so the caller's budget has to sit inside
    // them: the same refusal `shell.run` gives, not a silent clamp, because a
    // budget the node cannot store is a broken request.
    let budget = match max_bytes {
        None => DEFAULT_RESULT_BYTES,
        Some(value) if crate::stream::writer::valid_budget(value, streams.limits()) => value,
        Some(value) => {
            return Err(ProtocolError::new(
                ErrorCode::BadFrame,
                format!(
                    "max_bytes {value} is outside the retention rules ({}..{})",
                    4 * crate::stream::fold::FOLD_WIDTH,
                    streams.limits().retain
                ),
            )
            .with_data(serde_json::json!({
                "reason": "invalid_params",
                "field": "max_bytes",
                "max_bytes": streams.limits().retain,
                "min_bytes": 4 * crate::stream::fold::FOLD_WIDTH,
            })));
        }
    };
    let stream = Stream::foreground(Arc::clone(streams), agent, budget);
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
    let id = stream.id();
    // `stored` describes the node-owned result, so it is only true when one exists:
    // a fitting answer carries its blocks in `value` and stores none of them.
    facts.parts = facts_of(blocks, id.is_some());
    let value = match &id {
        None => value,
        Some(_) => {
            let summary = McpSummary {
                result: stream.tail().body,
                bytes: blocks.iter().map(|block| block.bytes).sum(),
                complete: facts.incomplete_reason.is_none()
                    && !facts.head_dropped
                    && !facts.partial_first_line,
                parts: facts.parts.clone(),
            };
            encode_value(summary)?
        }
    };
    Ok(McpResult { value, id, facts })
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
        FactPartKind, METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESOURCE,
        METHOD_MCP_RESOURCES, METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP,
        McpResourceResult, McpResourcesResult, McpResult, McpSummary, Request, WorkspaceStatus,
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
                watch: crate::observe::Watch::new(),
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

    /// Start one fixture through the streaming entry, so every later call in this
    /// test drives the real dispatch path.
    async fn started(
        registry: &Arc<Registry>,
        runtime: &Arc<McpRuntime>,
        workspace: &str,
    ) -> McpLifecycleResult {
        let (stream, _stop) = task(request(
            "s1",
            METHOD_MCP_START,
            json!({ "workspace": workspace }),
            5_000,
        ));
        let Terminal::Ok(value) = start(stream, Arc::clone(registry), Arc::clone(runtime)).await
        else {
            panic!("start must succeed");
        };
        serde_json::from_value(value).expect("lifecycle shape")
    }

    #[tokio::test]
    async fn resources_answer_a_page_templates_and_both_content_kinds() {
        const TEXT: &str = "file:///srv/README.md";
        const BLOB: &str = "file:///srv/logo.png";
        let harness = Harness::new();
        harness.server(
            "alpha",
            Fixture::default()
                .listing(&[
                    json!({ "uri": TEXT, "name": "readme", "mimeType": "text/markdown" }),
                    json!({ "uri": BLOB, "name": "logo", "mimeType": "image/png" }),
                ])
                // One resource per page, so the cursor is exercised.
                .paged_resources(1)
                .templates(&[json!({ "uriTemplate": "file:///srv/{path}", "name": "doc" })])
                .reading(
                    TEXT,
                    json!({ "uri": TEXT, "mimeType": "text/markdown", "text": "# Docs" }),
                )
                .reading(
                    BLOB,
                    json!({ "uri": BLOB, "mimeType": "image/png", "blob": "AAAABBBB" }),
                ),
        );
        // A second server declares the capability and has no resources at all: that
        // is an empty page, which is not the same answer as "cannot list".
        harness.server("beta", Fixture::default().listing_nothing());
        let (registry, workspace) = project("mcp-resources", &["alpha", "beta"]);
        let runtime = Arc::clone(&harness.runtime);
        started(&registry, &runtime, &workspace.name).await;

        let (stream, _stop) = task(request(
            "r1",
            METHOD_MCP_RESOURCES,
            json!({ "workspace": workspace.name }),
            5_000,
        ));
        let Terminal::Ok(value) =
            resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("a resource page must succeed");
        };
        let page: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
        assert_eq!(page.servers.len(), 2);
        let alpha = &page.servers[0];
        assert_eq!(alpha.server, "alpha");
        assert!(alpha.error.is_none());
        assert_eq!(alpha.resources.len(), 1, "one page is one page");
        assert_eq!(alpha.resources[0]["uri"], TEXT);
        assert_eq!(alpha.resources[0]["name"], "readme");
        // Templates describe the URI space and are listed once, on the first page.
        assert_eq!(alpha.templates.len(), 1);
        assert_eq!(alpha.templates[0]["name"], "doc");
        assert_eq!(alpha.next_cursor.as_deref(), Some("1"));

        let (stream, _stop) = task(request(
            "r2",
            METHOD_MCP_RESOURCES,
            json!({ "workspace": workspace.name, "cursor": "1" }),
            5_000,
        ));
        let Terminal::Ok(value) =
            resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("the next page must succeed");
        };
        let second: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
        assert_eq!(second.servers[0].resources[0]["uri"], BLOB);
        assert!(
            second.servers[0].templates.is_empty(),
            "templates are not re-listed for a later page"
        );
        assert_eq!(second.servers[0].next_cursor, None);
        let beta = &page.servers[1];
        assert_eq!(beta.server, "beta");
        assert!(
            beta.error.is_none(),
            "declared and empty is not unsupported"
        );
        assert!(beta.resources.is_empty());
        assert_eq!(beta.next_cursor, None);

        // Text is passed through as the server sent it.
        let (stream, _stop) = task(request(
            "d1",
            METHOD_MCP_RESOURCE,
            json!({ "workspace": workspace.name, "server": "alpha", "uri": TEXT }),
            5_000,
        ));
        let Terminal::Ok(value) = resource(
            stream,
            Arc::clone(&registry),
            Arc::clone(&runtime),
            Arc::clone(&harness.streams),
        )
        .await
        else {
            panic!("a text resource must succeed");
        };
        let answer: McpResult = serde_json::from_value(value).expect("answer shape");
        assert!(answer.id.is_none(), "a small resource is answered whole");
        let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
        assert_eq!(read.server, "alpha");
        assert_eq!(read.contents.len(), 1);
        assert_eq!(read.contents[0].uri, TEXT);
        assert_eq!(read.contents[0].mime_type.as_deref(), Some("text/markdown"));
        assert_eq!(read.contents[0].text.as_deref(), Some("# Docs"));

        // A binary part is one placeholder line: never the base64 bytes.
        let (stream, _stop) = task(request(
            "d2",
            METHOD_MCP_RESOURCE,
            json!({ "workspace": workspace.name, "server": "alpha", "uri": BLOB }),
            5_000,
        ));
        let Terminal::Ok(value) = resource(
            stream,
            Arc::clone(&registry),
            Arc::clone(&runtime),
            Arc::clone(&harness.streams),
        )
        .await
        else {
            panic!("a binary resource must succeed");
        };
        let answer: McpResult = serde_json::from_value(value).expect("answer shape");
        assert!(answer.id.is_none(), "a small resource is answered whole");
        let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
        assert_eq!(read.contents[0].mime_type.as_deref(), Some("image/png"));
        assert_eq!(
            read.contents[0].text.as_deref(),
            Some("[Binary content: image/png, 8 base64 chars]")
        );
    }

    #[tokio::test]
    async fn a_server_without_the_resources_capability_answers_mcp_unsupported() {
        let harness = Harness::new();
        // No `resources` capability was declared: not "no resources", but "cannot".
        harness.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-resources-unsupported", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);
        started(&registry, &runtime, &workspace.name).await;

        let (stream, _stop) = task(request(
            "r1",
            METHOD_MCP_RESOURCES,
            json!({ "workspace": workspace.name }),
            5_000,
        ));
        let Terminal::Ok(value) =
            resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
        else {
            panic!("the call succeeds; the server entry carries the failure");
        };
        let page: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
        let error = page.servers[0].error.as_ref().expect("an error");
        assert_eq!(error.code, ErrorCode::McpUnsupported);
        assert_eq!(error.reason(), Some(REASON_MCP_UNSUPPORTED));
        assert!(page.servers[0].resources.is_empty());
        assert!(page.servers[0].templates.is_empty());

        let (stream, _stop) = task(request(
            "d1",
            METHOD_MCP_RESOURCE,
            json!({ "workspace": workspace.name, "server": "alpha", "uri": "file:///a" }),
            5_000,
        ));
        let Terminal::Err(error) = resource(
            stream,
            Arc::clone(&registry),
            Arc::clone(&runtime),
            Arc::clone(&harness.streams),
        )
        .await
        else {
            panic!("one resource read has nowhere to report a per-server failure");
        };
        assert_eq!(error.code, ErrorCode::McpUnsupported);
        assert_eq!(error.reason(), Some(REASON_MCP_UNSUPPORTED));
    }

    #[tokio::test]
    async fn both_catalog_changes_inside_one_window_are_one_notice() {
        let fixtures = Arc::new(test_server::Fixtures::new());
        let hub = crate::notices::Notices::with_window(Duration::from_millis(200));
        let runtime = Arc::new(fixtures.runtime_with(Arc::clone(&hub)));
        let handle = fixtures.server("alpha", Fixture::default());
        let (registry, workspace) = project("mcp-catalog-notice", &["alpha"]);
        started(&registry, &runtime, &workspace.name).await;

        // The upstream says both of its catalogs changed. The node coalesces the
        // two events into one notice that names both, so a caller knows what to
        // re-fetch without a notice per event.
        handle.list_changed();
        handle.resources_changed();
        // This test runs on a current-thread runtime: the fixture and the client
        // watcher are tasks on it, so the wait has to yield rather than block.
        tokio::time::sleep(Duration::from_millis(400)).await;
        let ready = hub.ready(std::time::Instant::now());
        assert_eq!(ready.len(), 1, "{ready:?}");
        assert_eq!(ready[0].kind, sigil_protocol::NOTIFY_MCP_CATALOG_CHANGED);
        assert_eq!(ready[0].data["workspace"], workspace.name);
        assert_eq!(ready[0].data["server"], "alpha");
        assert_eq!(ready[0].data["tools"], true);
        assert_eq!(ready[0].data["resources"], true);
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
        let Terminal::Ok(value) = call(
            stream,
            Arc::clone(&registry),
            Arc::clone(&runtime),
            Arc::clone(&harness.streams),
        )
        .await
        else {
            panic!("call must succeed");
        };
        let answer: McpResult = serde_json::from_value(value).expect("answer shape");
        assert!(answer.id.is_none(), "a small call is answered whole");
        assert_eq!(
            answer.value,
            json!({ "content": [{ "type": "text", "text": "ok" }] }),
            "a small call keeps the upstream result unchanged"
        );
        assert_eq!(answer.facts.parts.len(), 1);
        assert_eq!(answer.facts.parts[0].kind, FactPartKind::Text);
        assert_eq!(answer.facts.parts[0].bytes, 2);
        assert!(
            !answer.facts.parts[0].stored,
            "a fitting answer stores nothing; its value is the whole answer"
        );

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
        let terminal = call(stream, registry, runtime, Arc::clone(&harness.streams)).await;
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
        let answering = tokio::spawn(call(
            stream,
            registry,
            runtime,
            Arc::clone(&harness.streams),
        ));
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

    #[test]
    fn a_budget_outside_the_retention_rules_is_refused() {
        let harness = Harness::new();
        let error = bounded(
            &harness.streams,
            None,
            Some(1 << 30),
            json!({}),
            &[Block {
                kind: FactPartKind::Text,
                mime: None,
                bytes: 0,
                text: Some(String::new()),
            }],
        )
        .expect_err("a gigabyte budget cannot be stored");
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(
            error.data.as_ref().and_then(|data| data.get("reason")),
            Some(&json!("invalid_params"))
        );
    }

    #[tokio::test]
    async fn a_large_call_is_stored_and_readable_through_result() {
        const LINES: usize = 4_000;
        let harness = Harness::new();
        let text = format!(
            "{}\n",
            (0..LINES)
                .map(|line| format!("payload line {line:04} ok"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        harness.server(
            "alpha",
            Fixture::default().answers(json!({
                "content": [{ "type": "text", "text": text }],
            })),
        );
        let (registry, workspace) = project("mcp-large-call", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);
        runtime
            .start(&workspace, &[&workspace.servers[0]])
            .await
            .expect("start");

        let mut params = call_params(&workspace.name, json!({}));
        params["max_bytes"] = json!(4_096);
        let (stream, _stop) = task(request("c1", METHOD_MCP_CALL, params, 5_000));
        let Terminal::Ok(value) = call(
            stream,
            Arc::clone(&registry),
            Arc::clone(&runtime),
            Arc::clone(&harness.streams),
        )
        .await
        else {
            panic!("call must succeed");
        };

        let answer: McpResult = serde_json::from_value(value).expect("answer shape");
        let id = answer
            .id
            .clone()
            .expect("an answer over the budget is stored");
        let summary: McpSummary = serde_json::from_value(answer.value).expect("summary shape");
        assert_eq!(answer.facts.parts.len(), 1);
        assert_eq!(summary.parts, answer.facts.parts);
        assert_eq!(summary.parts[0].kind, FactPartKind::Text);
        assert_eq!(summary.parts[0].bytes, text.len() as u64);
        assert!(summary.parts[0].stored);
        assert!(summary.complete);
        assert_eq!(summary.bytes, text.len() as u64);
        assert!(
            summary.result.len() <= 4_096,
            "the inline body is the tail, not the whole answer: {} bytes",
            summary.result.len()
        );
        assert!(
            summary.result.contains("payload line 3999 ok"),
            "the tail ends at the newest text"
        );
        assert!(answer.facts.bytes_seen > 4_096);

        // The id is the caller's way to the whole answer: one page of the stored
        // result, read through the same selector a file read uses.
        let path = harness.streams.resolve(None, &id).expect("the id resolves");
        let page = crate::stream::read::page(&harness.streams, &path, &["-50".to_string()], 65_536)
            .expect("the stored result pages");
        assert!(page.closed);
        assert_eq!(page.total_lines, LINES as u64);
        assert!(page.text.contains("payload line 3999 ok"));
        assert!(
            !page.text.contains("payload line 0000 ok"),
            "a tail page starts at the end, not the beginning"
        );
    }

    #[tokio::test]
    async fn a_binary_block_is_listed_in_parts_and_never_stored() {
        const IMAGE: &str = "iVBORw0KGgoAAAANSUhEUg==";
        let harness = Harness::new();
        let text = format!("{}\n", "text line\n".repeat(2_000));
        harness.server(
            "alpha",
            Fixture::default().answers(json!({
                "content": [
                    { "type": "text", "text": text },
                    { "type": "image", "data": IMAGE, "mimeType": "image/png" },
                ],
            })),
        );
        let (registry, workspace) = project("mcp-image-call", &["alpha"]);
        let runtime = Arc::clone(&harness.runtime);
        runtime
            .start(&workspace, &[&workspace.servers[0]])
            .await
            .expect("start");

        let mut params = call_params(&workspace.name, json!({}));
        params["max_bytes"] = json!(4_096);
        let (stream, _stop) = task(request("c1", METHOD_MCP_CALL, params, 5_000));
        let Terminal::Ok(value) = call(
            stream,
            Arc::clone(&registry),
            Arc::clone(&runtime),
            Arc::clone(&harness.streams),
        )
        .await
        else {
            panic!("call must succeed");
        };

        let answer: McpResult = serde_json::from_value(value).expect("answer shape");
        let id = answer.id.clone().expect("the text crossed the budget");
        let summary: McpSummary = serde_json::from_value(answer.value).expect("summary shape");
        assert_eq!(summary.parts.len(), 2);
        assert_eq!(summary.parts[0].kind, FactPartKind::Text);
        assert!(summary.parts[0].stored);
        assert_eq!(summary.parts[1].index, 1);
        assert_eq!(summary.parts[1].kind, FactPartKind::Image);
        assert_eq!(summary.parts[1].mime.as_deref(), Some("image/png"));
        assert_eq!(summary.parts[1].bytes, 16, "base64 counts decoded bytes");
        assert!(!summary.parts[1].stored);
        assert!(summary.complete, "the text half is stored in full");
        assert_eq!(summary.bytes, text.len() as u64 + 16);

        let path = harness.streams.resolve(None, &id).expect("the id resolves");
        let stored = std::fs::read_to_string(&path).expect("the stored result");
        assert!(stored.contains("text line"), "the text is stored");
        assert!(
            !stored.contains(IMAGE),
            "a binary block never enters the result file"
        );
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
        let terminal = call(stream, registry, runtime, Arc::clone(&harness.streams)).await;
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
        let terminal = call(stream, registry, runtime, Arc::clone(&harness.streams)).await;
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
