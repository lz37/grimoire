use super::*;

#[tokio::test]
async fn ping_succeeds_and_unknown_methods_are_upstream_errors() {
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  assert!(matches!(
    backend.execute(
      &request("1", METHOD_NODE_PING, serde_json::json!({}), 5_000),
      &crate::observe::Watch::default()
    ),
    Terminal::Ok(_)
  ));

  let Terminal::Err(error) = backend.execute(
    &request("2", "lsp.definition", serde_json::json!({}), 5_000),
    &crate::observe::Watch::default(),
  ) else {
    panic!("unimplemented methods must fail");
  };
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));

  // The streaming entry refuses an unregistered method itself instead of
  // falling through to `execute`. `lsp.fold_range` is deliberately not in the
  // method registry: every `lsp.*` name the node does implement would decode its
  // parameters here instead of being refused.
  let streamed = backend
    .stream(StreamTask {
      request: request("3", "lsp.fold_range", serde_json::json!({}), 5_000),
      out: mpsc::channel(4).0,
      stop: StopSignal::new(),
      watch: crate::observe::Watch::new(),
    })
    .expect("an unknown method is answered, not owned by execute");
  let Terminal::Err(error) = streamed.await else {
    panic!("an unknown method must fail");
  };
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
}

#[test]
fn fs_stat_and_fs_read_decode_the_frozen_params() {
  let path = sample_file();
  let backend = NodeBackend::new(Arc::new(Shells::detect()));

  let Terminal::Ok(value) = backend.execute(
    &request(
      "1",
      METHOD_FS_STAT,
      serde_json::json!({ "path": path.to_string_lossy() }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("stat must succeed");
  };
  let stat: sigil_protocol::rpc::fs::FsStatResult =
    serde_json::from_value(value).expect("stat result shape");
  assert_eq!(stat.kind, sigil_protocol::rpc::fs::EntryKind::File);

  let Terminal::Ok(value) = backend.execute(
    &request(
      "2",
      METHOD_FS_READ,
      serde_json::json!({
          "path": path.to_string_lossy(),
          "selectorFallback": ":2-3",
      }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("read must succeed");
  };
  let read: FsReadResult = serde_json::from_value(value).expect("read result shape");
  assert_eq!(read.text, "2:two\n3:three");
  assert_eq!(read.last_line, 3);
  assert_eq!(read.total_lines, 3);
}

#[test]
fn malformed_params_fail_without_touching_the_filesystem() {
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let Terminal::Err(error) = backend.execute(
    &request(
      "1",
      METHOD_FS_READ,
      serde_json::json!({ "selector": ["1-10"] }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("missing path must fail");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(error.reason(), Some("invalid_params"));
}

#[test]
fn fs_list_routes_a_workspace_relative_path_and_an_absolute_one() {
  let dir = temp_dir("exec-list");
  std::fs::create_dir_all(dir.join("src")).expect("create");
  std::fs::write(dir.join("src").join("b.rs"), "fn b() {}\n").expect("write");
  std::fs::write(dir.join("src").join("a.rs"), "fn a() {}\n").expect("write");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);

  // Workspace-relative: the same rules `fs.stat` applies.
  let Terminal::Ok(value) = backend.execute(
    &request(
      "l1",
      METHOD_FS_LIST,
      serde_json::json!({ "path": "src", "workspace": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("a workspace-relative list must succeed");
  };
  let listed: FsListResult = serde_json::from_value(value).expect("list shape");
  assert_eq!(
    listed
      .entries
      .iter()
      .map(|entry| entry.name.as_str())
      .collect::<Vec<_>>(),
    ["a.rs", "b.rs"]
  );
  assert_eq!(listed.total, 2);
  assert_eq!(
    listed.path, "src",
    "a workspace call answers the workspace-root-relative path"
  );
  assert!(!listed.page.truncated);
  assert_eq!(
    listed.page.text,
    "1:| Name | Kind | Size |\n2:| --- | --- | --- |\n3:| a.rs | file | 10 B |\n\
     4:| b.rs | file | 10 B |"
  );
  let root = std::fs::canonicalize(&dir).expect("canonical");

  // Absolute: the same document, under the target's own path.
  let Terminal::Ok(value) = backend.execute(
    &request(
      "l2",
      METHOD_FS_LIST,
      serde_json::json!({ "path": crate::fs::path::display(&root.join("src")) }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("an absolute list must succeed");
  };
  let absolute: FsListResult = serde_json::from_value(value).expect("list shape");
  assert_eq!(absolute.path, crate::fs::path::display(&root.join("src")));
  assert_eq!(absolute.total, listed.total);
  assert_eq!(absolute.entries, listed.entries);
  assert_eq!(
    absolute.page, listed.page,
    "only the displayed path depends on the target the caller used"
  );

  // A workspace-relative spelling may not climb out of its root.
  let Terminal::Err(error) = backend.execute(
    &request(
      "l3",
      METHOD_FS_LIST,
      serde_json::json!({ "path": "../..", "workspace": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("a climbing path must be refused");
  };
  assert_eq!(error.reason(), Some("escapes_workspace"));
}
