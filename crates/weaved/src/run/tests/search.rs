use std::path::Path;

use super::*;
use crate::fs::path;

/// The served matching lines of a `content` answer.
fn lines(result: &SearchGrepResult) -> &[sigil_protocol::rpc::search::SearchLineMatch] {
  match &result.rows {
    sigil_protocol::rpc::search::SearchGrepRows::Content { matches } => matches,
    sigil_protocol::rpc::search::SearchGrepRows::Count { .. } => panic!("a content document"),
  }
}

/// The served per-file counts of a `count` answer.
fn counts(result: &SearchGrepResult) -> &[sigil_protocol::rpc::search::SearchFileCount] {
  match &result.rows {
    sigil_protocol::rpc::search::SearchGrepRows::Count { counts } => counts,
    sigil_protocol::rpc::search::SearchGrepRows::Content { .. } => panic!("a count document"),
  }
}

/// The `search.*` pair over a real socket: an absolute root and a
/// workspace-relative one, the same filters `fs.*` applies, the basename rule,
/// the bounded scan, both grep documents, and a closed workspace.
#[tokio::test]
async fn searches_walk_a_real_tree_for_both_roots_and_budgets() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let parent = temp_dir("wire-search");
  let root = parent.join("proj");
  let fixtures: [(&str, &[u8]); 7] = [
    ("a.rs", b"fn a() {}\n"),
    ("src/c.rs", b"fn c() {}\n"),
    ("src/deep/d.rs", b"fn d() {}\n"),
    (".hidden/h.rs", b"fn h() {}\n"),
    ("ignored/i.rs", b"fn i() {}\n"),
    ("crlf.txt", b"one\r\nfn two\r\n"),
    ("binary.dat", b"\x00\x00fn bin\n"),
  ];
  for (relative, bytes) in fixtures {
    let path = root.join(relative);
    std::fs::create_dir_all(path.parent().expect("parent")).expect("create dir");
    std::fs::write(&path, bytes).expect("write fixture file");
  }
  std::fs::write(root.join(".gitignore"), "ignored/\n").expect("write ignore file");

  let canonical = std::fs::canonicalize(&root).expect("canonical root");
  let served = path::display(&canonical);
  let name = canonical
    .file_name()
    .expect("basename")
    .to_string_lossy()
    .into_owned();
  let crlf = path::display(&canonical.join("crlf.txt"));
  let config = config_for(address);

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    let relative = |shown: &str| {
      Path::new(shown)
        .strip_prefix(&served)
        .unwrap_or_else(|_| panic!("{shown} must be below {served}"))
        .to_str()
        .expect("UTF-8 fixture name")
        .replace(std::path::MAIN_SEPARATOR, "/")
    };
    let src_c = format!("src{}c.rs", std::path::MAIN_SEPARATOR);
    let src_deep_d = ["src", "deep", "d.rs"].join(std::path::MAIN_SEPARATOR_STR);

    let opened = workspace_call(
      &mut socket,
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": served }),
    )
    .await
    .expect("opening the tree must succeed");
    assert_eq!(opened.name, name);

    // An absolute root is answered in absolute paths: hidden and ignored entries
    // are pruned, and `*.rs` reaches every depth because it names no directory.
    let glob: SearchGlobResult = decoded_call(
      &mut socket,
      "g1",
      METHOD_SEARCH_GLOB,
      serde_json::json!({ "path": served, "pattern": "*.rs" }),
    )
    .await
    .expect("an absolute glob must succeed");
    assert_eq!(glob.path, served);
    assert_eq!(glob.total, 3);
    assert!(!glob.page.truncated);
    assert_eq!(
      glob
        .matches
        .iter()
        .map(|entry| relative(&entry.path))
        .collect::<Vec<_>>(),
      ["a.rs", "src/c.rs", "src/deep/d.rs"],
      "hidden and ignored entries must not be visited"
    );
    // The document names every match in code-point order behind a table header.
    assert_eq!(
      glob.page.text.lines().take(2).collect::<Vec<_>>(),
      ["1:| Path | Kind |", "2:| --- | --- |"]
    );
    assert_eq!(glob.page.total_lines, 5);
    assert_eq!(
      glob.workspace.as_deref(),
      Some(name.as_str()),
      "an absolute search of an open root is associated with it"
    );

    // The same tree through the workspace, scoped by a directory pattern. Every
    // path is relative to the *workspace* root, not to the searched subdirectory,
    // so a result can be copied straight back into `read`.
    let scoped: SearchGlobResult = decoded_call(
      &mut socket,
      "g2",
      METHOD_SEARCH_GLOB,
      serde_json::json!({
          "path": "src",
          "pattern": "**/*.rs",
          "workspace": name,
      }),
    )
    .await
    .expect("a workspace-relative glob must succeed");
    assert_eq!(
      scoped.path, "src",
      "a workspace call answers the root relative to the workspace"
    );
    assert_eq!(
      scoped
        .matches
        .iter()
        .map(|entry| entry.path.as_str())
        .collect::<Vec<_>>(),
      [src_c.as_str(), src_deep_d.as_str()]
    );
    assert_eq!(scoped.workspace.as_deref(), Some(name.as_str()));

    // The workspace root itself is `.`, which resolves back to the root.
    let at_root: SearchGlobResult = decoded_call(
      &mut socket,
      "g2b",
      METHOD_SEARCH_GLOB,
      serde_json::json!({
          "path": ".",
          "pattern": "crlf.txt",
          "workspace": name,
      }),
    )
    .await
    .expect("a workspace-root glob must succeed");
    assert_eq!(at_root.path, ".");
    assert_eq!(
      at_root
        .matches
        .iter()
        .map(|entry| entry.path.clone())
        .collect::<Vec<_>>(),
      ["crlf.txt"]
    );

    // An explicit scan bound keeps the first matches in walk order.
    let limited: SearchGlobResult = decoded_call(
      &mut socket,
      "g3",
      METHOD_SEARCH_GLOB,
      serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 1 }),
    )
    .await
    .expect("a limited glob must succeed");
    assert_eq!(limited.matches.len(), 1);
    assert_eq!(limited.total, 1, "the bound is the whole document");

    // Every matching line, ordered by path and line: the CRLF file's `\r`
    // is not part of the text and the binary file is not read at all.
    let grep: SearchGrepResult = decoded_call(
      &mut socket,
      "p1",
      METHOD_SEARCH_GREP,
      serde_json::json!({ "path": served, "pattern": "fn" }),
    )
    .await
    .expect("an absolute grep must succeed");
    assert_eq!(grep.path, served);
    assert_eq!(grep.total, 4);
    assert_eq!(
      lines(&grep)
        .iter()
        .map(|hit| (relative(&hit.path), hit.line, hit.text.clone()))
        .collect::<Vec<_>>(),
      [
        ("a.rs".to_string(), 1, "fn a() {}".to_string()),
        ("crlf.txt".to_string(), 2, "fn two".to_string()),
        ("src/c.rs".to_string(), 1, "fn c() {}".to_string()),
        ("src/deep/d.rs".to_string(), 1, "fn d() {}".to_string()),
      ]
    );

    // `include` is a positive root-relative glob filter.
    let narrowed: SearchGrepResult = decoded_call(
      &mut socket,
      "p2",
      METHOD_SEARCH_GREP,
      serde_json::json!({
          "path": ".",
          "pattern": "fn",
          "include": "*.txt",
          "workspace": name,
      }),
    )
    .await
    .expect("an include-filtered grep must succeed");
    assert_eq!(
      lines(&narrowed)
        .iter()
        .map(|hit| hit.path.clone())
        .collect::<Vec<_>>(),
      ["crlf.txt"]
    );

    // `mode: count` answers one row per file and the complete count of each,
    // keeping no line text on the node.
    let counted: SearchGrepResult = decoded_call(
      &mut socket,
      "p2b",
      METHOD_SEARCH_GREP,
      serde_json::json!({
          "path": ".",
          "pattern": "fn",
          "workspace": name,
          "mode": "count",
      }),
    )
    .await
    .expect("a count grep must succeed");
    assert_eq!(counted.path, ".");
    assert_eq!(counted.total, 4, "one row per file with a match");
    assert_eq!(
      counts(&counted)
        .iter()
        .map(|row| (row.path.as_str(), row.count))
        .collect::<Vec<_>>(),
      [
        ("a.rs", 1),
        ("crlf.txt", 1),
        (src_c.as_str(), 1),
        (src_deep_d.as_str(), 1),
      ]
    );
    assert_eq!(
      counted.page.text,
      format!("1:- a.rs: 1\n2:- crlf.txt: 1\n3:- {src_c}: 1\n4:- {src_deep_d}: 1")
    );

    // The default page is bounded by folded lines, and the continuation is the
    // same closed range over the same document.
    let first: SearchGrepResult = decoded_call(
      &mut socket,
      "p2c",
      METHOD_SEARCH_GREP,
      serde_json::json!({
          "path": ".",
          "pattern": "fn",
          "workspace": name,
          "selector": ["folded:1-2"],
      }),
    )
    .await
    .expect("a folded page must succeed");
    assert_eq!(lines(&first).len(), 2);
    assert_eq!(
      first.page.next_selector,
      Some(vec!["folded:3-4".to_string()])
    );
    let next: SearchGrepResult = decoded_call(
      &mut socket,
      "p2d",
      METHOD_SEARCH_GREP,
      serde_json::json!({
          "path": ".",
          "pattern": "fn",
          "workspace": name,
          "selector": ["folded:3-4"],
      }),
    )
    .await
    .expect("the continuation must succeed");
    assert_eq!(
      lines(&next)
        .iter()
        .map(|hit| hit.path.as_str())
        .collect::<Vec<_>>(),
      [src_c.as_str(), src_deep_d.as_str()]
    );
    assert_eq!(next.page.next_selector, None);
    // A page past the end is empty and still counts the whole document.
    let beyond: SearchGrepResult = decoded_call(
      &mut socket,
      "p2e",
      METHOD_SEARCH_GREP,
      serde_json::json!({
          "path": ".",
          "pattern": "fn",
          "workspace": name,
          "selector": ["folded:99-100"],
      }),
    )
    .await
    .expect("a page past the end must succeed");
    assert!(lines(&beyond).is_empty());
    assert_eq!(beyond.page.text, "");
    assert_eq!(beyond.page.total_lines, 4);
    assert_eq!(beyond.total, 4);

    // A single file is a root of its own, hidden or not.
    let single: SearchGrepResult = decoded_call(
      &mut socket,
      "p3",
      METHOD_SEARCH_GREP,
      serde_json::json!({ "path": crlf, "pattern": "two" }),
    )
    .await
    .expect("a single-file grep must succeed");
    assert_eq!(single.path, crlf);
    assert_eq!(lines(&single).len(), 1);
    assert_eq!(lines(&single)[0].line, 2);
    assert_eq!(lines(&single)[0].text, "fn two");
    assert_eq!(single.workspace.as_deref(), Some(name.as_str()));

    // A broken request is `bad_frame`, naming the field to fix.
    for (id, method, params, field) in [
      (
        "e1",
        METHOD_SEARCH_GLOB,
        serde_json::json!({ "path": served, "pattern": "" }),
        "pattern",
      ),
      (
        "e2",
        METHOD_SEARCH_GLOB,
        serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 0 }),
        "max_results",
      ),
      (
        "e3",
        METHOD_SEARCH_GLOB,
        serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 1_001 }),
        "max_results",
      ),
      (
        "e4",
        METHOD_SEARCH_GREP,
        serde_json::json!({ "path": served, "pattern": "(" }),
        "pattern",
      ),
      (
        "e5",
        METHOD_SEARCH_GREP,
        serde_json::json!({
            "path": served,
            "pattern": "fn",
            "include": "!*.rs",
        }),
        "include",
      ),
      (
        "e6",
        METHOD_SEARCH_GREP,
        serde_json::json!({
            "path": served,
            "pattern": "fn",
            "mode": "tally",
        }),
        "params",
      ),
    ] {
      let Response::Err { error, .. } = call(&mut socket, id, method, params).await else {
        panic!("{field}: a broken request must be refused");
      };
      assert_eq!(error.code.as_str(), "bad_frame", "{field}");
      assert_eq!(error.data.expect("structured data")["field"], field);
    }

    // A closed workspace no longer resolves a relative root, while the same
    // tree stays searchable by absolute path.
    workspace_call(
      &mut socket,
      "c1",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": name, "timeout_ms": 5_000 }),
    )
    .await
    .expect("close must succeed");
    let Response::Err { error, .. } = call(
      &mut socket,
      "g4",
      METHOD_SEARCH_GLOB,
      serde_json::json!({
          "path": "src",
          "pattern": "*.rs",
          "workspace": name,
      }),
    )
    .await
    else {
      panic!("a closed workspace must not resolve a search root");
    };
    assert_eq!(error.code.as_str(), "ws_unknown");

    let after: SearchGlobResult = decoded_call(
      &mut socket,
      "g5",
      METHOD_SEARCH_GLOB,
      serde_json::json!({ "path": served, "pattern": "*.rs" }),
    )
    .await
    .expect("the tree stays reachable by absolute path");
    assert_eq!(after.matches.len(), 3);
    assert_eq!(
      after.workspace, None,
      "a closed workspace is not associated"
    );

    close(&mut socket).await;
  });

  let end = drive(&config).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
