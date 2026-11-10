use super::*;

use sigil_protocol::{WorkspaceNameParams, WorkspaceOpenParams};

use crate::workspace::mcp::config::REASON_MCP_ENV_MISSING;
use crate::workspace::mcp::test_server::{
    Fixture, Fixtures, Harness, eventually, project, project_with,
};

use serde_json::json;

fn state(server: &str, status: WorkspaceStatus) -> McpServerState {
    McpServerState {
        server: server.to_string(),
        status,
        error: None,
    }
}

fn arguments(pairs: &[(&str, Value)]) -> Map<String, Value> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_string(), value.clone()))
        .collect()
}

/// A tool with a field this crate has never heard of, as a server may publish.
fn tool_with_extras() -> Fixture {
    Fixture {
        tools: vec![json!({
            "name": "echo",
            "description": "echoes its input",
            "inputSchema": {
                "type": "object",
                "properties": { "text": { "type": "string" } },
            },
            "x-native": { "keep": true },
        })],
        ..Fixture::default()
    }
}

/// Ask until the answer is the error a caller would get, so a test never
/// depends on the exact moment a notification reaches the handler.
async fn describe_error(
    runtime: &McpRuntime,
    workspace: &McpWorkspace,
    server: &McpServer,
    tool: &str,
) -> ProtocolError {
    for _ in 0..400 {
        match runtime.describe(workspace, server, tool).await {
            Err(error) => return error,
            Ok(_) => tokio::time::sleep(Duration::from_millis(5)).await,
        }
    }
    panic!("describe kept answering after the catalog was invalidated");
}

#[tokio::test]
async fn opening_a_workspace_starts_nothing_and_reads_never_start_one() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-nostart", &["alpha"]);
    let server = &workspace.servers[0];

    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped
    );

    let error = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect_err("no server is running");
    assert_eq!(error.code.as_str(), "mcp_unavailable");
    assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));

    let error = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect_err("no server is running");
    assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));

    let error = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect_err("no server is running");
    assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));

    assert_eq!(
        handle.initializes(),
        0,
        "opening, listing, describing and calling must not start a process"
    );
    assert_eq!(handle.open(), 0);
}

#[tokio::test]
async fn an_idle_server_is_reclaimed_and_says_so_afterwards() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-idle-reclaim", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    // Freeze the clock after the handshake: from here the only time that
    // passes is the time this test advances.
    tokio::time::pause();
    assert!(
        harness
            .runtime
            .reclaim(Duration::from_secs(60))
            .await
            .is_empty(),
        "a server that was just started has not been idle"
    );

    tokio::time::advance(Duration::from_secs(61)).await;
    let stopped = harness.runtime.reclaim(Duration::from_secs(60)).await;
    assert_eq!(
        stopped,
        vec![IdleStop {
            workspace: "proj".to_string(),
            server: "alpha".to_string(),
            idle_ms: 61_000,
        }]
    );
    eventually("the idle stop ends the fixture connection", || {
        handle.open() == 0
    })
    .await;

    // The server the caller addresses still exists; it is only gone because
    // the node reclaimed it, and the answer says exactly that.
    let error = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect_err("the server was reclaimed");
    assert_eq!(error.code.as_str(), "mcp_unavailable");
    assert_eq!(error.reason(), Some(REASON_MCP_IDLE_STOPPED));

    let error = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect_err("the server was reclaimed");
    assert_eq!(error.code.as_str(), "mcp_unavailable");
    assert_eq!(error.reason(), Some(REASON_MCP_IDLE_STOPPED));
    assert_eq!(handle.calls(), 0, "a reclaimed server cannot answer a call");

    // Starting it again is the whole recovery: the mark is cleared and the
    // server answers as before.
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start again");
    assert_eq!(handle.initializes(), 2, "a new process was started");
    harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("the restarted server lists again");
}

