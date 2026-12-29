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
    .stream(
      StreamTask {
        request: request("3", "lsp.fold_range", serde_json::json!({}), 5_000),
        out: mpsc::channel(4).0,
        stop: StopSignal::new(),
        watch: crate::observe::Watch::new(),
      },
      shell::LinkContext::default(),
    )
    .expect("an unknown method is answered, not owned by execute");
  let Terminal::Err(error) = streamed.await else {
    panic!("an unknown method must fail");
  };
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
}

#[test]
fn hello_omits_unrepresentable_shell_limits_without_refusing_the_node() {
  use sigil_protocol::frame::ResultRetention;

  let default = result_core::Limits::default();
  for (limits, expected) in [
    (default.clone(), Some((default.retain - 1, default.discard))),
    (
      result_core::Limits {
        retain: 0,
        compact_at: 32,
        ..default.clone()
      },
      None,
    ),
    (
      result_core::Limits {
        discard: 1 << 53,
        ..default.clone()
      },
      None,
    ),
  ] {
    let mut backend = NodeBackend::new(Arc::new(Shells::detect()));
    backend.streams = crate::stream::open_store(temp_dir("hello-shell-limits"), limits).unwrap();
    let session = crate::session::Session::new(
      crate::identity::Identity::generate().unwrap(),
      "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_owned(),
      "node".to_owned(),
      String::new(),
      String::new(),
      ResultRetention {
        store_id: None,
        idle_ttl_ms: 60_000,
        max_lifetime_ms: 60_000,
      },
      backend.surface(),
    );
    let frame = serde_json::to_value(session.start()).unwrap();
    assert_eq!(
      frame["protocol_version"],
      sigil_protocol::version::PROTOCOL_VERSION
    );
    if let Some((retained, ceiling)) = expected {
      assert_eq!(frame["shell_limits"]["max_output_bytes"], retained);
      assert_eq!(frame["shell_limits"]["output_ceiling_bytes"], ceiling);
    } else {
      assert!(frame.get("shell_limits").is_none());
    }
  }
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
fn a_workspace_read_accepts_both_spellings_of_a_declared_selector() {
  let root = temp_dir("workspace-read-selector");
  std::fs::create_dir_all(&root).expect("create");
  std::fs::write(root.join("a.txt"), "one\ntwo\nthree").expect("write");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &root);
  for path in ["a.txt", "a.txt:2-3"] {
    let params = serde_json::json!({
      "workspace": info.name,
      "path": path,
      "selectorFallback": ":2-3",
    });
    let Terminal::Ok(value) = backend.execute(
      &request("read", METHOD_FS_READ, params, 5_000),
      &crate::observe::Watch::default(),
    ) else {
      panic!("workspace read of {path} must succeed");
    };
    assert_eq!(value["path"], "a.txt");
    assert_eq!(value["text"], "2:two\n3:three");
  }
}

#[cfg(windows)]
#[test]
fn a_declared_selector_does_not_hide_a_second_colon_on_windows() {
  let path = sample_file();
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let params = serde_json::json!({
    "path": format!("{}:2:2", path.display()),
    "selectorFallback": ":2",
  });
  let Terminal::Err(error) = backend.execute(
    &request("read", METHOD_FS_READ, params, 5_000),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the remaining colon must not open a stream or resolve to the base file");
  };
  assert_eq!(error.code.as_str(), "path_invalid");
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

#[test]
fn a_workspace_file_call_answers_the_spelling_it_accepts_back() {
  let dir = temp_dir("exec-paths");
  std::fs::create_dir_all(dir.join("src")).expect("create");
  std::fs::write(dir.join("src").join("a.ts"), "one\n").expect("write");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let written = crate::fs::path::display(&std::path::Path::new("src").join("b.ts"));

  // A create under the workspace answers the path the same call accepts back.
  let Terminal::Ok(value) = backend.execute(
    &request(
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": "src/b.ts",
          "content": "new\n",
          "workspace": info.name,
      }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("a workspace create must succeed");
  };
  let write: FsWriteResult = serde_json::from_value(value).expect("write shape");
  assert_eq!(write.path, written);
  assert_eq!(write.workspace.as_deref(), Some(info.name.as_str()));

  // The answer copies back into a read, an edit, a stat and a delete.
  let Terminal::Ok(value) = backend.execute(
    &request(
      "r1",
      METHOD_FS_READ,
      serde_json::json!({ "path": write.path, "workspace": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the answered path must route back into a read");
  };
  let read: FsReadResult = serde_json::from_value(value).expect("read shape");
  assert_eq!(read.path, written);
  assert_eq!(read.text, "1:new");

  let Terminal::Ok(value) = backend.execute(
    &request(
      "e1",
      METHOD_FS_EDIT,
      serde_json::json!({
          "path": read.path,
          "old_string": "new",
          "new_string": "two",
          "replace_all": false,
          "workspace": info.name,
      }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the answered path must route back into an edit");
  };
  let edit: FsEditResult = serde_json::from_value(value).expect("edit shape");
  assert_eq!(edit.path, written);
  assert_eq!(edit.after, "two\n");

  let Terminal::Ok(value) = backend.execute(
    &request(
      "s1",
      METHOD_FS_STAT,
      serde_json::json!({ "path": "src/a.ts", "workspace": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("a workspace stat must succeed");
  };
  let stat: FsStatResult = serde_json::from_value(value).expect("stat shape");
  assert_eq!(
    stat.path,
    crate::fs::path::display(&std::path::Path::new("src").join("a.ts"))
  );
  assert_eq!(stat.workspace.as_deref(), Some(info.name.as_str()));

  let no_guard = backend.execute(
    &request(
      "d0",
      METHOD_FS_DELETE_GUARDED,
      serde_json::json!({ "path": read.path, "workspace": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  );
  assert!(matches!(
    no_guard,
    Terminal::Err(error) if error.code.as_str() == "bad_frame"
  ));

  let Terminal::Ok(value) = backend.execute(
    &request(
      "d1",
      METHOD_FS_DELETE,
      serde_json::json!({ "path": read.path, "workspace": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("a workspace delete must succeed");
  };
  let deleted: FsDeleteResult = serde_json::from_value(value).expect("delete shape");
  assert_eq!(deleted.path, written);
  assert_eq!(deleted.count, 1);
  assert_eq!(deleted.deleted[0].path, written);
  assert!(deleted.failed.is_empty());
  assert!(deleted.deleted[0].bytes.is_some());

  // A bare node call keeps the target's absolute spelling even when the path is
  // associated with a registered root; association is not routing.
  let absolute = crate::fs::path::display(
    &std::fs::canonicalize(dir.join("src").join("a.ts")).expect("canonical file"),
  );
  let Terminal::Ok(value) = backend.execute(
    &request(
      "s2",
      METHOD_FS_STAT,
      serde_json::json!({ "path": absolute }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("an absolute stat must succeed");
  };
  let stat: FsStatResult = serde_json::from_value(value).expect("stat shape");
  assert_eq!(stat.path, absolute);
  assert_eq!(stat.workspace.as_deref(), Some(info.name.as_str()));
}
