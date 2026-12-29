use serde_json::Value;
use sigil_protocol::error::ErrorCode;
use sigil_protocol::frame::Request;
use sigil_protocol::rpc::mcp::{McpResourceResult, McpResourcesResult, McpResult, McpSummary};
use sigil_protocol::rpc::methods::{
  METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RELOAD, METHOD_MCP_RESOURCE,
  METHOD_MCP_RESOURCES, METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP,
};
use sigil_protocol::rpc::result::FactPartKind;
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use tokio::sync::mpsc;

use super::*;
use crate::exec::StopSignal;
use crate::test_support::request;
use crate::workspace::mcp::test_server::{Fixture, Harness, eventually, project};

/// Re-read and install the node-resident table, exactly as an all-servers reload
/// does, and answer the scope it installed.
fn reload_node(registry: &Registry) -> McpWorkspace {
  let staged = registry
    .prepare_node_mcp_reload()
    .expect("re-read the node table");
  registry
    .commit_mcp_reload(&staged, None)
    .expect("install the re-read table");
  staged.current().clone()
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
  let Terminal::Ok(value) = start(stream, Arc::clone(registry), Arc::clone(runtime)).await else {
    panic!("start must succeed");
  };
  serde_json::from_value(value).expect("lifecycle shape")
}

#[tokio::test]
async fn an_unrepresentable_required_hint_does_not_hide_other_tools_or_the_schema() {
  let harness = Harness::new();
  let mut fixture = Fixture::default();
  fixture.tools.push(json!({
    "name":"odd",
    "inputSchema": {
      "type":"object",
      "properties": {"": {"type":"string"}, "text": {"type":"string"}},
      "required": ["text", ""],
    },
  }));
  harness.server("alpha", fixture.echoing_arguments());
  let (registry, workspace) = project("mcp-empty-required-name", &["alpha"]);
  started(&registry, &harness.runtime, &workspace.name).await;
  let server = &workspace.servers[0];
  let (catalog, _) = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .unwrap();
  let tools = &catalog[0].tools;
  let echo = tools.iter().find(|tool| tool.name == "echo").unwrap();
  let odd = tools.iter().find(|tool| tool.name == "odd").unwrap();
  assert_eq!(echo.required, Some(vec![String::from("text")]));
  assert!(odd.required.is_none());
  let described = harness
    .runtime
    .describe(&workspace, server, "odd", None)
    .await
    .unwrap();
  assert_eq!(
    described.tool["inputSchema"]["required"],
    json!(["text", ""])
  );
  let arguments = json!({"":"value", "text":"sample"});
  let result = harness
    .runtime
    .call(
      &workspace,
      server,
      "odd",
      arguments.as_object().unwrap().clone(),
    )
    .await
    .unwrap();
  assert_eq!(result.result["echoedArguments"], arguments);
}

