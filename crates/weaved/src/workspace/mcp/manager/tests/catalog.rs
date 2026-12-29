use std::time::Instant;

use sigil_protocol::frame::NOTIFY_MCP_CATALOG_CHANGED;

use super::*;
use crate::notices::Ready;
use crate::workspace::mcp::REASON_MCP_LIST_FAILED;

async fn wait_for_tools_changed(notices: &Notices, workspace: &McpWorkspace, server: &McpServer) {
  eventually("tools catalog change notice", || notices.len() != 0).await;
  assert_eq!(
    notices.ready(Instant::now()),
    vec![Ready {
      kind: NOTIFY_MCP_CATALOG_CHANGED,
      data: json!({
        "workspace": workspace.name,
        "server": server.name,
        "tools": true,
        "resources": false,
      }),
    }]
  );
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
  assert_eq!(tool.required.as_deref(), Some(&["text".to_string()][..]));
  assert!(
    page
      .text
      .contains("| alpha | echo | required: text; echoes its input |")
  );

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
async fn catalog_omits_unproven_required_arguments_but_describe_preserves_the_schema() {
  let harness = Harness::new();
  let complex = json!({
    "name":"conditional",
    "inputSchema":{
      "type":"object", "properties":{"term":{"type":"string"}},
      "required":["term"], "anyOf":[{"required":["other"]}, {}]
    }
  });
  harness.server(
    "alpha",
    Fixture {
      tools: vec![
        complex.clone(),
        json!({"name":"empty","inputSchema":{"type":"object"}}),
      ],
      ..Fixture::default()
    },
  );
  let (_registry, workspace) = project("mcp-catalog-required", &["alpha"]);
  let server = &workspace.servers[0];
  harness.runtime.start(&workspace, &[server]).await.unwrap();
  let (catalog, page) = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .unwrap();
  assert_eq!(
    catalog[0]
      .tools
      .iter()
      .map(|row| (&*row.name, row.required.as_deref()))
      .collect::<Vec<_>>(),
    [("conditional", None), ("empty", None)]
  );
  assert!(!page.text.contains("required:"));
  let detail = harness
    .runtime
    .describe(&workspace, server, "conditional", None)
    .await
    .unwrap();
  assert_eq!(detail.tool, complex);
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
  let fixtures = Arc::new(Fixtures::new());
  let notices = Notices::with_window(Duration::ZERO);
  let runtime = fixtures.runtime_with(Arc::clone(&notices));
  let names: Vec<String> = (0..40).map(|index| format!("tool-{index:02}")).collect();
  let borrowed: Vec<&str> = names.iter().map(String::as_str).collect();
  let handle = fixtures.server("alpha", Fixture::tools(&borrowed));
  let (_registry, workspace) = project("mcp-batch", &["alpha"]);
  let server = &workspace.servers[0];
  runtime.start(&workspace, &[server]).await.expect("start");

  // The default window is 2000 folded lines, so a 40-tool catalog reads whole.
  let whole = runtime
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
  let first = runtime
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
  let second = runtime
    .list(&workspace, &[server], Some(&next))
    .await
    .expect("second window");
  assert_eq!(second.0[0].tools.len(), 10);
  assert!(!second.1.truncated);
  assert_eq!(second.1.next_selector, None);
  assert!(second.1.text.starts_with("33:| alpha | tool-30 |"));

  let described = runtime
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

  assert_eq!(
    handle.lists(),
    1,
    "selected pages reuse the published catalog"
  );
  // A `list_changed` clears the catalog, and the grammar cannot tell this
  // continuation from a first read: the selected listing enumerates again and
  // serves the same window from the current catalog.
  handle.list_changed();
  wait_for_tools_changed(&notices, &workspace, server).await;
  let refreshed = runtime
    .list(&workspace, &[server], Some(&next))
    .await
    .expect("a selected listing re-enumerates instead of reading a cleared catalog");
  assert_eq!(refreshed.0[0].total, 40);
  assert_eq!(refreshed.0[0].tools.len(), 10);
  assert!(refreshed.1.text.starts_with("33:| alpha | tool-30 |"));
  assert_eq!(handle.lists(), 2);
}

#[tokio::test]
async fn concurrent_cold_describes_share_one_paginated_walk_of_the_named_server() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::tools(&["first", "second"]).paged(1));
  let beta = harness.server("beta", Fixture::default());
  let (_registry, workspace) = project("mcp-describe", &["alpha", "beta"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  let states = runtime
    .start(&workspace, &[server, &workspace.servers[1]])
    .await
    .expect("start");
  assert_eq!(
    states,
    vec![
      state("alpha", WorkspaceStatus::Running),
      state("beta", WorkspaceStatus::Running),
    ]
  );
  assert_eq!(alpha.lists(), 0, "start does not enumerate");

  let (first, second) = tokio::join!(
    runtime.describe(&workspace, server, "first", None),
    runtime.describe(&workspace, server, "second", None),
  );
  assert_eq!(first.expect("first tool").tool["name"], "first");
  assert_eq!(
    second.expect("tool on the next page").tool["name"],
    "second"
  );
  assert_eq!(
    alpha.lists(),
    2,
    "one request per page across both describes"
  );

  let cached = runtime
    .describe(&workspace, server, "second", None)
    .await
    .expect("cached describe");
  assert_eq!(cached.tool["name"], "second");
  assert_eq!(alpha.lists(), 2, "no new walk for a valid catalog");
  assert_eq!(beta.lists(), 0, "describe only enumerates its own server");
  assert_eq!(alpha.calls(), 0);
  assert_eq!(beta.calls(), 0);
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
async fn describe_enumerates_again_after_tools_list_changed() {
  let fixtures = Arc::new(Fixtures::new());
  let notices = Notices::with_window(Duration::ZERO);
  let runtime = fixtures.runtime_with(Arc::clone(&notices));
  let handle = fixtures.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-list-changed", &["alpha"]);
  let server = &workspace.servers[0];
  runtime.start(&workspace, &[server]).await.expect("start");
  runtime
    .list(&workspace, &[server], None)
    .await
    .expect("list");
  assert_eq!(handle.lists(), 1);

  handle.list_changed();
  wait_for_tools_changed(&notices, &workspace, server).await;

  let answer = runtime
    .call(
      &workspace,
      server,
      "echo",
      arguments(&[("text", json!("hi"))]),
    )
    .await
    .expect("a call does not read the catalog");
  assert_eq!(answer.result["content"][0]["text"], "ok");
  assert_eq!(
    handle.lists(),
    1,
    "neither the notification nor the call lists"
  );

  let described = runtime
    .describe(&workspace, server, "echo", None)
    .await
    .expect("describe re-enumerates the invalidated catalog");
  assert_eq!(described.tool["name"], "echo");
  assert_eq!(handle.lists(), 2);
}

#[tokio::test]
async fn an_unknown_tool_is_path_invalid_even_with_a_cold_catalog() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-unknown-tool", &["alpha"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  runtime.start(&workspace, &[server]).await.expect("start");

  let error = runtime
    .describe(&workspace, server, "missing", None)
    .await
    .expect_err("no such tool");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(REASON_MCP_UNKNOWN_TOOL));
  let data = error.data.expect("structured data");
  assert_eq!(data["tool"], "missing");
  assert_eq!(data["known"], json!(["echo"]));
  assert_eq!(handle.lists(), 1);
}

