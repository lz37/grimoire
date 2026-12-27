use super::*;
use crate::workspace::mcp::REASON_MCP_UNSUPPORTED;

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
async fn a_metadata_only_tool_acknowledgement_keeps_its_receipt_without_replaying() {
  let harness = Harness::new();
  let receipt = json!({ "_meta": { "receipt": { "id": "accepted-42" } } });
  let handle = harness.server("alpha", Fixture::default().answers(receipt.clone()));
  let (_registry, workspace) = project("mcp-receipt", &["alpha"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  runtime.start(&workspace, &[server]).await.expect("start");

  let answer = runtime
    .call(&workspace, server, "echo", arguments(&[]))
    .await
    .expect("the server acknowledged the call");
  assert_eq!(answer.result, receipt);
  assert!(answer.blocks.is_empty(), "metadata is not a content block");
  assert_eq!(
    handle.calls(),
    1,
    "the acknowledged tool must not run twice"
  );
}

#[tokio::test]
async fn metadata_on_an_unrecognized_tool_result_does_not_make_it_a_success() {
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture::default().answers(json!({
        "resultType": "unrecognized",
        "_meta": { "receipt": "not-complete" },
    })),
  );
  let (_registry, workspace) = project("mcp-unrecognized-receipt", &["alpha"]);
  let server = &workspace.servers[0];
  let runtime = &harness.runtime;
  runtime.start(&workspace, &[server]).await.expect("start");

  let error = runtime
    .call(&workspace, server, "echo", arguments(&[]))
    .await
    .expect_err("metadata alone cannot make a non-complete result successful");
  assert_eq!(error.reason(), Some(REASON_MCP_UNSUPPORTED));
  assert_eq!(handle.calls(), 1);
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

  let (catalog, page) = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect("list");
  assert_eq!(catalog.len(), 1, "a running server always answers");
  assert!(
    catalog[0].tools.is_empty(),
    "zero tools is a catalog, not a missing one"
  );
  assert_eq!(page.text, "1:No MCP tools.");

  let error = harness
    .runtime
    .describe(&workspace, server, "echo", None)
    .await
    .expect_err("an empty catalog holds no tool");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(REASON_MCP_UNKNOWN_TOOL));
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
    .list(&workspace, &[server], None)
    .await
    .expect_err("the recorded pages are gone");
  assert_eq!(error.reason(), Some(REASON_MCP_FRAME_UNAVAILABLE));
}