#[tokio::test]
async fn resources_answer_a_page_templates_and_both_content_kinds() {
  const TEXT: &str = "file:///srv/README.md";
  const BLOB: &str = "file:///srv/logo.png";
  const NOTES: &str = "file:///srv/notes.txt";
  let harness = Harness::new();
  let alpha_handle = harness.server(
    "alpha",
    Fixture::default()
      .listing(&[
        json!({ "uri": TEXT, "name": "readme", "mimeType": "text/markdown" }),
        json!({ "uri": BLOB, "name": "logo", "mimeType": "image/png" }),
        json!({ "uri": NOTES, "name": "notes", "mimeType": "text/plain" }),
      ])
      // One resource per upstream page, so complete enumeration is exercised.
      .paged_resources(1)
      .templates(&[json!({ "uriTemplate": "file:///srv/{path}", "name": "doc" })])
      .reading(
        TEXT,
        json!({ "uri": TEXT, "mimeType": "text/markdown", "text": "# Docs" }),
      )
      .reading(
        BLOB,
        json!({ "uri": BLOB, "mimeType": "image/png", "blob": "AAAABBBB" }),
      )
      .reading(
        NOTES,
        json!({ "uri": NOTES, "mimeType": "text/plain", "text": "note one\nnote two" }),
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
  let Terminal::Ok(value) = resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a resource page must succeed");
  };
  let page: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
  assert_eq!(page.servers.len(), 2);
  let alpha = &page.servers[0];
  assert_eq!(alpha.server, "alpha");
  assert!(alpha.error.is_none());
  assert_eq!(
    alpha.resources.len(),
    3,
    "the node caches the whole listing"
  );
  // Rows are ordered by address, so the same facts read the same way twice.
  assert_eq!(alpha.resources[0]["uri"], TEXT);
  assert_eq!(alpha.resources[0]["name"], "readme");
  assert_eq!(alpha.resources[1]["uri"], BLOB);
  // Templates describe the URI space and are rows of the same window.
  assert_eq!(alpha.templates.len(), 1);
  assert_eq!(alpha.templates[0]["name"], "doc");
  assert_eq!(alpha.total, 3);
  assert!(!page.page.truncated);
  assert_eq!(page.page.next_selector, None);
  assert!(
    page
      .page
      .text
      .starts_with("1:| Server | Kind | Address | Name | Media type | Description |"),
    "the listing is one table: {}",
    page.page.text
  );
  assert!(
    page
      .page
      .text
      .contains("| alpha | resource | file:///srv/logo.png")
  );
  assert!(
    page
      .page
      .text
      .contains("| alpha | template | file:///srv/{path}")
  );

  let (stream, _stop) = task(request(
    "r2",
    METHOD_MCP_RESOURCES,
    json!({ "workspace": workspace.name, "servers": ["alpha"], "selector": ["4-4"] }),
    5_000,
  ));
  let Terminal::Ok(value) = resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("the selected page must succeed");
  };
  let second: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
  assert_eq!(second.servers[0].resources[0]["uri"], BLOB);
  assert!(
    second.servers[0].templates.is_empty(),
    "a window that covers no template row lists none"
  );
  assert_eq!(second.page.next_selector, Some(vec!["5-5".to_string()]));
  let beta = &page.servers[1];
  assert_eq!(beta.server, "beta");
  assert!(
    beta.error.is_none(),
    "declared and empty is not unsupported"
  );
  assert!(beta.resources.is_empty());

  // A list_changed clears the complete snapshot. The selector cannot be told
  // apart from a first read, so the listing enumerates again and serves the row
  // from the fresh snapshot instead of reading the cleared one.
  alpha_handle.resources_changed();
  tokio::time::sleep(Duration::from_millis(400)).await;
  let (stream, _stop) = task(request(
    "r3",
    METHOD_MCP_RESOURCES,
    json!({ "workspace": workspace.name, "servers": ["alpha"], "selector": ["3-3"] }),
    5_000,
  ));
  let Terminal::Ok(value) = resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a selected listing answers after an invalidation");
  };
  let refreshed: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
  assert!(refreshed.servers[0].error.is_none());
  assert_eq!(refreshed.servers[0].total, 3);
  assert_eq!(refreshed.servers[0].resources[0]["uri"], TEXT);
  assert!(
    refreshed
      .page
      .text
      .starts_with("3:| alpha | resource | file:///srv/README.md |"),
    "the window covers the first resource row: {}",
    refreshed.page.text
  );

  // Text is passed through as the server sent it.
  let (stream, _stop) = task(request(
    "d1",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": TEXT }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a text resource must succeed");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none(), "a small resource is answered whole");
  assert!(
    answer.program.is_none(),
    "an ordinary resource read carries no program data"
  );
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.server, "alpha");
  assert_eq!(read.contents.len(), 1);
  assert_eq!(read.contents[0].uri, TEXT);
  assert_eq!(read.contents[0].mime_type.as_deref(), Some("text/markdown"));
  assert_eq!(read.page.text, "1:# Docs");
  assert_eq!(read.page.first_line, 1);
  assert_eq!(read.page.last_line, 1);
  assert_eq!(read.page.total_lines, 1);
  assert!(!read.page.truncated);
  assert_eq!(read.page.next_selector, None);
  assert_eq!(answer.facts.parts.len(), 1);
  assert_eq!(answer.facts.parts[0].kind, FactPartKind::Text);
  assert!(!answer.facts.parts[0].stored);
  assert!(
    answer.facts.source_complete,
    "a fully served resource is complete"
  );
  assert_eq!(answer.facts.bytes_seen, 6, "the server's own text bytes");
  assert_eq!(answer.facts.bytes_kept, 8, "the numbered page crossed");
  assert_eq!(answer.facts.total_lines, 1);

  // The same text resource with `raw` suppresses only Grimoire's numbering.
  let (stream, _stop) = task(request(
    "d1raw",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": TEXT,
        "selector": ["raw"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a raw text resource must succeed");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.text, "# Docs");

  let (stream, _stop) = task(request(
    "d1range",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": NOTES,
        "selector": ["2-2"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a ranged text resource must succeed");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.text, "2:note two");
  assert_eq!(read.page.first_line, 2);
  assert_eq!(read.page.last_line, 2);
  assert_eq!(read.page.total_lines, 2);
  assert!(!read.page.truncated);
  assert_eq!(read.page.next_selector, None);

  // A binary part is one placeholder line: never the base64 bytes.
  let (stream, _stop) = task(request(
    "d2",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": BLOB }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a binary resource must succeed");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none(), "a small resource is answered whole");
  assert!(
    answer.program.is_none(),
    "an ordinary resource read carries no program data"
  );
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents[0].mime_type.as_deref(), Some("image/png"));
  assert_eq!(
    read.page.text, "1:[Binary content: image/png, 8 base64 chars]",
    "a payload this protocol cannot carry is one placeholder line"
  );
  assert_eq!(read.page.total_lines, 1);
  assert_eq!(answer.facts.parts.len(), 1);
  assert_eq!(answer.facts.parts[0].kind, FactPartKind::Resource);
  assert_eq!(answer.facts.parts[0].mime.as_deref(), Some("image/png"));
  assert_eq!(
    answer.facts.parts[0].bytes, 6,
    "base64 counts decoded bytes"
  );
  assert!(
    !answer.facts.parts[0].stored,
    "a binary part is a direct part, never a result"
  );
  assert!(
    answer.facts.source_complete,
    "a binary resource has no text left unread"
  );
  assert_eq!(answer.facts.bytes_seen, 0, "no text part carried bytes");

  // The placeholder is a line of the document, so a window selects it like any
  // other line instead of refusing the answer.
  let (stream, _stop) = task(request(
    "d2sel",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": BLOB,
        "selector": ["1-1"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a binary resource's placeholder line is selectable");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(
    read.page.text,
    "1:[Binary content: image/png, 8 base64 chars]"
  );
  assert_eq!(read.page.first_line, 1);
  assert!(!read.page.truncated);
}

#[tokio::test]
async fn an_explicit_folded_window_offers_a_continuation() {
  const URI: &str = "file:///srv/long.txt";
  let text = (1..=301)
    .map(|line| format!("line {line:03}"))
    .collect::<Vec<_>>()
    .join("\n");
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "long", "mimeType": "text/plain" })])
      .reading(
        URI,
        json!({ "uri": URI, "mimeType": "text/plain", "text": text }),
      ),
  );
  let (registry, workspace) = project("mcp-resource-window", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  // The default window is 2000 folded lines, so a short resource reads whole;
  // an explicit window is what leaves text unread, and its continuation stays
  // in the coordinate the caller used.
  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": ["folded:1-300"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a text resource must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.total_lines, 301);
  assert_eq!(read.page.last_line, 300);
  assert!(read.page.truncated);
  assert_eq!(
    read.page.next_selector,
    Some(vec!["folded:301-301".to_string()])
  );
  assert!(read.page.text.contains("300:"));
  assert!(!read.page.text.contains("301:"));
}

#[tokio::test]
async fn a_large_text_resource_pages_without_writing_a_result() {
  const URI: &str = "file:///srv/huge.txt";
  const LINES: usize = 4_000;
  let text = (0..LINES)
    .map(|line| format!("payload line {line:04} ok"))
    .collect::<Vec<_>>()
    .join("\n");
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "huge", "mimeType": "text/plain" })])
      .reading(
        URI,
        json!({ "uri": URI, "mimeType": "text/plain", "text": text }),
      ),
  );
  let (registry, workspace) = project("mcp-resource-large", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a large text resource must answer its first page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(
    answer.id.is_none(),
    "a static resource never names a stored result"
  );
  assert!(
    harness.streams.scan().expect("the store scans").is_empty(),
    "a resource page never writes a result"
  );
  assert_eq!(answer.facts.parts.len(), 1);
  assert_eq!(answer.facts.parts[0].kind, FactPartKind::Text);
  assert!(
    !answer.facts.parts[0].stored,
    "nothing of a resource is stored"
  );
  assert!(
    !answer.facts.source_complete,
    "a page that left text unread is not the whole resource"
  );
  assert_eq!(answer.facts.total_lines, LINES as u64);
  assert_eq!(answer.facts.bytes_seen, text.len() as u64);

  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.first_line, 1);
  assert_eq!(read.page.total_lines, LINES as u64);
  assert!(read.page.truncated, "the default window left text unread");
  let last = read.page.last_line;
  assert_eq!(last, 2000, "the default window is 2000 lines");
  let next = read
    .page
    .next_selector
    .clone()
    .expect("the page names what to read next");
  assert_eq!(next, vec![format!("folded:{}-{}", last + 1, last + 2000)]);
  let page = read.page.text.clone();
  assert_eq!(page.lines().count(), 2000, "the whole default window");
  assert!(page.contains(&format!("{last}:")));
  assert!(!page.contains(&format!("{LINES}:")));

  // The continuation selector reads the lines the first page left unread.
  let (stream, _stop) = task(request(
    "r2",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": next,
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a continuation page must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  assert!(
    harness.streams.scan().expect("the store scans").is_empty(),
    "a continuation page writes no result either"
  );
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.first_line, last + 1);
  let page = read.page.text.clone();
  assert!(
    page.contains(&format!("{}:payload line {:04} ok", last + 1, last)),
    "the continuation starts on the line the first page stopped before"
  );
}