#[tokio::test]
async fn every_page_of_a_long_paginated_tool_catalog_is_enumerated() {
  let harness = Harness::new();
  let names: Vec<String> = (0..65).map(|index| format!("tool-{index:02}")).collect();
  let expected: Vec<&str> = names.iter().map(String::as_str).collect();
  let handle = harness.server("alpha", Fixture::tools(&expected).paged(1));
  let (_registry, workspace) = project("mcp-pages", &["alpha"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  runtime.start(&workspace, &[server]).await.expect("start");

  let (catalog, page) = runtime
    .list(&workspace, &[server], None)
    .await
    .expect("list across more than 64 upstream pages");
  let names: Vec<&str> = catalog[0]
    .tools
    .iter()
    .map(|tool| tool.name.as_str())
    .collect();
  assert_eq!(names, expected);
  assert_eq!(page.total_lines, 67);
  assert_eq!(
    handle.lists(),
    65,
    "one request per page, including the last"
  );
}

#[tokio::test]
async fn a_tool_catalog_cursor_cycle_fails_before_requesting_a_page_twice() {
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture {
      tool_cursor_cycle: true,
      ..Fixture::tools(&["one", "two", "three"]).paged(1)
    },
  );
  let (_registry, workspace) = project("mcp-cursor-cycle", &["alpha"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  runtime.start(&workspace, &[server]).await.expect("start");

  let error = tokio::time::timeout(
    Duration::from_secs(5),
    runtime.list(&workspace, &[server], None),
  )
  .await
  .expect("a repeated cursor must end the walk")
  .expect_err("a cycle is not a complete listing");
  assert_eq!(error.reason(), Some(REASON_MCP_LIST_FAILED));
  assert_eq!(handle.lists(), 3, "the last page points back to the second");
}

#[tokio::test]
async fn every_page_of_long_resource_and_template_catalogs_is_enumerated() {
  let harness = Harness::new();
  let resources: Vec<Value> = (0..65)
    .map(|index| json!({ "uri": format!("file:///srv/resource-{index:02}"), "name": "resource" }))
    .collect();
  let templates: Vec<Value> = (0..65)
    .map(|index| {
      json!({ "uriTemplate": format!("file:///srv/template-{index:02}/{{path}}"), "name": "template" })
    })
    .collect();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&resources)
      .templates(&templates)
      .paged_resources(1),
  );
  let (_registry, workspace) = project("mcp-resource-pages", &["alpha"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  runtime.start(&workspace, &[server]).await.expect("start");

  let (listed, _) = runtime
    .resources(&workspace, &[server], None)
    .await
    .expect("list resources and templates");
  let alpha = &listed[0];
  assert!(alpha.error.is_none(), "{:?}", alpha.error);
  assert_eq!(alpha.total, 65);
  assert!(
    alpha
      .resources
      .iter()
      .map(|row| &row["uri"])
      .eq(resources.iter().map(|row| &row["uri"]))
  );
  assert!(
    alpha
      .templates
      .iter()
      .map(|row| &row["uriTemplate"])
      .eq(templates.iter().map(|row| &row["uriTemplate"]))
  );
}

#[tokio::test]
async fn a_repeated_list_is_answered_from_the_server_not_a_cached_page() {
  let harness = Harness::new();
  let handle = harness.server("alpha", tool_with_extras().cacheable_list(60_000));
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
  assert_eq!(handle.lists(), 1);
  // A cacheable page would let the SDK answer this walk without a frame on
  // the wire, and an answer with no frame behind it cannot be reproduced.
  let second = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect("the second walk is answered from the server");
  assert_eq!(
    handle.lists(),
    2,
    "an unselected list always makes a fresh walk"
  );
  assert_eq!(first, second);
  assert_eq!(second.0[0].tools[0].name, "echo");
  assert_eq!(
    second.0[0].tools[0].description.as_deref(),
    Some("echoes its input"),
    "the later walk keeps the server's own tool summary"
  );
}
