use super::*;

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
        .list(&workspace, &[server], None)
        .await
        .expect("list");
    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog[0].server, "alpha");
    let tool = catalog[0].tools[0].clone();
    assert_eq!(tool.name, "echo");
    assert_eq!(tool.description.as_deref(), Some("echoes its input"));

    let described = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("describe");
    assert_eq!(described["name"], "echo");
    assert_eq!(
        described["inputSchema"]["properties"]["text"]["type"], "string",
        "describe carries the tool's own JSON, not the summary"
    );
    assert_eq!(described["annotations"]["readOnlyHint"], true);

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
        .list(&workspace, &[server], None)
        .await
        .expect("list");
    assert_eq!(catalog[0].tools[0].name, "echo");
    assert_eq!(
        catalog[0].tools[0].description.as_deref(),
        Some("echoes its input")
    );

    let described = harness
        .runtime
        .describe(&workspace, server, "echo")
        .await
        .expect("describe");
    assert_eq!(
        described["x-native"],
        json!({ "keep": true }),
        "a field the SDK's Tool model drops must still reach describe"
    );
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
async fn a_large_catalog_is_batched_by_summary_selector() {
    let harness = Harness::new();
    let names: Vec<String> = (0..40).map(|index| format!("tool-{index:02}")).collect();
    let borrowed: Vec<&str> = names.iter().map(String::as_str).collect();
    let handle = harness.server("alpha", Fixture::tools(&borrowed));
    let (_registry, workspace) = project("mcp-batch", &["alpha"]);
    let server = &workspace.servers[0];
    harness
        .runtime
        .start(&workspace, &[server])
        .await
        .expect("start");

    let first = harness
        .runtime
        .list(&workspace, &[server], None)
        .await
        .expect("first batch");
    assert_eq!(first[0].total, 40);
    assert_eq!(first[0].tools.len(), 32);
    assert!(first[0].truncated);
    assert_eq!(first[0].next_selector, Some(vec!["33-40".to_string()]));

    let next = vec!["33-64".to_string()];
    let second = harness
        .runtime
        .list(&workspace, &[server], Some(&next))
        .await
        .expect("second batch");
    assert_eq!(second[0].tools.len(), 8);
    assert!(!second[0].truncated);
    assert_eq!(second[0].next_selector, None);

    let described = harness
        .runtime
        .describe(&workspace, server, "tool-39")
        .await
        .expect("describe");
    assert_eq!(described["name"], "tool-39");
    assert_eq!(described["inputSchema"]["type"], "object");

    handle.list_changed();
    tokio::time::sleep(Duration::from_millis(400)).await;
    let error = harness
        .runtime
        .list(&workspace, &[server], Some(&next))
        .await
        .expect_err("an old continuation cannot read an invalidated catalog");
    assert_eq!(error.reason(), Some(REASON_MCP_NOT_LISTED));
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
        .list(&workspace, &[server], None)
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
        .list(&workspace, &[server], None)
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
        .list(&workspace, &[server], None)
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
        .list(&workspace, &[server], None)
        .await
        .expect("list");
    let names: Vec<&str> = catalog[0]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect();
    assert_eq!(
        names,
        ["one", "two", "three"],
        "one page per tool still yields every tool"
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
        .list(&workspace, &[server], None)
        .await
        .expect("the first walk");
    // A cacheable page would let the SDK answer this walk without a frame on
    // the wire, and an answer with no frame behind it cannot be reproduced.
    let second = harness
        .runtime
        .list(&workspace, &[server], None)
        .await
        .expect("the second walk is answered from the server");
    assert_eq!(first, second);
    assert_eq!(second[0].tools[0].name, "echo");
    assert_eq!(
        second[0].tools[0].description.as_deref(),
        Some("echoes its input"),
        "the later walk keeps the server's own tool summary"
    );
}