/// A call in flight is the one thing reclamation must never take: its caller
/// is still waiting for an answer.
#[tokio::test]
async fn a_server_with_a_call_in_flight_is_skipped_and_reclaimed_later() {
    let harness = Harness::new();
    let handle = harness.server(
        "alpha",
        Fixture::default().slow_calls(Duration::from_millis(300)),
    );
    let (_registry, workspace) = project("mcp-idle-busy", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let runtime = Arc::clone(&harness.runtime);
    let calling_workspace = workspace.clone();
    let calling_server = server.clone();
    let call = tokio::spawn(async move {
        runtime
            .call(&calling_workspace, &calling_server, "echo", Map::new())
            .await
    });

    // The fixture holds the call for 300 ms; this lands inside that window.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        harness
            .runtime
            .reclaim(Duration::from_nanos(1))
            .await
            .is_empty(),
        "a call in flight keeps its server alive"
    );

    call.await.expect("call task").expect("the call completes");
    assert_eq!(handle.calls(), 1, "the caller got its answer");
    assert_eq!(handle.open(), 1, "the server was not ended mid-call");

    // The call is over, and the same trivial threshold now has something to
    // reclaim: the idle window restarted when the call ended.
    tokio::time::sleep(Duration::from_millis(10)).await;
    let stopped = harness.runtime.reclaim(Duration::from_nanos(1)).await;
    assert_eq!(stopped.len(), 1);
    assert_eq!(stopped[0].server, "alpha");
}

/// Every operation that reaches a server restarts its idle window, so a busy
/// server is never reclaimed and a used one is not reclaimed too early.
#[tokio::test]
async fn using_a_server_restarts_its_idle_window() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-idle-touch", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(50)).await;
    // A list is a use: the window starts again here, not at the start.
    harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");
    tokio::time::advance(Duration::from_secs(50)).await;
    assert!(
        harness
            .runtime
            .reclaim(Duration::from_secs(60))
            .await
            .is_empty(),
        "50 s of a 60 s window, counted from the list"
    );

    // describe and call are uses as well.
    harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("describe");
    harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect("call");
    tokio::time::advance(Duration::from_secs(59)).await;
    assert!(
        harness
            .runtime
            .reclaim(Duration::from_secs(60))
            .await
            .is_empty(),
        "59 s of a 60 s window, counted from the call"
    );

    tokio::time::advance(Duration::from_secs(2)).await;
    let stopped = harness.runtime.reclaim(Duration::from_secs(60)).await;
    assert_eq!(stopped.len(), 1);
    assert_eq!(stopped[0].idle_ms, 61_000);
}

#[tokio::test]
async fn start_initializes_lists_describes_and_calls_the_native_objects() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-start", &["alpha"]);
    let server = &workspace.servers[0];

    let states = harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");
    assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Running
    );
    assert_eq!(handle.initializes(), 1);

    let catalog = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");
    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog[0].server, "alpha");
    let tool = catalog[0].tools[0].clone();
    assert_eq!(tool["name"], "echo");
    assert_eq!(
        tool["inputSchema"]["properties"]["text"]["type"], "string",
        "the tool's own JSON is passed through, not a second schema"
    );
    assert_eq!(tool["annotations"]["readOnlyHint"], true);

    let described = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("describe");
    assert_eq!(
        described, tool,
        "describe answers the enumerated object itself"
    );

    let result = harness
        .runtime
        .call(
            &workspace,
            server,
            "echo",
            arguments(&[("text", json!("hello"))]),
        )
        .await
        .expect("call");
    assert_eq!(result.result["content"][0]["text"], "ok");
    assert_eq!(handle.calls(), 1);
}