#[tokio::test]
async fn a_multipart_text_resource_pages_as_one_document() {
  const URI: &str = "file:///srv/pair.txt";
  const FIRST: &str = "file:///srv/pair.txt#a";
  const SECOND: &str = "file:///srv/pair.txt#b";
  let first = (1..=100)
    .map(|line| format!("part one line {line:03} with some payload text"))
    .collect::<Vec<_>>()
    .join("\n");
  let second = (101..=200)
    .map(|line| format!("part two line {line:03} with some payload text"))
    .collect::<Vec<_>>()
    .join("\n");
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "pair", "mimeType": "text/plain" })])
      .reading_parts(
        URI,
        &[
          json!({ "uri": FIRST, "mimeType": "text/plain", "text": first }),
          json!({ "uri": SECOND, "mimeType": "text/plain", "text": second }),
        ],
      ),
  );
  let (registry, workspace) = project("mcp-resource-multipart", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  let (stream, _stop) = task(request(
    "m1",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a multipart text resource must answer one page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none(), "a multipart page is never stored");
  assert!(
    harness.streams.scan().expect("the store scans").is_empty(),
    "a multipart page writes no result"
  );
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2, "every part keeps its identity");
  assert_eq!(read.contents[0].uri, FIRST);
  assert_eq!(read.contents[0].mime_type.as_deref(), Some("text/plain"));
  assert_eq!(read.contents[1].uri, SECOND);
  assert_eq!(read.contents[1].mime_type.as_deref(), Some("text/plain"));
  assert_eq!(read.page.total_lines, 200);
  assert!(
    !read.page.truncated,
    "the default window covers both parts' 200 lines"
  );
  assert_eq!(read.page.last_line, 200);
  assert_eq!(read.page.next_selector, None);
  let page = read.page.text.clone();
  assert!(
    page.contains("100:part one line 100"),
    "the first part is paged"
  );
  assert!(
    page.contains("101:part two line 101"),
    "the page crosses the part boundary"
  );
  assert!(page.contains("200:part two line 200"));
  assert_eq!(answer.facts.parts.len(), 2);
  assert!(
    answer
      .facts
      .parts
      .iter()
      .all(|part| part.kind == FactPartKind::Text && !part.stored)
  );
  assert_eq!(answer.facts.parts[0].bytes, first.len() as u64);
  assert_eq!(answer.facts.parts[1].bytes, second.len() as u64);
  assert!(answer.facts.source_complete);
  assert_eq!(answer.facts.total_lines, 200);
  assert_eq!(
    answer.facts.bytes_seen,
    (first.len() + second.len()) as u64,
    "the text the server sent"
  );
  assert_eq!(answer.facts.bytes_kept, page.len() as u64);

  // An explicit selector still crosses the part boundary: part one ends at line
  // 100 and part two begins at line 101 in the same document.
  let (stream, _stop) = task(request(
    "m2",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": ["101-101"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a multipart continuation must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.first_line, 101);
  assert_eq!(read.page.last_line, 101);
  assert!(read.page.truncated, "the document continues after line 101");
  assert_eq!(read.page.next_selector, Some(vec!["102-102".to_string()]));
  let page = read.page.text.clone();
  assert_eq!(page, "101:part two line 101 with some payload text");
  assert!(!answer.facts.source_complete);
}

#[tokio::test]
async fn a_resource_program_is_the_raw_unpaged_answer_including_binary_and_text() {
  const URI: &str = "file:///srv/long-mixed.txt";
  const BLOB_URI: &str = "file:///srv/logo.png";
  let text = (1..=2100)
    .map(|line| format!("payload line {line:04} ok"))
    .collect::<Vec<_>>()
    .join("\n");
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "long", "mimeType": "text/plain" })])
      .reading_parts(
        URI,
        &[
          json!({ "uri": URI, "mimeType": "text/plain", "text": text }),
          json!({ "uri": BLOB_URI, "mimeType": "image/png", "blob": "AAAABBBB" }),
        ],
      ),
  );
  let (registry, workspace) = project("mcp-resource-program", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  let raw = json!({
      "contents": [
          { "uri": URI, "mimeType": "text/plain", "text": text },
          { "uri": BLOB_URI, "mimeType": "image/png", "blob": "AAAABBBB" },
      ],
  });
  let size = serde_json::to_vec(&raw).expect("raw JSON").len() as u64;

  // The default display window stops at line 2000, but the program gets every
  // part and byte from the upstream answer, never the placeholder page.
  for (id, budget, expected) in [
    (
      "p1",
      size,
      json!({ "status": "complete", "value": raw.clone() }),
    ),
    (
      "p2",
      size - 1,
      json!({ "status": "limit", "reason": "program_bytes" }),
    ),
    (
      "p3",
      0,
      json!({ "status": "limit", "reason": "program_bytes" }),
    ),
  ] {
    let (stream, _stop) = task(request(
      id,
      METHOD_MCP_RESOURCE,
      json!({
          "workspace": workspace.name,
          "server": "alpha",
          "uri": URI,
          "program_bytes": budget,
      }),
      5_000,
    ));
    let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
    else {
      panic!("a resource with program data must answer");
    };
    let answer: McpResult = serde_json::from_value(value).expect("answer shape");
    assert!(answer.id.is_none(), "a resource never stores a result");
    assert!(harness.streams.scan().expect("the store scans").is_empty());
    let program = serde_json::to_value(answer.program.as_ref().expect("program requested"))
      .expect("program shape");
    assert_eq!(program, expected, "program budget {budget}");
    let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
    assert!(read.page.truncated);
    assert_eq!(read.page.last_line, 2000);
    assert_eq!(read.page.total_lines, 2101);
    assert!(read.page.next_selector.is_some());
    assert!(
      !read.page.text.contains("[Binary content:"),
      "the blob line is beyond this window"
    );
  }
}

