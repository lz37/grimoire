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

  let (catalog, page) = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect("list");
  assert_eq!(catalog.len(), 1);
  assert_eq!(catalog[0].server, "alpha");
  let tool = catalog[0].tools[0].clone();
  assert_eq!(tool.name, "echo");
  assert_eq!(tool.description.as_deref(), Some("echoes its input"));
  assert!(page.text.contains("| alpha | echo | echoes its input |"));

  let described = harness
    .runtime
    .describe(&workspace, server, "echo", None)
    .await
    .expect("describe");
  assert_eq!(described.tool["name"], "echo");
  assert_eq!(
    described.tool["inputSchema"]["properties"]["text"]["type"], "string",
    "describe carries the tool's own JSON, not the summary"
  );
  assert_eq!(described.tool["annotations"]["readOnlyHint"], true);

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

  let (catalog, _) = harness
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
    .describe(&workspace, server, "echo", None)
    .await
    .expect("describe");
  assert_eq!(
    described.tool["x-native"],
    json!({ "keep": true }),
    "a field the SDK's Tool model drops must still reach describe"
  );
  assert_eq!(
    described.tool,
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
async fn a_large_catalog_is_paged_by_one_document_window() {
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

  // The default window is 2000 folded lines, so a 40-tool catalog reads whole.
  let whole = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect("whole catalog");
  assert_eq!(whole.0[0].total, 40);
  assert_eq!(whole.0[0].tools.len(), 40);
  assert!(!whole.1.truncated);
  assert_eq!(whole.1.next_selector, None);
  assert!(
    whole
      .1
      .text
      .starts_with("1:| Server | Tool | Description |")
  );

  // Two header lines then one row per tool: 32 folded lines hold 30 rows.
  let first_window = vec!["folded:1-32".to_string()];
  let first = harness
    .runtime
    .list(&workspace, &[server], Some(&first_window))
    .await
    .expect("first window");
  assert_eq!(first.0[0].total, 40);
  assert_eq!(first.0[0].tools.len(), 30);
  assert!(first.1.truncated);
  assert_eq!(
    first.1.next_selector,
    Some(vec!["folded:33-42".to_string()])
  );

  let next = first.1.next_selector.clone().expect("a continuation");
  let second = harness
    .runtime
    .list(&workspace, &[server], Some(&next))
    .await
    .expect("second window");
  assert_eq!(second.0[0].tools.len(), 10);
  assert!(!second.1.truncated);
  assert_eq!(second.1.next_selector, None);
  assert!(second.1.text.starts_with("33:| alpha | tool-30 |"));

  let described = harness
    .runtime
    .describe(&workspace, server, "tool-39", None)
    .await
    .expect("describe");
  assert_eq!(described.tool["name"], "tool-39");
  assert_eq!(described.tool["inputSchema"]["type"], "object");
  assert!(
    described.page.text.contains("type Alpha_Tool39Args"),
    "the schema-ts document is paged, not regenerated: {}",
    described.page.text
  );
  assert!(described.page.text.contains("```json"));

  // A `list_changed` clears the catalog, and the grammar cannot tell this
  // continuation from a first read: the selected listing enumerates again and
  // serves the same window from the current catalog.
  handle.list_changed();
  tokio::time::sleep(Duration::from_millis(400)).await;
  let refreshed = harness
    .runtime
    .list(&workspace, &[server], Some(&next))
    .await
    .expect("a selected listing re-enumerates instead of reading a cleared catalog");
  assert_eq!(refreshed.0[0].total, 40);
  assert_eq!(refreshed.0[0].tools.len(), 10);
  assert!(refreshed.1.text.starts_with("33:| alpha | tool-30 |"));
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
    .describe(&workspace, server, "echo", None)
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
async fn a_selected_first_list_enumerates_instead_of_asking_for_a_list() {
  let harness = Harness::new();
  harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-selected-first", &["alpha"]);
  let server = &workspace.servers[0];
  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");

  // Nothing was published yet, and nothing in the selector says whether this is
  // a first read or a continuation: it enumerates.
  let window = vec!["folded:1-2".to_string()];
  let (catalog, page) = harness
    .runtime
    .list(&workspace, &[server], Some(&window))
    .await
    .expect("a selected first list enumerates");
  assert_eq!(catalog[0].server, "alpha");
  assert_eq!(catalog[0].total, 1);
  assert!(
    catalog[0].tools.is_empty(),
    "the window covers only the table header"
  );
  assert_eq!(page.first_line, 1);
  assert_eq!(page.next_selector, Some(vec!["folded:3-3".to_string()]));

  // That walk published the catalog, so a describe reads it.
  let described = harness
    .runtime
    .describe(&workspace, server, "echo", None)
    .await
    .expect("the selected read published the catalog");
  assert_eq!(described.tool["name"], "echo");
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
    .describe(&workspace, server, "echo", None)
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

  // A call reads no catalog, so the invalidation never stands between it and the
  // upstream; nothing stale is consumed either.
  let answer = harness
    .runtime
    .call(
      &workspace,
      server,
      "echo",
      arguments(&[("text", json!("hi"))]),
    )
    .await
    .expect("a call does not read the catalog");
  assert_eq!(answer.result["content"][0]["text"], "ok");

  // The selector cannot read the cleared catalog; the grammar cannot tell it
  // from a first read either, so the listing enumerates again and publishes.
  let window = vec!["folded:1-2".to_string()];
  let (catalog, page) = harness
    .runtime
    .list(&workspace, &[server], Some(&window))
    .await
    .expect("a selected listing re-enumerates after invalidation");
  assert_eq!(catalog[0].server, "alpha");
  assert_eq!(catalog[0].total, 1);
  assert_eq!(
    page.next_selector,
    Some(vec!["folded:3-3".to_string()]),
    "the published catalog's row follows the header window"
  );
  harness
    .runtime
    .describe(&workspace, server, "echo", None)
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
    .describe(&workspace, server, "missing", None)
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

  let (catalog, page) = harness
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
    ["one", "three", "two"],
    "one page per tool still yields every tool"
  );
  assert_eq!(page.total_lines, 5);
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
  assert_eq!(second.0[0].tools[0].name, "echo");
  assert_eq!(
    second.0[0].tools[0].description.as_deref(),
    Some("echoes its input"),
    "the later walk keeps the server's own tool summary"
  );
}