#[tokio::test]
async fn a_tool_field_this_crate_never_heard_of_survives_list_and_describe() {
    let harness = Harness::new();
    harness.server("alpha", tool_with_extras());
    let (_registry, workspace) = project("mcp-tool-extras", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let catalog = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");
    assert_eq!(
        catalog[0].tools[0]["x-native"],
        json!({ "keep": true }),
        "a field the SDK's Tool model drops must still reach the caller"
    );

    let described = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("describe");
    assert_eq!(
        described,
        json!({
            "name": "echo",
            "description": "echoes its input",
            "inputSchema": {
                "type": "object",
                "properties": { "text": { "type": "string" } },
            },
            "x-native": { "keep": true },
        }),
        "describe answers exactly what the server listed, not a normalized copy"
    );
}

#[tokio::test]
async fn a_structured_result_is_passed_through_unchanged() {
    let harness = Harness::new();
    harness.server(
        "alpha",
        Fixture::default().answers(json!({
            "content": [{ "type": "text", "text": "done" }],
            "structuredContent": { "answer": 42 },
        })),
    );
    let (_registry, workspace) = project("mcp-structured", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let result = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect("call");
    assert_eq!(result.result["structuredContent"]["answer"], 42);
    assert_eq!(result.result["content"][0]["text"], "done");
}

#[tokio::test]
async fn a_result_the_server_wrote_without_content_does_not_gain_one() {
    let harness = Harness::new();
    harness.server(
        "alpha",
        Fixture::default().answers(json!({ "structuredContent": { "answer": 42 } })),
    );
    let (_registry, workspace) = project("mcp-no-content", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let result = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect("call");
    assert_eq!(
        result.result,
        json!({ "structuredContent": { "answer": 42 } }),
        "a missing content member must stay missing, not become []"
    );
}

#[tokio::test]
async fn a_result_field_this_crate_never_heard_of_survives_the_call() {
    let harness = Harness::new();
    harness.server(
        "alpha",
        Fixture::default().answers(json!({
            "content": [],
            "x-native": { "trace": "abc" },
        })),
    );
    let (_registry, workspace) = project("mcp-result-extras", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let result = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect("call");
    assert_eq!(
        result.result["x-native"],
        json!({ "trace": "abc" }),
        "the server's own top-level result members must reach the caller"
    );
}

#[tokio::test]
async fn a_tool_level_error_is_a_successful_call() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::default().answers_with_error());
    let (_registry, workspace) = project("mcp-iserror", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let result = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect("a tool-level error is the upstream's answer, not a transport failure");
    assert_eq!(result.result["isError"], true);
    assert_eq!(result.result["content"][0]["text"], "the tool refused");
}

#[tokio::test]
async fn an_empty_catalog_is_a_valid_answer_and_is_not_the_same_as_none() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::tools(&[]));
    let (_registry, workspace) = project("mcp-empty", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let catalog = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");
    assert_eq!(catalog.len(), 1, "a running server always answers");
    assert!(
        catalog[0].tools.is_empty(),
        "zero tools is a catalog, not a missing one"
    );

    let error = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect_err("an empty catalog holds no tool");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(REASON_MCP_UNKNOWN_TOOL));
}

#[tokio::test]
async fn describe_before_enumeration_is_unavailable() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-describe", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let error = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect_err("nothing was enumerated yet");
    assert_eq!(error.code.as_str(), "mcp_unavailable");
    assert_eq!(error.reason(), Some(REASON_MCP_NOT_LISTED));
    assert_eq!(
        handle.calls(),
        0,
        "a describe is not a hidden list and calls nothing"
    );
}

#[tokio::test]
async fn list_changed_invalidates_the_catalog_until_the_next_list() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-list-changed", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");
    harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");
    harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("the catalog is current");

    handle.list_changed();
    let error = describe_error(&harness.runtime, &workspace, server, "echo").await;
    assert_eq!(error.code.as_str(), "mcp_unavailable");
    assert_eq!(
        error.reason(),
        Some(REASON_MCP_NOT_LISTED),
        "an invalidated catalog answers unavailable until it is enumerated again"
    );

    harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list again");
    harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("the catalog is current again");
}

#[tokio::test]
async fn an_unknown_tool_is_path_invalid_once_the_catalog_is_current() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-unknown-tool", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");
    harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");

    let error = harness
        .runtime
        .describe(&workspace, server, "missing")
        .await
        .expect_err("no such tool");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(REASON_MCP_UNKNOWN_TOOL));
    let data = error.data.expect("structured data");
    assert_eq!(data["tool"], "missing");
    assert_eq!(data["known"], json!(["echo"]));
}