#[tokio::test]
async fn a_multipart_long_lines_are_returned_whole_and_stay_pageable() {
  const URI: &str = "file:///srv/wide.txt";
  // Two parts of one 4 KiB line each: the selector, not a byte budget, bounds
  // the page, so both selected lines arrive whole.
  let first = "a".repeat(4_096);
  let second = "b".repeat(4_096);
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "wide", "mimeType": "text/plain" })])
      .reading_parts(
        URI,
        &[
          json!({ "uri": URI, "mimeType": "text/plain", "text": first }),
          json!({ "uri": URI, "mimeType": "text/plain", "text": second }),
        ],
      ),
  );
  let (registry, workspace) = project("mcp-resource-wide", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  let (stream, _stop) = task(request(
    "m1",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a multipart resource must answer its whole selected page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  assert!(harness.streams.scan().expect("the store scans").is_empty());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2);
  let page = read.page.text.clone();
  assert!(page.starts_with("1:"));
  assert_eq!(
    page.chars().filter(|character| *character == 'a').count(),
    4_096,
    "the first part is whole"
  );
  assert_eq!(
    page.chars().filter(|character| *character == 'b').count(),
    4_096,
    "the second part is whole"
  );
  assert_eq!(read.page.total_lines, 2);
  assert!(!read.page.truncated);
  assert_eq!(read.page.next_selector, None);
  assert!(answer.facts.source_complete);
  assert_eq!(answer.facts.bytes_seen, (4_096 + 4_096) as u64);
  assert_eq!(answer.facts.bytes_kept, page.len() as u64);

  // An explicit selector still pages the second part alone.
  let (stream, _stop) = task(request(
    "m2",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": ["2-2"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a multipart selector must page the second part");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.last_line, 2);
  assert!(!read.page.truncated);
  let page = read.page.text.clone();
  assert!(page.starts_with("2:"));
  assert_eq!(
    page.chars().filter(|character| *character == 'b').count(),
    4_096,
    "the second part's bytes are paged whole"
  );
  assert!(!page.contains('a'), "the first part is not repeated");
}

#[tokio::test]
async fn a_part_that_ends_with_a_newline_does_not_add_a_blank_line() {
  const URI: &str = "file:///srv/lines.txt";
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "lines", "mimeType": "text/plain" })])
      .reading_parts(
        URI,
        &[
          json!({ "uri": URI, "mimeType": "text/plain", "text": "alpha\n" }),
          json!({ "uri": URI, "mimeType": "text/plain", "text": "beta\n" }),
        ],
      ),
  );
  let (registry, workspace) = project("mcp-resource-newlines", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  let (stream, _stop) = task(request(
    "m1",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": URI }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a multipart text resource must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(
    read.page.total_lines, 2,
    "the terminated parts spell two lines, not four"
  );
  assert_eq!(read.page.text, "1:alpha\n2:beta");
  assert!(!read.page.truncated);
  assert_eq!(read.page.next_selector, None);
  assert_eq!(answer.facts.bytes_seen, 11, "the parts' own text only");
  assert!(answer.facts.source_complete);
}

#[tokio::test]
async fn a_multipart_text_resource_fits_one_default_window() {
  const URI: &str = "file:///srv/defaults.txt";
  let first = (1..=500)
    .map(|line| format!("first part {line:03} {}", "payload ".repeat(12)))
    .collect::<Vec<_>>()
    .join("\n");
  let second = (501..=1000)
    .map(|line| format!("second part {line:03} {}", "payload ".repeat(12)))
    .collect::<Vec<_>>()
    .join("\n");
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "defaults", "mimeType": "text/plain" })])
      .reading_parts(
        URI,
        &[
          json!({ "uri": URI, "mimeType": "text/plain", "text": first }),
          json!({ "uri": URI, "mimeType": "text/plain", "text": second }),
        ],
      ),
  );
  let (registry, workspace) = project("mcp-resource-multipart-default", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  // No selector: the default window covers every line the two parts spell, so
  // the one document reads whole.
  let (stream, _stop) = task(request(
    "m1",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": URI }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a multipart text resource must answer its first page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  assert!(harness.streams.scan().expect("the store scans").is_empty());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2);
  assert_eq!(read.page.total_lines, 1_000);
  let page = read.page.text.clone();
  assert_eq!(page.lines().count(), 1_000, "the whole document");
  assert!(!read.page.truncated);
  assert_eq!(read.page.next_selector, None);
  assert!(answer.facts.source_complete);
  assert_eq!(answer.facts.total_lines, 1_000);
}

#[tokio::test]
async fn a_binary_part_keeps_its_placeholder_beside_a_text_page() {
  const URI: &str = "file:///srv/mixed.txt";
  const BLOB: &str = "file:///srv/mixed.png";
  let text = (1..=400)
    .map(|line| format!("note line {line:03}"))
    .collect::<Vec<_>>()
    .join("\n");
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default()
      .listing(&[json!({ "uri": URI, "name": "mixed", "mimeType": "text/markdown" })])
      .reading_parts(
        URI,
        &[
          json!({ "uri": URI, "mimeType": "text/markdown", "text": text }),
          json!({ "uri": BLOB, "mimeType": "image/png", "blob": "AAAABBBB" }),
        ],
      ),
  );
  let (registry, workspace) = project("mcp-resource-mixed", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  let (stream, _stop) = task(request(
    "m1",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": URI }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a mixed resource must answer its text page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2, "the binary part is named too");
  assert_eq!(read.contents[0].uri, URI);
  assert_eq!(read.contents[0].mime_type.as_deref(), Some("text/markdown"));
  assert_eq!(read.contents[1].uri, BLOB);
  assert_eq!(read.contents[1].mime_type.as_deref(), Some("image/png"));
  // The document is every text line, then the placeholder line the binary part
  // becomes: one page, in response order.
  assert_eq!(
    read.page.total_lines, 401,
    "400 text lines and one placeholder line"
  );
  assert!(read.page.text.contains("300:note line 300"));
  assert!(
    read
      .page
      .text
      .ends_with("[Binary content: image/png, 8 base64 chars]"),
    "the binary part is one placeholder line at its own position: {}",
    read.page.text
  );
  assert!(!read.page.truncated);
  assert_eq!(read.page.next_selector, None);
  assert_eq!(answer.facts.parts.len(), 2);
  assert_eq!(answer.facts.parts[0].kind, FactPartKind::Text);
  assert_eq!(answer.facts.parts[1].kind, FactPartKind::Resource);
  assert_eq!(answer.facts.parts[1].mime.as_deref(), Some("image/png"));
  assert_eq!(answer.facts.parts[1].bytes, 6);

  // A selector addresses the text of a mixed answer; the binary part stays a
  // named placeholder instead of blocking the page.
  let (stream, _stop) = task(request(
    "m2",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": ["2-2"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a mixed resource selector must page its text");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.page.text, "2:note line 002");
  assert_eq!(read.page.first_line, 2);
  assert_eq!(read.page.last_line, 2);
  assert!(read.page.truncated);
  assert_eq!(read.page.next_selector, Some(vec!["3-3".to_string()]));
}

#[tokio::test]
async fn a_selected_first_resource_listing_enumerates() {
  let harness = Harness::new();
  harness.server(
    "alpha",
    Fixture::default().listing(&[
      json!({ "uri": "file:///srv/README.md", "name": "readme", "mimeType": "text/markdown" }),
      json!({ "uri": "file:///srv/notes.txt", "name": "notes", "mimeType": "text/plain" }),
    ]),
  );
  let (registry, workspace) = project("mcp-resources-first", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  started(&registry, &runtime, &workspace.name).await;

  // The server was never listed, and a selector is no proof of a continuation.
  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RESOURCES,
    json!({
        "workspace": workspace.name,
        "servers": ["alpha"],
        "selector": ["folded:1-2"],
    }),
    5_000,
  ));
  let Terminal::Ok(value) = resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("a selected first listing enumerates");
  };
  let page: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
  assert!(page.servers[0].error.is_none());
  assert_eq!(page.servers[0].total, 2);
  assert!(
    page.servers[0].resources.is_empty(),
    "the window covers only the table header"
  );
  assert_eq!(page.page.first_line, 1);
  assert_eq!(
    page.page.next_selector,
    Some(vec!["folded:3-4".to_string()])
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
  let Terminal::Ok(value) = resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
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
  let Terminal::Err(error) = resource(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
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
  assert_eq!(
    ready[0].kind,
    sigil_protocol::frame::NOTIFY_MCP_CATALOG_CHANGED
  );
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
  let Terminal::Ok(value) = start(stream, Arc::clone(&registry), Arc::clone(&runtime)).await else {
    panic!("start must succeed");
  };
  let lifecycle: McpLifecycleResult =
    serde_json::from_value(value).expect("lifecycle result shape");
  assert_eq!(
    lifecycle.workspace.as_deref(),
    Some(workspace.name.as_str())
  );
  assert_eq!(lifecycle.servers[0].status, WorkspaceStatus::Running);

  let (stream, _stop) = task(request(
    "l1",
    METHOD_MCP_LIST,
    json!({ "workspace": workspace.name }),
    5_000,
  ));
  let Terminal::Ok(value) = list(stream, Arc::clone(&registry), Arc::clone(&runtime)).await else {
    panic!("list must succeed");
  };
  let listed: McpListResult = serde_json::from_value(value).expect("list result shape");
  assert_eq!(listed.servers[0].server, "alpha");
  assert_eq!(listed.servers[0].tools[0].name, "echo");

  let (stream, _stop) = task(request(
    "d1",
    METHOD_MCP_DESCRIBE,
    json!({ "workspace": workspace.name, "server": "alpha", "tool": "echo" }),
    5_000,
  ));
  let Terminal::Ok(value) = describe(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("describe must succeed");
  };
  assert_eq!(value["tool"]["name"], "echo");
  assert!(
    value["page"]["text"]
      .as_str()
      .unwrap_or_default()
      .contains("type Alpha_EchoArgs"),
    "the node pages the schema-ts document: {}",
    value["page"]["text"]
  );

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

  // A targeted reload replaces the selected connection even on the same file.
  let (stream, _stop) = task(request(
    "q1",
    METHOD_MCP_RELOAD,
    json!({ "workspace": workspace.name, "servers": ["alpha"] }),
    5_000,
  ));
  let Terminal::Ok(value) = reload(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("reload must succeed");
  };
  let reloaded: McpLifecycleResult = serde_json::from_value(value).expect("lifecycle result shape");
  assert_eq!(reloaded.servers[0].server, "alpha");
  assert_eq!(
    reloaded.servers[0].status,
    WorkspaceStatus::Running,
    "the selected server is running after the reload"
  );

  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RESTART,
    json!({ "workspace": workspace.name, "servers": ["alpha"] }),
    5_000,
  ));
  let Terminal::Ok(value) = restart(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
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
  let stopped: McpLifecycleResult = serde_json::from_value(value).expect("lifecycle result shape");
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
  assert_eq!(
    handle.calls(),
    1,
    "the call was accepted and reached upstream before the deadline"
  );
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
  assert_eq!(
    handle.calls(),
    1,
    "a withdrawn in-flight call had already reached the upstream"
  );
  eventually("the upstream to be told the call was cancelled", || {
    handle.cancelled() >= 1
  })
  .await;
}

#[tokio::test]
async fn a_withdrawn_call_before_dispatch_never_reaches_the_upstream() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (registry, workspace) = project("mcp-cancel-before-call", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start");

  let (stream, stop) = task(request(
    "c0",
    METHOD_MCP_CALL,
    call_params(&workspace.name, json!({})),
    5_000,
  ));
  stop.stop();
  let terminal = call(stream, registry, runtime, Arc::clone(&harness.streams)).await;
  let Terminal::Err(error) = terminal else {
    panic!("a withdrawn call must answer cancelled");
  };
  assert_eq!(error.code.as_str(), "cancelled");
  assert_eq!(
    handle.calls(),
    0,
    "a call withdrawn before dispatch must not reach the upstream"
  );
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
  let error = response_budget(&harness.streams, Some(1 << 30))
    .expect_err("a gigabyte budget cannot be stored");
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(
    error.data.as_ref().and_then(|data| data.get("reason")),
    Some(&json!("invalid_params"))
  );
}

#[tokio::test]
async fn an_invalid_inline_budget_is_refused_before_the_tool_runs() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (registry, workspace) = project("mcp-bad-budget", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start");

  let mut params = call_params(&workspace.name, json!({}));
  params["max_bytes"] = json!(1 << 30);
  let (stream, _stop) = task(request("c1", METHOD_MCP_CALL, params, 5_000));
  let terminal = call(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("an impossible budget must be refused");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(error.reason(), Some("invalid_params"));
  assert_eq!(
    handle.calls(),
    0,
    "a rejected request must not reach the upstream tool"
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
        "isError": true,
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
  assert_eq!(answer.value["isError"], true);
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
  for target in [None, Some("other")] {
    let foreign = match target {
      None => crate::stream::ResultOwner::node(None),
      Some(name) => crate::stream::ResultOwner::workspace(None, name, &workspace.root),
    }
    .key();
    assert!(harness.streams.resolve(Some(&foreign), &id).is_err());
  }
  let owner = crate::stream::ResultOwner::workspace(None, &workspace.name, &workspace.root).key();
  let key = harness
    .streams
    .resolve(Some(&owner), &id)
    .expect("the id resolves");
  let page = harness
    .streams
    .page(&key, &["-50".to_string()])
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
async fn an_answer_whose_storage_fails_after_the_tool_answered_is_gone_and_execution_completed() {
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture::default().answers(json!({
        "isError": true,
        "content": [{ "type": "text", "text": "x".repeat(10_000) }],
    })),
  );
  let (registry, workspace) = project("mcp-storage-failed", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start");

  let dir = crate::test_support::temp_dir("mcp-storage-failed");
  let streams =
    crate::stream::open_store(dir.clone(), result_core::Limits::default()).expect("stream store");
  std::fs::remove_dir_all(&dir).expect("remove the result directory");
  let mut params = call_params(&workspace.name, json!({}));
  params["max_bytes"] = json!(4_096);
  let (stream, _stop) = task(request("c1", METHOD_MCP_CALL, params, 5_000));
  let terminal = call(stream, registry, runtime, streams).await;
  let Terminal::Err(error) = terminal else {
    panic!("a storage failure after the answer must be reported");
  };
  assert_eq!(error.code.as_str(), "gone");
  assert_eq!(error.reason(), Some(REASON_RESULT_UNAVAILABLE));
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "result_unavailable");
  assert_eq!(data["execution_completed"], true);
  assert!(
    error.message.contains("do not repeat the tool call"),
    "the message must stop a replay: {}",
    error.message
  );
  assert_eq!(
    handle.calls(),
    1,
    "the upstream tool ran once and must not be replayed"
  );
}

#[tokio::test]
async fn a_call_program_is_the_raw_upstream_answer_before_storage_or_display() {
  let text = format!(
    "{}\n",
    (0..500)
      .map(|line| format!("row {line:04} payload ok"))
      .collect::<Vec<_>>()
      .join("\n")
  );
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture::default().echoing_arguments().answers(json!({
          "isError": true,
          "content": [
              { "type": "text", "text": text.clone() },
              { "type": "image", "data": "iVBORw0KGgoAAAANSUhEUg==", "mimeType": "image/png" },
          ],
        "structuredContent": {
            "cursor": "upstream-cursor-1",
            "target": "business-target",
            "selector": ["-200"],
            "uri": "file:///business/uri",
            "empty": null,
        },
        "x-native": { "uri": "file:///srv/x" },
    })),
  );
  let (registry, workspace) = project("mcp-program", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start");

  let args = json!({
      "target": "result",
      "selector": ["-200"],
      "uri": "file:///business/uri",
      "empty": null,
      "nested": { "empty": null },
  });
  let mut params = call_params(&workspace.name, args.clone());
  params["max_bytes"] = json!(4_096);
  params["program_bytes"] = json!(65_536);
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
  assert!(
    answer.id.is_some(),
    "the display answer crossed max_bytes and was stored"
  );
  let summary: McpSummary = serde_json::from_value(answer.value.clone()).expect("summary shape");
  assert_eq!(summary.is_error, Some(true));
  assert_eq!(
    handle.calls(),
    1,
    "program data comes from the same upstream execution, not a second call"
  );

  let program = serde_json::to_value(answer.program.as_ref().expect("program requested"))
    .expect("program shape");
  assert_eq!(program["status"], "complete");
  assert!(
    program.get("reason").is_none(),
    "complete has no reason field"
  );
  let raw = &program["value"];
  assert_eq!(raw["isError"], true);
  assert_eq!(raw["content"][0]["text"].as_str(), Some(text.as_str()));
  assert_eq!(raw["content"][1]["type"], "image");
  assert_eq!(
    raw["structuredContent"],
    json!({
        "cursor": "upstream-cursor-1",
        "target": "business-target",
        "selector": ["-200"],
        "uri": "file:///business/uri",
        "empty": null,
    }),
    "the program keeps the upstream business fields, nulls and cursor verbatim"
  );
  assert_eq!(raw["x-native"]["uri"], "file:///srv/x");
  assert_eq!(
    raw["echoedArguments"], args,
    "business arguments named target, selector and uri cross to the upstream unchanged"
  );
}

#[tokio::test]
async fn a_call_program_is_opt_in_and_bounds_oversize_without_touching_the_envelope() {
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture::default().echoing_arguments().answers_with_error(),
  );
  let (registry, workspace) = project("mcp-program-limit", &["alpha"]);
  let runtime = Arc::clone(&harness.runtime);
  runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start");

  let args = json!({
      "target": "result",
      "selector": ["-200"],
      "uri": "file:///x",
      "empty": null,
  });
  let plain = call_params(&workspace.name, args.clone());
  let (stream, _stop) = task(request("c1", METHOD_MCP_CALL, plain, 5_000));
  let Terminal::Ok(value) = call(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("ordinary call must succeed");
  };
  let ordinary: McpResult = serde_json::from_value(value.clone()).expect("answer shape");
  assert!(
    ordinary.program.is_none(),
    "an ordinary call carries no program data"
  );
  assert!(value.get("program").is_none());
  assert_eq!(ordinary.value["isError"], true);
  assert_eq!(ordinary.value["echoedArguments"], args);

  let mut bounded = call_params(&workspace.name, args.clone());
  bounded["program_bytes"] = json!(4_096);
  let (stream, _stop) = task(request("c2", METHOD_MCP_CALL, bounded, 5_000));
  let Terminal::Ok(value) = call(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("program call must succeed");
  };
  let complete: McpResult = serde_json::from_value(value).expect("answer shape");
  let program = serde_json::to_value(complete.program.as_ref().expect("program requested"))
    .expect("program shape");
  assert_eq!(program["status"], "complete");
  assert_eq!(
    complete.value, ordinary.value,
    "program data does not change the ordinary display answer"
  );
  assert_eq!(complete.id, ordinary.id);
  assert_eq!(complete.facts, ordinary.facts);

  for budget in [0u64, 8] {
    let mut params = call_params(&workspace.name, args.clone());
    params["program_bytes"] = json!(budget);
    let (stream, _stop) = task(request("c3", METHOD_MCP_CALL, params, 5_000));
    let Terminal::Ok(value) = call(
      stream,
      Arc::clone(&registry),
      Arc::clone(&runtime),
      Arc::clone(&harness.streams),
    )
    .await
    else {
      panic!("a limited program call still answers the call");
    };
    let answer: McpResult = serde_json::from_value(value).expect("answer shape");
    let program = serde_json::to_value(answer.program.as_ref().expect("program requested"))
      .expect("program shape");
    assert_eq!(
      program,
      json!({ "status": "limit", "reason": "program_bytes" }),
      "budget {budget} cannot hold the JSON answer"
    );
    assert!(
      program.get("value").is_none(),
      "a limit never pretends to carry a value"
    );
    assert_eq!(
      answer.value["isError"], true,
      "the envelope keeps its own trusted isError answer when program is limited"
    );
  }
  assert_eq!(
    handle.calls(),
    4,
    "one upstream call per request, never an extra program call"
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

  let owner = crate::stream::ResultOwner::workspace(None, &workspace.name, &workspace.root).key();
  let key = harness
    .streams
    .resolve(Some(&owner), &id)
    .expect("the id resolves");
  let path = harness.streams.storage().path(&key);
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

/// A small caller budget is an answer, not a cancel: the reconcile it accepted
/// still runs and the server comes up afterwards.
#[tokio::test]
async fn a_reload_budget_that_expires_reports_the_reason_and_the_work_continues() {
  let harness = Harness::new();
  let handle = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_millis(400)),
  );
  let (registry, workspace) = project("mcp-reload-timeout", &[]);
  std::fs::write(
    workspace.root.join(".mcp.json"),
    json!({ "mcpServers": { "slow": { "command": "slow" } } }).to_string(),
  )
  .expect("write mcp config");

  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RELOAD,
    json!({ "workspace": workspace.name, "timeout_ms": 30 }),
    5_000,
  ));
  let terminal = reload(stream, Arc::clone(&registry), Arc::clone(&harness.runtime)).await;
  let Terminal::Err(error) = terminal else {
    panic!("a short caller budget must time out");
  };
  assert_eq!(error.code.as_str(), "timeout");
  assert_eq!(error.reason(), Some(REASON_MCP_RELOAD_IN_PROGRESS));
  let data = error.data.expect("structured data");
  assert_eq!(data["workspace"], workspace.name);
  assert_eq!(
    data["target"],
    format!("ws:{}", workspace.name),
    "the flat target names the workspace scope"
  );
  assert_eq!(
    data["timeout"], 30,
    "the wait budget is the caller's own number, not the transport deadline"
  );
  assert!(
    data.get("timeout_ms").is_none(),
    "one timeout field, named like the host plane's: {data}"
  );
  assert!(
    data.get("server").is_none() && data.get("servers").is_none(),
    "an unselected reload names no server: {data}"
  );

  eventually("the accepted reload starts the server", || {
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "slow")
      == WorkspaceStatus::Running
  })
  .await;
  assert_eq!(
    handle.initializes(),
    1,
    "the accepted start was not cancelled"
  );
}

/// Ordinary start latency under a caller that can wait is a successful answer,
/// never a spurious `reload_in_progress`.
#[tokio::test]
async fn a_reload_with_a_waiting_caller_answers_each_server_state() {
  let harness = Harness::new();
  let slow = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_millis(150)),
  );
  let quick = harness.server("quick", Fixture::default());
  let (registry, workspace) = project("mcp-reload-waited", &[]);
  std::fs::write(
    workspace.root.join(".mcp.json"),
    json!({ "mcpServers": { "slow": { "command": "slow" } } }).to_string(),
  )
  .expect("write mcp config");

  // Start the configured server by reconciling it in, then add a second one.
  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RELOAD,
    json!({ "workspace": workspace.name }),
    5_000,
  ));
  let Terminal::Ok(value) =
    reload(stream, Arc::clone(&registry), Arc::clone(&harness.runtime)).await
  else {
    panic!("the first reconcile must succeed");
  };
  let first: McpLifecycleResult = serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(first.servers[0].server, "slow");
  assert_eq!(first.servers[0].status, WorkspaceStatus::Running);
  assert_eq!(slow.initializes(), 1);

  std::fs::write(
    workspace.root.join(".mcp.json"),
    json!({ "mcpServers": {
        "slow": { "command": "slow" },
        "quick": { "command": "quick" },
    } })
    .to_string(),
  )
  .expect("write mcp config");

  let (stream, _stop) = task(request(
    "r2",
    METHOD_MCP_RELOAD,
    json!({ "workspace": workspace.name }),
    5_000,
  ));
  let Terminal::Ok(value) =
    reload(stream, Arc::clone(&registry), Arc::clone(&harness.runtime)).await
  else {
    panic!("the second reconcile must succeed");
  };
  let second: McpLifecycleResult = serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(
    second
      .servers
      .iter()
      .map(|state| (state.server.as_str(), state.status))
      .collect::<Vec<_>>(),
    [
      ("quick", WorkspaceStatus::Running),
      ("slow", WorkspaceStatus::Running),
    ],
    "the answer is in configured (name-ordered) order, regardless of handshake latency"
  );
  assert_eq!(
    slow.initializes(),
    2,
    "the unchanged server was also replaced"
  );
  assert_eq!(quick.initializes(), 1);
}

