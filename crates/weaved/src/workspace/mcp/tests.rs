use serde_json::Value;
use sigil_protocol::error::ErrorCode;
use sigil_protocol::frame::Request;
use sigil_protocol::rpc::mcp::{McpResourceResult, McpResourcesResult, McpResult, McpSummary};
use sigil_protocol::rpc::methods::{
  METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESOURCE, METHOD_MCP_RESOURCES,
  METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP,
};
use sigil_protocol::rpc::result::FactPartKind;
use sigil_protocol::rpc::shared::REASON_SELECTOR_UNSUPPORTED;
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use tokio::sync::mpsc;

use super::*;
use crate::exec::StopSignal;
use crate::test_support::request;
use crate::workspace::mcp::test_server::{Fixture, Harness, eventually, project};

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
  assert_eq!(alpha.resources[0]["uri"], TEXT);
  assert_eq!(alpha.resources[0]["name"], "readme");
  // Templates describe the URI space and are listed once, on the first page.
  assert_eq!(alpha.templates.len(), 1);
  assert_eq!(alpha.templates[0]["name"], "doc");
  assert_eq!(alpha.total, 3);
  assert!(!alpha.truncated);
  assert_eq!(alpha.next_selector, None);

  let (stream, _stop) = task(request(
    "r2",
    METHOD_MCP_RESOURCES,
    json!({ "workspace": workspace.name, "servers": ["alpha"], "selector": ["2-2"] }),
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
    "templates are not re-listed for a later page"
  );
  assert_eq!(second.servers[0].next_selector, None);
  let beta = &page.servers[1];
  assert_eq!(beta.server, "beta");
  assert!(
    beta.error.is_none(),
    "declared and empty is not unsupported"
  );
  assert!(beta.resources.is_empty());
  assert_eq!(beta.next_selector, None);

  // A list_changed invalidates the complete snapshot; an old continuation
  // selector must ask for a fresh list instead of re-enumerating silently.
  alpha_handle.resources_changed();
  tokio::time::sleep(Duration::from_millis(400)).await;
  let (stream, _stop) = task(request(
    "r3",
    METHOD_MCP_RESOURCES,
    json!({ "workspace": workspace.name, "servers": ["alpha"], "selector": ["2-2"] }),
    5_000,
  ));
  let Terminal::Ok(value) = resources(stream, Arc::clone(&registry), Arc::clone(&runtime)).await
  else {
    panic!("an invalidated snapshot must answer per server");
  };
  let blocked: McpResourcesResult = serde_json::from_value(value).expect("resources shape");
  assert_eq!(
    blocked.servers[0]
      .error
      .as_ref()
      .and_then(|error| error.reason()),
    Some(REASON_MCP_NOT_LISTED)
  );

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
  assert_eq!(read.contents[0].text.as_deref(), Some("1:# Docs"));
  assert_eq!(read.first_line, Some(1));
  assert_eq!(read.last_line, Some(1));
  assert_eq!(read.total_lines, Some(1));
  assert!(!read.truncated);
  assert_eq!(read.next_selector, None);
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
  let Terminal::Ok(value) = resource(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a raw text resource must succeed");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents[0].text.as_deref(), Some("# Docs"));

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
  let Terminal::Ok(value) = resource(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a ranged text resource must succeed");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents[0].text.as_deref(), Some("2:note two"));
  assert_eq!(read.first_line, Some(2));
  assert_eq!(read.last_line, Some(2));
  assert_eq!(read.total_lines, Some(2));
  assert!(!read.truncated);
  assert_eq!(read.next_selector, None);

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
  let Terminal::Err(error) = resource(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a binary resource has no text lines to select");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some(REASON_SELECTOR_UNSUPPORTED));
}

#[tokio::test]
async fn a_text_resource_default_window_offers_a_continuation() {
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

  let (stream, _stop) = task(request(
    "r1",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": URI }),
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
    panic!("a text resource must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.total_lines, Some(301));
  assert_eq!(read.last_line, Some(300));
  assert!(read.truncated);
  assert_eq!(read.next_selector, Some(vec!["301-301".to_string()]));
  assert!(
    read.contents[0]
      .text
      .as_deref()
      .unwrap_or_default()
      .contains("300:")
  );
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
        "max_bytes": 4_096,
    }),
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
  assert_eq!(read.first_line, Some(1));
  assert_eq!(read.total_lines, Some(LINES as u64));
  assert!(read.truncated, "the page stopped at its byte budget");
  let last = read.last_line.expect("the page returned lines");
  assert!(last < LINES as u64, "the page left text unread");
  let next = read
    .next_selector
    .clone()
    .expect("the page names what to read next");
  assert_eq!(next, vec![format!("{}-{}", last + 1, LINES)]);
  let page = read.contents[0].text.clone().unwrap_or_default();
  assert!(
    page.len() <= 4_096,
    "the page stayed inside the caller's budget: {} bytes",
    page.len()
  );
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
        "max_bytes": 4_096,
    }),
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
    panic!("a continuation page must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  assert!(
    harness.streams.scan().expect("the store scans").is_empty(),
    "a continuation page writes no result either"
  );
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.first_line, Some(last + 1));
  let page = read.contents[0].text.clone().unwrap_or_default();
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
        "max_bytes": 4_096,
    }),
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
  assert_eq!(
    read.contents[1].text.as_deref(),
    Some(""),
    "a later text part is named, not repeated, in the page"
  );
  assert_eq!(read.total_lines, Some(200));
  assert!(read.truncated);
  let last = read.last_line.expect("the page returned lines");
  assert!(last < 200, "the page left text unread");
  let page = read.contents[0].text.clone().unwrap_or_default();
  assert!(
    page.len() <= 4_096,
    "the page stayed inside the caller's budget: {} bytes",
    page.len()
  );
  assert!(!page.contains("200:part two"));
  let next = read
    .next_selector
    .clone()
    .expect("the page names what to read next");
  assert_eq!(next, vec![format!("{}-200", last + 1)]);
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
  assert!(!answer.facts.source_complete, "text remains unread");
  assert_eq!(answer.facts.total_lines, 200);
  assert_eq!(
    answer.facts.bytes_seen,
    (first.len() + second.len()) as u64,
    "the text the server sent"
  );
  assert_eq!(answer.facts.bytes_kept, page.len() as u64);

  // The continuation crosses the part boundary: part one ends at line 100 and
  // part two begins at line 101 in the same document.
  let (stream, _stop) = task(request(
    "m2",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": next,
        "max_bytes": 8_192,
    }),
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
    panic!("a multipart continuation must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.first_line, Some(last + 1));
  assert_eq!(read.last_line, Some(200));
  assert!(!read.truncated);
  assert_eq!(read.next_selector, None);
  let page = read.contents[0].text.clone().unwrap_or_default();
  assert!(page.contains("100:part one line 100"));
  assert!(page.contains("101:part two line 101"));
  assert!(answer.facts.source_complete);
}