#[tokio::test]
async fn every_page_of_a_paginated_catalog_is_enumerated() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::tools(&["one", "two", "three"]).paged(1));
    let (_registry, workspace) = project("mcp-pages", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let catalog = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("list");
    let names: Vec<&str> = catalog[0]
        .tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(
        names,
        ["one", "two", "three"],
        "one page per tool still yields every tool"
    );
}

#[tokio::test]
async fn a_duplicate_start_is_answered_from_the_running_process() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-idempotent-start", &["alpha"]);
    let server = &workspace.servers[0];

    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("first start");
    let again = harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("second start");
    assert_eq!(again, vec![state("alpha", WorkspaceStatus::Running)]);
    assert_eq!(
        handle.initializes(),
        1,
        "a healthy duplicate start must not start a second process"
    );
    assert_eq!(handle.open(), 1);
}

#[tokio::test]
async fn a_stopped_stop_is_quiet_and_a_stop_ends_the_process() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-stop", &["alpha"]);
    let server = &workspace.servers[0];

    let quiet = harness
        .runtime
        .stop(&workspace, &[server])
        .await
        .expect("stopping a stopped server is a successful no-op");
    assert_eq!(quiet, vec![state("alpha", WorkspaceStatus::Stopped)]);

    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);
    let stopped = harness
        .runtime
        .stop(&workspace, &[server])
        .await
        .expect("stop");
    assert_eq!(stopped, vec![state("alpha", WorkspaceStatus::Stopped)]);
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped
    );
    eventually("the stopped server to close its connection", || {
        handle.open() == 0
    })
    .await;

    let again = harness
        .runtime
        .stop(&workspace, &[server])
        .await
        .expect("stop again");
    assert_eq!(again, vec![state("alpha", WorkspaceStatus::Stopped)]);
}

#[tokio::test]
async fn restart_always_replaces_the_process() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project("mcp-restart", &["alpha"]);
    let server = &workspace.servers[0];

    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");
    let restarted = harness
        .runtime
        .restart(&workspace, &[server])
        .await
        .expect("restart");
    assert_eq!(restarted, vec![state("alpha", WorkspaceStatus::Running)]);
    assert_eq!(
        handle.initializes(),
        2,
        "a restart replaces the process, so initialize runs again"
    );
}

#[tokio::test]
async fn only_the_selected_servers_act() {
    let harness = Harness::new();
    let alpha = harness.server("alpha", Fixture::default());
    let beta = harness.server("beta", Fixture::default());
    let (_registry, workspace) = project("mcp-only-selected", &["alpha", "beta"]);

    let states = harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start alpha");
    assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);
    assert_eq!(alpha.initializes(), 1);
    assert_eq!(beta.initializes(), 0);
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "beta"),
        WorkspaceStatus::Stopped
    );

    let none = harness
        .runtime
        .start(&workspace, &[])
        .await
        .expect("selecting no server is a successful no-op");
    assert!(none.is_empty());
    assert_eq!(beta.initializes(), 0);
}

#[tokio::test]
async fn a_failed_start_is_degraded_and_leaves_its_sibling_running() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::default());
    harness.server("broken", Fixture::default().refusing());
    let (_registry, workspace) = project("mcp-degraded", &["alpha", "broken"]);

    let states = harness
        .runtime
        .start(&workspace, &[&workspace.servers[0], &workspace.servers[1]])
        .await
        .expect("start both");

    assert_eq!(states[0], state("alpha", WorkspaceStatus::Running));
    assert_eq!(states[1].server, "broken");
    assert_eq!(states[1].status, WorkspaceStatus::Degraded);
    assert_eq!(
        states[1].error.as_ref().and_then(ProtocolError::reason),
        Some(crate::workspace::mcp::REASON_MCP_START_FAILED)
    );
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "broken"),
        WorkspaceStatus::Degraded,
        "a failed start is visible in the workspace status"
    );
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Running,
        "one failing server must not disturb another"
    );
}