#[tokio::test]
async fn a_node_scope_starts_and_answers_without_any_workspace() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::tools(&["echo"]));
  let (registry, node) =
    crate::workspace::mcp::test_server::node_project("mcp-node-start", &["alpha"]);
  assert!(
    registry.list().workspaces.is_empty(),
    "the node scope is configured without opening anything"
  );
  assert_eq!(node.scope, McpScope::Node);
  assert_eq!(node.registration, 0);

  // `mcp.start` with no workspace selects the node-resident scope.
  let (stream, _stop) = task(request("s1", METHOD_MCP_START, json!({}), 5_000));
  let Terminal::Ok(value) =
    start(stream, Arc::clone(&registry), Arc::clone(&harness.runtime)).await
  else {
    panic!("a node start must succeed");
  };
  let lifecycle: McpLifecycleResult = serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(
    lifecycle.workspace, None,
    "a node answer names no workspace"
  );
  assert_eq!(lifecycle.servers[0].server, "alpha");
  assert_eq!(lifecycle.servers[0].status, WorkspaceStatus::Running);
  assert_eq!(handle.open(), 1);

  // `mcp.list` with no workspace enumerates it through the same runtime.
  let (stream, _stop) = task(request("l1", METHOD_MCP_LIST, json!({}), 5_000));
  let Terminal::Ok(value) = list(stream, Arc::clone(&registry), Arc::clone(&harness.runtime)).await
  else {
    panic!("a node list must succeed");
  };
  let listed: McpListResult = serde_json::from_value(value).expect("list shape");
  assert_eq!(listed.workspace, None);
  assert_eq!(listed.servers[0].server, "alpha");
  assert_eq!(listed.servers[0].tools[0].name, "echo");

  // And a call with no workspace runs the tool.
  let (stream, _stop) = task(request(
    "c1",
    METHOD_MCP_CALL,
    json!({ "server": "alpha", "tool": "echo", "arguments": {} }),
    5_000,
  ));
  let Terminal::Ok(_) = super::call(
    stream,
    Arc::clone(&registry),
    Arc::clone(&harness.runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a node call must succeed");
  };
  assert_eq!(handle.calls(), 1);
}

