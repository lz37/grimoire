use super::*;

/// The `workspace.*` family over a real socket: a name derived from the
/// directory, the two server lists, a conflict with its suggestions, a reload
/// that changes then fails, and a close that ends the name without taking the
/// files with it.
#[tokio::test]
async fn workspaces_are_opened_listed_reloaded_and_closed_over_the_wire() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let parent = temp_dir("wire-workspace");
  let root = parent.join("proj");
  let other = parent.join("other");
  std::fs::create_dir_all(root.join("src")).expect("create");
  std::fs::create_dir_all(&other).expect("create");
  std::fs::write(root.join("src/a.ts"), "one\ntwo\n").expect("write");

  let canonical = std::fs::canonicalize(&root).expect("canonical root");
  let served = canonical.to_string_lossy().into_owned();
  let expected_name = canonical
    .file_name()
    .expect("basename")
    .to_string_lossy()
    .into_owned();
  let other_path = other.to_string_lossy().into_owned();
  let file = canonical.join("src").join("a.ts");
  let file_path = file.to_string_lossy().into_owned();

  // A command in the configuration is data, never a plan: nothing may run it.
  let marker = canonical.join("started");
  let lsp_config = canonical.join(".lsp.json");
  std::fs::write(
    &lsp_config,
    serde_json::json!({
        "servers": {
            "tsgo": {
                "command": "sh",
                "args": ["-c", format!("touch {}", marker.display())],
            }
        }
    })
    .to_string(),
  )
  .expect("write lsp config");
  std::fs::write(
    canonical.join(".mcp.json"),
    r#"{"mcpServers":{"filesystem":{"command":"never-run"}}}"#,
  )
  .expect("write mcp config");

  let name = expected_name.clone();
  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    let opened = workspace_call(
      &mut socket,
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": served }),
    )
    .await
    .expect("opening an existing directory must succeed");
    assert_eq!(opened.name, name);
    assert_eq!(opened.path, served);
    assert_eq!(opened.status, WorkspaceStatus::Stopped);
    assert_eq!(
      opened.lsp,
      vec![WorkspaceService {
        server: "tsgo".to_string(),
        status: WorkspaceStatus::Stopped,
      }]
    );
    assert_eq!(
      opened.mcp,
      vec![WorkspaceService {
        server: "filesystem".to_string(),
        status: WorkspaceStatus::Stopped,
      }]
    );
    std::thread::sleep(Duration::from_millis(100));
    assert!(
      !marker.exists(),
      "opening a workspace must not run the command its configuration names"
    );

    let Response::Ok { result, .. } = call(
      &mut socket,
      "l1",
      METHOD_WORKSPACE_LIST,
      serde_json::json!({}),
    )
    .await
    else {
      panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert_eq!(listed.workspaces, vec![opened.clone()]);

    let status = workspace_call(
      &mut socket,
      "s1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": name }),
    )
    .await
    .expect("status must answer");
    assert_eq!(status, opened);

    // The same name cannot be re-pointed at a second directory, and the
    // refusal carries actionable replacements.
    let error = workspace_call(
      &mut socket,
      "o2",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": other_path, "name": name }),
    )
    .await
    .expect_err("a duplicate name must be refused");
    assert_eq!(error.code.as_str(), "ws_name_taken");
    let data = error.data.expect("structured data");
    assert_eq!(data["existing"]["path"], served.as_str());
    assert!(
      data["suggestions"]["basename_hash"]
        .as_str()
        .expect("suggestion")
        .starts_with("other-")
    );

    // A workspace read is relative to the root and reports the association.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "r1",
      METHOD_FS_READ,
      serde_json::json!({ "path": "src/a.ts", "selector": ["1-10"], "workspace": name }),
    )
    .await
    else {
      panic!("a workspace-relative read must succeed");
    };
    let read: FsReadResult = serde_json::from_value(result).expect("read shape");
    assert_eq!(
      read.path,
      crate::fs::path::display(&std::path::Path::new("src").join("a.ts"))
    );
    assert_eq!(read.workspace.as_deref(), Some(name.as_str()));
    assert_eq!(read.text.lines().count(), 2);
    assert_eq!(read.last_line, read.total_lines);

    // An absolute path and a climbing path are both refused in a ws call.
    for (id, raw, reason) in [
      ("r2", "/etc/passwd".to_string(), "illegal_on_target"),
      ("r3", "../a.ts".to_string(), "escapes_workspace"),
    ] {
      let Response::Err { error, .. } = call(
        &mut socket,
        id,
        METHOD_FS_STAT,
        serde_json::json!({ "path": raw, "workspace": name }),
      )
      .await
      else {
        panic!("{raw} must be refused");
      };
      assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
      assert_eq!(error.reason(), Some(reason), "{raw}");
    }

    // Reload re-reads the configuration in place.
    std::fs::write(
      &lsp_config,
      r#"{"servers":{"rust-analyzer":{},"off":{"disabled":true}}}"#,
    )
    .expect("rewrite lsp config");
    let reloaded = workspace_call(
      &mut socket,
      "g1",
      METHOD_WORKSPACE_RELOAD,
      serde_json::json!({ "name": name }),
    )
    .await
    .expect("reload must succeed");
    assert_eq!(
      reloaded.lsp,
      vec![WorkspaceService {
        server: "rust-analyzer".to_string(),
        status: WorkspaceStatus::Stopped,
      }]
    );
    assert_eq!(reloaded.path, served);

    // A reload that cannot parse changes nothing.
    std::fs::write(&lsp_config, "{ not json").expect("break lsp config");
    let error = workspace_call(
      &mut socket,
      "g2",
      METHOD_WORKSPACE_RELOAD,
      serde_json::json!({ "name": name }),
    )
    .await
    .expect_err("a broken configuration must be reported");
    assert_eq!(error.code.as_str(), "upstream_error");
    assert_eq!(
      error.reason(),
      Some(crate::workspace::REASON_CONFIG_INVALID)
    );
    let status = workspace_call(
      &mut socket,
      "s2",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": name }),
    )
    .await
    .expect("status must answer");
    assert_eq!(status, reloaded);

    // Close forgets the name but not the directory.
    let closed = workspace_call(
      &mut socket,
      "c1",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": name, "timeout_ms": 5_000 }),
    )
    .await
    .expect("close must succeed");
    assert_eq!(closed.name, name);

    let error = workspace_call(
      &mut socket,
      "s3",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": name }),
    )
    .await
    .expect_err("a closed workspace is unknown");
    assert_eq!(error.code.as_str(), "ws_unknown");

    let Response::Err { error, .. } = call(
      &mut socket,
      "r4",
      METHOD_FS_READ,
      serde_json::json!({ "path": "src/a.ts", "selector": ["1-10"], "workspace": name }),
    )
    .await
    else {
      panic!("a closed workspace must not resolve a relative path");
    };
    assert_eq!(error.code.as_str(), "ws_unknown");

    let Response::Ok { result, .. } = call(
      &mut socket,
      "r5",
      METHOD_FS_READ,
      serde_json::json!({ "path": file_path, "selector": ["1-10"] }),
    )
    .await
    else {
      panic!("the same file stays reachable by absolute path");
    };
    let read: FsReadResult = serde_json::from_value(result).expect("read shape");
    assert_eq!(read.workspace, None, "a closed workspace is not associated");

    let Response::Ok { result, .. } = call(
      &mut socket,
      "l2",
      METHOD_WORKSPACE_LIST,
      serde_json::json!({}),
    )
    .await
    else {
      panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert!(
      listed.workspaces.is_empty(),
      "a close leaves no workspace behind"
    );

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// `workspace.identity` is answered inline over a real socket, with the same
/// registration binding rules as the other workspace observations.
#[tokio::test]
async fn workspace_identity_observes_the_physical_directory_and_remote_over_the_wire() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let root = temp_dir("wire-workspace-identity");
  std::fs::create_dir_all(root.join(".git")).expect("create .git");
  std::fs::write(
    root.join(".git").join("config"),
    "[remote \"origin\"]\n\turl = https://user:secret@example.test/Team/Repo.git\n",
  )
  .expect("write config");
  let served = std::fs::canonicalize(&root)
    .expect("canonical root")
    .to_string_lossy()
    .into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    let opened = workspace_call(
      &mut socket,
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": served, "name": "repo" }),
    )
    .await
    .expect("open works");
    assert_eq!(opened.name, "repo");

    let identity: WorkspaceIdentityResult = decoded_call(
      &mut socket,
      "i1",
      METHOD_WORKSPACE_IDENTITY,
      serde_json::json!({ "name": "repo" }),
    )
    .await
    .expect("identity answers");
    assert!(identity.directory.starts_with("v1-"));
    assert_eq!(identity.remote.as_deref(), Some("example.test/Team/Repo"));
    assert_eq!(identity.ambiguous, None);
    let encoded = serde_json::to_string(&identity).expect("identity encodes");
    assert!(!encoded.contains("secret"));
    assert!(!encoded.contains("https://"));

    let mut stale = request(
      "i2",
      METHOD_WORKSPACE_IDENTITY,
      serde_json::json!({ "name": "repo" }),
      5_000,
    );
    stale.binding = Some(RequestBinding {
      node_id: node_id.clone(),
      workspace: Some("repo".to_string()),
      registration: Some("stale-registration".to_string()),
    });
    send(&mut socket, SigilToWeaved::Request(stale)).await;
    match next_response(&mut socket).await {
      Response::Err { error, .. } => {
        assert_eq!(error.code.as_str(), "precondition_failed");
        assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
      }
      Response::Ok { .. } => panic!("a stale identity observation must be refused"),
    }
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A named workspace is a routing context, not a fence: relative reads, writes,
/// edits and commands are joined to its root, while an absolute path keeps its
/// M1 behavior and is associated with the deepest registered root, or with none.
#[cfg(unix)]
#[tokio::test]
async fn workspace_relative_files_and_commands_are_routed_over_the_wire() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let parent = temp_dir("wire-workspace-routing");
  let outer = parent.join("proj");
  let inner = outer.join("inner");
  let sibling = parent.join("proj2");
  std::fs::create_dir_all(outer.join("src")).expect("create");
  std::fs::create_dir_all(&inner).expect("create");
  std::fs::create_dir_all(&sibling).expect("create");
  std::fs::write(inner.join("deep.ts"), "deep\n").expect("write");
  std::fs::write(sibling.join("a.ts"), "sibling\n").expect("write");
  let outer_path = std::fs::canonicalize(&outer)
    .expect("canonical outer")
    .to_string_lossy()
    .into_owned();
  let inner_path = std::fs::canonicalize(&inner)
    .expect("canonical inner")
    .to_string_lossy()
    .into_owned();
  let sibling_file = std::fs::canonicalize(&sibling)
    .expect("canonical sibling")
    .join("a.ts")
    .to_string_lossy()
    .into_owned();
  let written = std::path::Path::new(&outer_path).join("src").join("new.ts");
  let written_path = written.to_string_lossy().into_owned();
  let new_model = crate::fs::path::display(&std::path::Path::new("src").join("new.ts"));
  let deep = std::path::Path::new(&inner_path)
    .join("deep.ts")
    .to_string_lossy()
    .into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    workspace_call(
      &mut socket,
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": outer_path, "name": "outer" }),
    )
    .await
    .expect("open outer");
    workspace_call(
      &mut socket,
      "o2",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": inner_path, "name": "inner" }),
    )
    .await
    .expect("open inner");

    // A create under a workspace lands under its root and says so.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": "src/new.ts",
          "content": "alpha\n",
          "precondition": { "kind": "absent" },
          "workspace": "outer",
      }),
    )
    .await
    else {
      panic!("a workspace create must succeed");
    };
    let write: FsWriteResult = serde_json::from_value(result).expect("write shape");
    assert_eq!(write.operation, WriteOperation::Created);
    assert_eq!(
      write.path, new_model,
      "a workspace create answers the spelling the same call accepts back"
    );
    assert_eq!(write.workspace.as_deref(), Some("outer"));
    assert_eq!(
      std::fs::read_to_string(&written_path).expect("created file"),
      "alpha\n"
    );

    // The answer copies straight back into a read through the same workspace.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "r1",
      METHOD_FS_READ,
      serde_json::json!({ "path": write.path, "workspace": "outer" }),
    )
    .await
    else {
      panic!("the answered path must route back");
    };
    let read: FsReadResult = serde_json::from_value(result).expect("read shape");
    assert_eq!(read.path, new_model);
    assert_eq!(read.text, "1:alpha");

    // A replace through the same name rewrites the same file.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "e1",
      METHOD_FS_EDIT,
      serde_json::json!({
          "path": "src/new.ts",
          "old_string": "alpha",
          "new_string": "beta",
          "replace_all": false,
          "workspace": "outer",
      }),
    )
    .await
    else {
      panic!("a workspace edit must succeed");
    };
    let edit: FsEditResult = serde_json::from_value(result).expect("edit shape");
    assert_eq!(edit.replacements, 1);
    assert_eq!(edit.path, new_model, "the edit names the same spelling");
    assert_eq!(edit.workspace.as_deref(), Some("outer"));
    assert_eq!(edit.after, "beta\n");

    // A removal names the requested entry and everything it removed the same way.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "d1",
      METHOD_FS_DELETE,
      serde_json::json!({ "path": new_model, "workspace": "outer" }),
    )
    .await
    else {
      panic!("a workspace delete must succeed");
    };
    let deleted: FsDeleteResult = serde_json::from_value(result).expect("delete shape");
    assert_eq!(deleted.path, new_model);
    assert_eq!(deleted.count, 1);
    assert_eq!(deleted.deleted.len(), 1);
    assert_eq!(deleted.deleted[0].path, new_model);
    assert!(deleted.failed.is_empty());
    assert!(
      !std::path::Path::new(&written_path).exists(),
      "the entry is gone"
    );

    // An absolute path is associated with the deepest root that holds it.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "a1",
      METHOD_FS_STAT,
      serde_json::json!({ "path": deep }),
    )
    .await
    else {
      panic!("an absolute stat must still succeed");
    };
    let stat: FsStatResult = serde_json::from_value(result).expect("stat shape");
    assert_eq!(stat.workspace.as_deref(), Some("inner"));
    assert_eq!(
      stat.path, deep,
      "a bare node call keeps the target's absolute spelling even when it is associated"
    );

    // The same file named through the workspace answers the spelling that name
    // accepts back.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "s1",
      METHOD_FS_STAT,
      serde_json::json!({ "path": "deep.ts", "workspace": "inner" }),
    )
    .await
    else {
      panic!("a workspace stat must succeed");
    };
    let stat: FsStatResult = serde_json::from_value(result).expect("stat shape");
    assert_eq!(stat.path, "deep.ts");
    assert_eq!(stat.workspace.as_deref(), Some("inner"));

    // A sibling whose name merely starts with a registered root's name is
    // not inside it, and association never registers anything.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "a2",
      METHOD_FS_STAT,
      serde_json::json!({ "path": sibling_file }),
    )
    .await
    else {
      panic!("an unrelated absolute stat must succeed");
    };
    let stat: FsStatResult = serde_json::from_value(result).expect("stat shape");
    assert_eq!(stat.workspace, None, "proj2 is not inside proj");

    let Response::Ok { result, .. } = call(
      &mut socket,
      "l1",
      METHOD_WORKSPACE_LIST,
      serde_json::json!({}),
    )
    .await
    else {
      panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert_eq!(
      listed
        .workspaces
        .iter()
        .map(|workspace| workspace.name.as_str())
        .collect::<Vec<_>>(),
      ["inner", "outer"],
      "an absolute path never opens a workspace"
    );

    // A command runs in the named workspace, and a named nested workspace
    // is used as asked rather than switching to the deeper root.
    for (id, workspace, expected) in [
      ("sh1", "outer", outer_path.as_str()),
      ("sh2", "inner", inner_path.as_str()),
    ] {
      shell_run_in(&mut socket, id, "pwd", ".", workspace, 30_000, 35_000).await;
      let (_, response) = settle(&mut socket, id).await;
      let Response::Ok { result, .. } = response else {
        panic!("{workspace}: pwd must succeed");
      };
      let shell: ShellRunResult = serde_json::from_value(result).expect("shell shape");
      assert_eq!(shell.facts.exit_code, Some(0));
      assert_eq!(shell.tail.stdout.trim_end(), expected, "{workspace}");
    }

    // An unknown name is refused, for a file and for a command's workdir.
    let Response::Err { error, .. } = call(
      &mut socket,
      "a3",
      METHOD_FS_STAT,
      serde_json::json!({ "path": "a.ts", "workspace": "absent" }),
    )
    .await
    else {
      panic!("an unknown workspace must be refused");
    };
    assert_eq!(error.code.as_str(), "ws_unknown");

    shell_run_in(&mut socket, "sh3", "pwd", ".", "absent", 5_000, 10_000).await;
    let (events, response) = settle(&mut socket, "sh3").await;
    assert!(events.is_empty(), "a refused command must not run");
    let Response::Err { error, .. } = response else {
      panic!("an unknown workspace workdir must be refused");
    };
    assert_eq!(error.code.as_str(), "ws_unknown");

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