#[tokio::test]
async fn a_missing_environment_variable_fails_only_the_server_that_needs_it() {
    let harness = Harness::new();
    harness.server("alpha", Fixture::default());
    harness.server("beta", Fixture::default());
    let (_registry, workspace) = project_with(
        "mcp-env",
        json!({
            "alpha": { "command": "alpha" },
            "beta": { "command": "beta", "env": { "TOKEN": "${NOT_SET_ANYWHERE}" } },
        }),
    );

    let states = harness
        .runtime
        .start(&workspace, &[&workspace.servers[0], &workspace.servers[1]])
        .await
        .expect("start both");

    assert_eq!(states[0], state("alpha", WorkspaceStatus::Running));
    assert_eq!(states[1].status, WorkspaceStatus::Degraded);
    let error = states[1].error.as_ref().expect("the missing variable");
    assert_eq!(error.reason(), Some(REASON_MCP_ENV_MISSING));
    assert_eq!(
        error.data.as_ref().expect("data")["variable"],
        "NOT_SET_ANYWHERE"
    );
    assert_eq!(
        harness.handle("beta").open(),
        0,
        "a server whose environment cannot be resolved is never started"
    );
}

#[tokio::test]
async fn an_expanded_variable_reaches_the_started_server() {
    let harness = Harness::new();
    harness.env("TOKEN", "resolved-value");
    harness.server("alpha", Fixture::default());
    let (_registry, workspace) = project_with(
        "mcp-env-ok",
        json!({
            "alpha": { "command": "alpha", "env": { "TOKEN": "${TOKEN}" } },
        }),
    );

    let states = harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);
}

#[tokio::test]
async fn a_close_ends_the_registration_it_was_about() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (registry, workspace) = project("mcp-close", &["alpha"]);
    harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);

    let closed = registry
        .close(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("close");
    assert_eq!(closed.id, workspace.registration);
    harness.runtime.closed(&workspace.name, closed.id);

    eventually("the closed registration to end its server", || {
        handle.open() == 0
    })
    .await;
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped
    );
}

#[tokio::test]
async fn a_stale_close_leaves_a_newer_registration_running() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (registry, workspace) = project("mcp-stale-close", &["alpha"]);
    harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start the first generation");
    let closed = registry
        .close(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("close");

    let reopened = registry
        .open(&WorkspaceOpenParams {
            path: workspace.root.to_string_lossy().into_owned(),
            name: Some(workspace.name.clone()),
            direnv: None,
            timeout_ms: None,
        })
        .expect("reopen the same root under the same name");
    let current = registry.mcp(&reopened.name).expect("mcp selection");
    assert_ne!(current.registration, workspace.registration);
    harness
        .runtime
        .start(&current, &[&current.servers[0]])
        .await
        .expect("start the new generation");
    assert_eq!(handle.initializes(), 2);
    eventually("the replaced generation to end", || handle.open() == 1).await;

    // The close of the first generation reaches the runtime only now, after the
    // same name was reopened and restarted.
    harness.runtime.closed(&workspace.name, closed.id);
    assert_eq!(
        harness
            .runtime
            .status(&current.name, current.registration, "alpha"),
        WorkspaceStatus::Running,
        "a stale close must not end the newer registration's server"
    );
    assert_eq!(handle.open(), 1, "the newer server is still connected");
}

#[tokio::test]
async fn a_reload_ends_the_servers_of_the_generation_it_replaced() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (registry, workspace) = project("mcp-reload-generation", &["alpha"]);
    harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);

    let reloaded = registry
        .reload(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("reload");
    assert_ne!(reloaded.id, workspace.registration);

    harness.runtime.reloaded(&workspace.name, reloaded.id);
    eventually("the replaced generation to end", || handle.open() == 0).await;
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, reloaded.id, "alpha"),
        WorkspaceStatus::Stopped
    );
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped,
        "the old generation no longer describes the workspace"
    );

    let current = registry.mcp(&workspace.name).expect("mcp selection");
    harness
        .runtime
        .start(&current, &[&current.servers[0]])
        .await
        .expect("start after the reload");
    assert_eq!(handle.initializes(), 2);
}