#[tokio::test]
async fn node_servers_are_never_reclaimed() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::tools(&["echo"]));
  let (registry, node) =
    crate::workspace::mcp::test_server::node_project("mcp-node-ttl", &["alpha"]);
  let servers: Vec<&McpServer> = node.servers.iter().collect();
  harness
    .runtime
    .start(&node, &servers)
    .await
    .expect("a node server starts");
  assert_eq!(handle.open(), 1);

  // Past any idle threshold the workspace scope would use, the node scope is
  // still running and produces no `mcp_idle_stopped`.
  tokio::time::sleep(Duration::from_millis(10)).await;
  let stopped = harness.runtime.reclaim(Duration::from_millis(1)).await;
  assert!(stopped.is_empty(), "the node scope has no idle policy");
  assert_eq!(handle.open(), 1);
  assert!(harness.runtime.list(&node, &servers, None).await.is_ok());
  assert!(
    registry.list().workspaces.is_empty(),
    "reclamation never needed a workspace"
  );
}

#[tokio::test]
async fn closing_a_workspace_leaves_the_node_scope_running() {
  let harness = Harness::new();
  let node_handle = harness.server("resident", Fixture::tools(&["echo"]));
  let workspace_handle = harness.server("member", Fixture::default());

  let dir = crate::test_support::temp_dir("mcp-node-and-workspace");
  std::fs::write(
    dir.join(".mcp.json"),
    json!({ "mcpServers": { "member": { "command": "member" } } }).to_string(),
  )
  .expect("write workspace mcp config");
  let node_path = dir.join("weaved.toml");
  crate::workspace::mcp::test_server::write_node_servers(&node_path, &["resident"]);
  let node_servers =
    crate::config::Config::node_mcp_from_file(&node_path).expect("node server table");
  let registry = Arc::new(Registry::with_node_mcp(
    crate::config::EnvironmentConfig::default(),
    Some(node_path),
    node_servers,
  ));
  let info = registry
    .open(&crate::workspace::WorkspaceOpenParams {
      path: dir.to_string_lossy().into_owned(),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open the project");
  assert_eq!(
    info
      .mcp
      .iter()
      .map(|service| service.server.as_str())
      .collect::<Vec<_>>(),
    ["member"],
    "the workspace record lists only its own servers, never the node's"
  );
  let workspace = registry.mcp(&info.name).expect("workspace scope");
  let node = registry.node_mcp();

  harness
    .runtime
    .start(&node, &node.servers.iter().collect::<Vec<_>>())
    .await
    .expect("node starts");
  harness
    .runtime
    .start(&workspace, &workspace.servers.iter().collect::<Vec<_>>())
    .await
    .expect("workspace starts");
  assert_eq!(node_handle.open(), 1);
  assert_eq!(workspace_handle.open(), 1);

  let report = harness
    .runtime
    .begin_close(&workspace)
    .join()
    .await
    .expect("the workspace close settles");
  assert!(report.complete);
  assert_eq!(workspace_handle.open(), 0, "the workspace server ended");
  assert_eq!(node_handle.open(), 1, "the node server is untouched");
  assert_eq!(
    harness
      .runtime
      .status(&node.name, node.registration, "resident"),
    WorkspaceStatus::Stopped,
    "the workspace-name status lookup does not see the node scope"
  );
  assert!(
    harness
      .runtime
      .list(&node, &node.servers.iter().collect::<Vec<_>>(), None)
      .await
      .is_ok(),
    "the node scope still answers after the workspace closed"
  );
}

/// A caller that withdraws while the configuration is being read must not leave
/// a committed table with no accepted reconcile: commit and acceptance are one
/// blocking transaction.
#[tokio::test]
async fn a_withdrawn_reload_still_accepts_and_runs_its_reconcile() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let (registry, workspace) = project("mcp-reload-withdrawn", &[]);
  std::fs::write(
    workspace.root.join(".mcp.json"),
    json!({ "mcpServers": { "alpha": { "command": "alpha" } } }).to_string(),
  )
  .expect("write mcp config");
  let params = McpReloadParams {
    workspace: Some("proj".to_string()),
    servers: None,
    timeout_ms: None,
  };

  {
    let mut accepting = std::pin::pin!(accept(params, registry.clone(), harness.runtime.clone()));
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    // One poll hands the transaction to the blocking pool; from there the caller's
    // own future can disappear without taking it along.
    let _submitted = accepting.as_mut().poll(&mut context);
  }
  // The caller leaves; the transaction still commits and accepts.

  eventually("the withdrawn reload's start begins", || {
    alpha.initializes() == 1
  })
  .await;
  eventually("the withdrawn reload's process runs", || alpha.open() == 1).await;
  assert_eq!(
    registry.mcp("proj").expect("mcp").servers[0].name,
    "alpha",
    "the configuration the withdrawn reload read is the one applied"
  );
}

#[tokio::test]
async fn a_node_reload_adds_changes_removes_and_disables_servers() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let beta = harness.server("beta", Fixture::default());
  let (registry, node) =
    crate::workspace::mcp::test_server::node_project("mcp-node-reload", &["alpha"]);
  let path = registry.node_mcp().root.join("weaved.toml");
  let _ = &node;

  // Start the configured server, which is the state a reload compares against.
  harness
    .runtime
    .start(&node, &node.servers.iter().collect::<Vec<_>>())
    .await
    .expect("node starts");
  assert_eq!(alpha.open(), 1);

  // Added: a name the previous table did not declare starts.
  crate::workspace::mcp::test_server::write_node_servers(&path, &["alpha", "beta"]);
  let previous = registry.node_mcp();
  let current = reload_node(&registry);
  let jobs = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &current, None)
    .expect("the reconcile is accepted");
  // A second caller joins the same accepted jobs instead of starting twice.
  let joined = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &current, None)
    .expect("the second caller joins");
  assert!(
    jobs
      .iter()
      .zip(&joined)
      .all(|(first, second)| Arc::ptr_eq(first, second)),
    "one accepted reload per scope and server"
  );
  for job in jobs {
    job.wait(Duration::from_secs(5)).await.expect("settles");
  }
  assert_eq!(
    alpha.initializes(),
    2,
    "joined callers restart an unchanged node server exactly once"
  );
  assert_eq!(beta.open(), 1);

  // Changed: the same name with a different entry restarts.
  crate::workspace::mcp::test_server::write_node_entries(
    &path,
    json!({
        "alpha": { "command": "alpha", "env": { "ONLY_NODE": "1" } },
        "beta": { "command": "beta" },
    }),
  );
  let previous = registry.node_mcp();
  let current = reload_node(&registry);
  let jobs = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &current, None)
    .expect("the change is accepted");
  let states: Vec<_> = {
    let mut states = Vec::new();
    for job in jobs {
      states.push(job.wait(Duration::from_secs(5)).await.expect("settles"));
    }
    states
  };
  assert_eq!(states[0].server, "alpha");
  assert_eq!(states[0].status, WorkspaceStatus::Running);
  assert_eq!(alpha.initializes(), 3, "a changed entry restarted");
  assert_eq!(beta.initializes(), 2, "the omitted selection includes beta");

  // Removed and disabled: both end gracefully and report stopped.
  crate::workspace::mcp::test_server::write_node_entries(
    &path,
    json!({ "alpha": { "command": "alpha", "enabled": false } }),
  );
  let previous = registry.node_mcp();
  let current = reload_node(&registry);
  let jobs = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &current, None)
    .expect("the removals are accepted");
  for job in jobs {
    let state = job.wait(Duration::from_secs(5)).await.expect("settles");
    assert_eq!(state.status, WorkspaceStatus::Stopped, "{}", state.server);
  }
  assert_eq!(alpha.open(), 0, "the disabled entry ended");
  assert_eq!(beta.open(), 0, "the removed entry ended");
}