#[tokio::test]
async fn a_multipart_text_page_stays_inside_an_explicit_budget() {
  const URI: &str = "file:///srv/wide.txt";
  // Two parts of one 4 KiB line each: a page cannot take both, and neither part
  // may be returned whole just because it arrived beside another.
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
        "max_bytes": 4_096,
    }),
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
    panic!("an oversized multipart resource must answer a bounded page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  assert!(harness.streams.scan().expect("the store scans").is_empty());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2);
  let page = read.contents[0].text.clone().unwrap_or_default();
  assert!(
    page.len() <= 4_096,
    "the page stayed inside the caller's budget: {} bytes",
    page.len()
  );
  assert!(page.starts_with("1:"));
  assert!(
    page.chars().filter(|character| *character == 'a').count() > 3_000,
    "the page carries the first part's bytes"
  );
  assert!(!page.contains('b'), "the second part is not in this page");
  assert_eq!(read.total_lines, Some(2));
  assert!(read.truncated);
  assert_eq!(read.next_selector, Some(vec!["2-2".to_string()]));
  assert!(!answer.facts.source_complete);
  assert_eq!(answer.facts.bytes_seen, (4_096 + 4_096) as u64);
  assert_eq!(answer.facts.bytes_kept, page.len() as u64);

  // The continuation selector that used to be rejected reads the second part.
  let (stream, _stop) = task(request(
    "m2",
    METHOD_MCP_RESOURCE,
    json!({
        "workspace": workspace.name,
        "server": "alpha",
        "uri": URI,
        "selector": ["2-2"],
        "max_bytes": 4_096,
    }),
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
    panic!("a multipart selector must page the second part");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  let page = read.contents[0].text.clone().unwrap_or_default();
  assert!(page.len() <= 4_096);
  assert!(page.starts_with("2:"));
  assert!(page.contains('b'), "the second part's bytes are paged");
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
  let Terminal::Ok(value) = resource(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a multipart text resource must answer");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(
    read.total_lines,
    Some(2),
    "the terminated parts spell two lines, not four"
  );
  assert_eq!(read.contents[0].text.as_deref(), Some("1:alpha\n2:beta"));
  assert!(!read.truncated);
  assert_eq!(read.next_selector, None);
  assert_eq!(answer.facts.bytes_seen, 11, "the parts' own text only");
  assert!(answer.facts.source_complete);
}

#[tokio::test]
async fn a_multipart_text_resource_pages_inside_the_default_budget() {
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

  // No `max_bytes`: the default page budget bounds the page even though the
  // answer arrives as two parts.
  let (stream, _stop) = task(request(
    "m1",
    METHOD_MCP_RESOURCE,
    json!({ "workspace": workspace.name, "server": "alpha", "uri": URI }),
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
    panic!("a multipart text resource must answer its first page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  assert!(harness.streams.scan().expect("the store scans").is_empty());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2);
  assert_eq!(read.total_lines, Some(1_000));
  let page = read.contents[0].text.clone().unwrap_or_default();
  assert!(
    page.len() <= 50 * 1024,
    "the default budget bounds the page: {} bytes",
    page.len()
  );
  assert!(read.truncated);
  assert_eq!(
    read.next_selector,
    Some(vec!["301-1000".to_string()]),
    "the default window and the rest of the document"
  );
  assert!(!answer.facts.source_complete);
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
  let Terminal::Ok(value) = resource(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a mixed resource must answer its text page");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents.len(), 2, "the binary part is named too");
  assert_eq!(read.contents[0].uri, URI);
  assert_eq!(read.contents[0].mime_type.as_deref(), Some("text/markdown"));
  assert!(
    read.contents[0]
      .text
      .as_deref()
      .unwrap_or_default()
      .contains("300:note line 300")
  );
  assert_eq!(read.contents[1].uri, BLOB);
  assert_eq!(read.contents[1].mime_type.as_deref(), Some("image/png"));
  assert_eq!(
    read.contents[1].text.as_deref(),
    Some("[Binary content: image/png, 8 base64 chars]"),
    "the binary part is never base64 in the answer"
  );
  assert_eq!(read.next_selector, Some(vec!["301-400".to_string()]));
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
  let Terminal::Ok(value) = resource(
    stream,
    Arc::clone(&registry),
    Arc::clone(&runtime),
    Arc::clone(&harness.streams),
  )
  .await
  else {
    panic!("a mixed resource selector must page its text");
  };
  let answer: McpResult = serde_json::from_value(value).expect("answer shape");
  assert!(answer.id.is_none());
  let read: McpResourceResult = serde_json::from_value(answer.value).expect("resource shape");
  assert_eq!(read.contents[0].text.as_deref(), Some("2:note line 002"));
  assert_eq!(read.first_line, Some(2));
  assert_eq!(read.last_line, Some(2));
  assert!(!read.truncated);
  assert_eq!(read.next_selector, None);
  assert_eq!(
    read.contents[1].text.as_deref(),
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
  assert_eq!(lifecycle.workspace, workspace.name);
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
    value["sdk"]
      .as_str()
      .unwrap_or_default()
      .contains("type Alpha_EchoArgs")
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
  let key = harness.streams.resolve(None, &id).expect("the id resolves");
  let page = harness
    .streams
    .page(&key, &["-50".to_string()], 65_536)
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

  let key = harness.streams.resolve(None, &id).expect("the id resolves");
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