#[tokio::test]
async fn a_start_in_flight_when_the_workspace_closes_is_abandoned() {
    let harness = Harness::new();
    let handle = harness.server(
        "alpha",
        Fixture::default().slow_initialize(Duration::from_millis(300)),
    );
    let (registry, workspace) = project("mcp-close-race", &["alpha"]);
    let runtime = Arc::clone(&harness.runtime);
    let server = workspace.servers[0].clone();

    let starting = {
        let runtime = Arc::clone(&runtime);
        let workspace = workspace.clone();
        let server = server.clone();
        tokio::spawn(async move { runtime.start(&workspace, &[&server]).await })
    };
    eventually("the handshake to begin", || handle.initializes() == 1).await;

    let closed = registry
        .close(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("close");
    runtime.closed(&workspace.name, closed.id);

    let error = starting
        .await
        .expect("the start task")
        .expect_err("a start that outlived its workspace must not answer running");
    assert_eq!(error.code.as_str(), "ws_unknown");
    assert_eq!(error.reason(), Some(REASON_STALE_REGISTRATION));
    assert_eq!(
        runtime.status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped,
        "an abandoned start installs nothing"
    );
    eventually("the abandoned handshake to end", || handle.open() == 0).await;

    // The same snapshot cannot bring the generation back afterwards either.
    let error = runtime
        .start(&workspace, &[&server])
        .await
        .expect_err("an ended generation stays ended");
    assert_eq!(error.reason(), Some(REASON_STALE_REGISTRATION));
    assert_eq!(
        handle.initializes(),
        1,
        "no second process may start for an ended generation"
    );
}

#[tokio::test]
async fn dropping_the_runtime_closes_every_running_server() {
    let fixtures = Arc::new(Fixtures::new());
    let handle = fixtures.server("alpha", Fixture::default());
    let runtime = fixtures.runtime();
    let (_registry, workspace) = project("mcp-drop", &["alpha"]);
    runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);

    drop(runtime);
    eventually("the dropped runtime to end its child", || {
        handle.open() == 0
    })
    .await;
}

#[tokio::test]
async fn identical_concurrent_calls_are_answered_by_request_id() {
    let harness = Harness::new();
    let handle = harness.server(
        "alpha",
        Fixture::default()
            .calls_in_order(&[Duration::from_millis(200), Duration::ZERO])
            .echoing_ids(),
    );
    let (_registry, workspace) = project("mcp-concurrent-calls", &["alpha"]);
    let server = workspace.servers[0].clone();
    harness
        .runtime
        .start(&workspace, &[&server])
        .await
        .expect("start");

    let args = arguments(&[("text", json!("same"))]);
    let slow = {
        let runtime = Arc::clone(&harness.runtime);
        let workspace = workspace.clone();
        let server = server.clone();
        let args = args.clone();
        tokio::spawn(async move { runtime.call(&workspace, &server, "echo", args).await })
    };
    eventually("the first call to reach the server", || handle.calls() == 1).await;

    // The second call is identical in every argument, and the server answers it
    // first. Nothing but the request id can tell the two answers apart.
    let fast = harness
        .runtime
        .call(&workspace, &server, "echo", args)
        .await
        .expect("the second call is answered");
    assert!(
        !slow.is_finished(),
        "the second call must be answered while the first is still pending"
    );
    let slow = slow
        .await
        .expect("the call task")
        .expect("the first call is answered");

    assert_eq!(fast.result["content"][0]["text"], "ok");
    assert_eq!(slow.result["content"][0]["text"], "ok");
    assert_eq!(
        handle.calls(),
        2,
        "two calls are two frames, not one shared answer"
    );
    assert!(
        fast.result["echoedId"].is_number() || fast.result["echoedId"].is_string(),
        "the fixture echoes each call's own request id: {:?}",
        fast.result
    );
    assert_ne!(
        fast.result["echoedId"], slow.result["echoedId"],
        "each call is answered with the result its own request id identifies"
    );
}