#[tokio::test]
async fn a_node_reload_reports_an_invalid_table_without_touching_running_servers() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let (registry, node) =
    crate::workspace::mcp::test_server::node_project("mcp-node-invalid", &["alpha"]);
  let path = registry.node_mcp().root.join("weaved.toml");
  harness
    .runtime
    .start(&node, &node.servers.iter().collect::<Vec<_>>())
    .await
    .expect("node starts");
  assert_eq!(alpha.open(), 1);

  std::fs::write(&path, "[mcp.servers.alpha]\ncommand = \"\"\n").expect("write broken node config");
  let error = registry
    .prepare_node_mcp_reload()
    .expect_err("an empty command is not a server");
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::REASON_CONFIG_INVALID),
    "the family's own configuration error"
  );
  assert!(
    error.message.contains("alpha"),
    "the refusal names the entry: {}",
    error.message
  );
  assert!(registry.node_mcp().servers[0].command == "alpha");
  assert_eq!(alpha.open(), 1, "nothing was stopped by a failed re-read");
}

#[tokio::test]
async fn a_node_reload_timeout_names_the_node_scope_and_the_work_continues() {
  let harness = Harness::new();
  let slow = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_millis(250)),
  );
  let (registry, _node) =
    crate::workspace::mcp::test_server::node_project("mcp-node-reload-timeout", &[]);
  let path = registry.node_mcp().root.join("weaved.toml");
  // A new server appears only now, so the reload has something to start.
  crate::workspace::mcp::test_server::write_node_servers(&path, &["slow"]);

  let (stream, _stop) = task(request("r1", METHOD_MCP_RELOAD, json!({}), 20));
  let Terminal::Err(error) =
    reload(stream, Arc::clone(&registry), Arc::clone(&harness.runtime)).await
  else {
    panic!("a slow node reload must time out for its caller");
  };
  assert_eq!(error.code.as_str(), "timeout");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "mcp_reload_in_progress");
  assert_eq!(
    data["target"], "node",
    "the node scope has no name to spell"
  );
  assert_eq!(
    data["timeout"], 20,
    "a caller that sends no budget spends the request deadline"
  );
  assert_eq!(data["scope"], "node");
  assert!(
    data.get("workspace").is_none(),
    "a node answer names no workspace: {data}"
  );
  assert!(
    data.get("timeout_ms").is_none(),
    "one timeout field, named like the host plane's: {data}"
  );

  // The accepted reconcile continues and the server does come up.
  eventually("the accepted node reload finishes", || slow.open() == 1).await;
}

/// The timeout payload is one shape on both planes: the reason, the flat
/// target, the caller's budget, and the selection when it names servers.
#[test]
fn a_reload_timeout_names_its_target_and_selection() {
  let workspace = reload_in_progress(
    &McpReloadParams {
      workspace: Some("proj".to_string()),
      servers: Some(vec!["alpha".to_string()]),
      timeout_ms: Some(250),
    },
    Duration::from_millis(250),
  );
  assert_eq!(workspace.code.as_str(), "timeout");
  assert_eq!(
    workspace.data.expect("structured data"),
    json!({
        "reason": REASON_MCP_RELOAD_IN_PROGRESS,
        "target": "ws:proj",
        "timeout": 250,
        "workspace": "proj",
        "server": "alpha",
    })
  );

  // A multi-server selection keeps the list: one `server` field cannot name it.
  let node = reload_in_progress(
    &McpReloadParams {
      workspace: None,
      servers: Some(vec!["alpha".to_string(), "beta".to_string()]),
      timeout_ms: None,
    },
    Duration::from_millis(40),
  );
  assert_eq!(node.code.as_str(), "timeout");
  assert_eq!(
    node.data.expect("structured data"),
    json!({
        "reason": REASON_MCP_RELOAD_IN_PROGRESS,
        "target": "node",
        "timeout": 40,
        "scope": "node",
        "servers": ["alpha", "beta"],
    })
  );
}