#[tokio::test]
async fn a_repeated_list_is_answered_from_the_server_not_a_cached_page() {
    let harness = Harness::new();
    harness.server("alpha", tool_with_extras().cacheable_list(60_000));
    let (_registry, workspace) = project("mcp-cached-pages", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let first = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("the first walk");
    // A cacheable page would let the SDK answer this walk without a frame on
    // the wire, and an answer with no frame behind it cannot be reproduced.
    let second = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect("the second walk is answered from the server");
    assert_eq!(first, second);
    assert_eq!(
        second[0].tools[0]["x-native"],
        json!({ "keep": true }),
        "the later walk keeps the server's own tool object"
    );
}

#[tokio::test]
async fn an_answer_the_recorder_could_not_keep_is_an_explicit_error() {
    let harness = Harness::new();
    // A recorder that cannot hold this connection's frames: the SDK still
    // completes the call, and this crate must say the native answer is gone
    // rather than invent one.
    harness.server("alpha", Fixture::default().retaining(64));
    let (_registry, workspace) = project("mcp-frame-budget", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let error = harness
        .runtime
        .call(
            &workspace,
            server,
            "echo",
            arguments(&[("text", json!("hello"))]),
        )
        .await
        .expect_err("the recorded answer is gone");
    assert_eq!(error.code.as_str(), "upstream_error");
    assert_eq!(error.reason(), Some(REASON_MCP_FRAME_UNAVAILABLE));
    assert_eq!(
        error.data.as_ref().expect("structured data")["server"],
        "alpha"
    );

    let error = harness
        .runtime
        .list(&workspace, &[server])
        .await
        .expect_err("the recorded pages are gone");
    assert_eq!(error.reason(), Some(REASON_MCP_FRAME_UNAVAILABLE));
}

#[tokio::test]
async fn a_connection_that_ends_on_its_own_is_degraded() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default().hanging_up());
    let (_registry, workspace) = project("mcp-hangup", &["alpha"]);
    let server = &workspace.servers[0];

    let states = harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");
    assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);

    // Nobody stopped it: the connection ended, and the status must say so.
    eventually("the status to report a server that exited", || {
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha")
            == WorkspaceStatus::Degraded
    })
    .await;
    assert_eq!(handle.open(), 0, "the fixture's connection is gone");

    // A server that ended on its own is not a server a call can use, and a
    // start replaces it rather than resurrecting it.
    let error = harness
        .runtime
        .call(&workspace, server, "echo", arguments(&[]))
        .await
        .expect_err("a degraded server answers no calls");
    assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));
}

#[test]
fn an_unknown_workspace_has_no_live_state() {
    let runtime = McpRuntime::new();
    assert_eq!(
        runtime.status("nope", 1, "alpha"),
        WorkspaceStatus::Stopped,
        "a name nobody opened cannot report a running server"
    );
}

#[test]
fn a_status_is_asked_of_one_registration_only() {
    let fixtures = Arc::new(Fixtures::new());
    fixtures.server("alpha", Fixture::default());
    let runtime = fixtures.runtime();
    let (_registry, workspace) = project("mcp-status-generation", &["alpha"]);
    assert_eq!(
        runtime.status(&workspace.name, workspace.registration + 1, "alpha"),
        WorkspaceStatus::Stopped,
        "a later generation has no state of its own yet"
    );
}

#[test]
fn a_selected_servers_are_named_in_configuration_order() {
    let (_registry, workspace) = project("mcp-order", &["beta", "alpha"]);
    let names: Vec<&str> = workspace
        .servers
        .iter()
        .map(|server| server.name.as_str())
        .collect();
    assert_eq!(names, ["alpha", "beta"]);
    let by_name: BTreeMap<&str, &McpServer> = workspace
        .servers
        .iter()
        .map(|server| (server.name.as_str(), server))
        .collect();
    assert_eq!(by_name["alpha"].command, "alpha");
}
