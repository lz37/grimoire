use super::close::WorkspaceCloseReport;
use super::*;
use crate::config::EnvironmentConfig;
use crate::test_support::temp_dir;

fn open(path: &Path) -> WorkspaceOpenParams {
  WorkspaceOpenParams {
    path: path.to_string_lossy().into_owned(),
    name: None,
    direnv: None,
    timeout_ms: None,
  }
}

fn open_as(path: &Path, name: &str) -> WorkspaceOpenParams {
  WorkspaceOpenParams {
    path: path.to_string_lossy().into_owned(),
    name: Some(name.to_string()),
    direnv: None,
    timeout_ms: None,
  }
}

fn named(name: &str) -> WorkspaceNameParams {
  WorkspaceNameParams {
    name: name.to_string(),
  }
}

/// A project directory, optionally carrying the two configuration files.
fn project(label: &str, lsp: Option<&str>, mcp: Option<&str>) -> PathBuf {
  let dir = temp_dir(label);
  if let Some(lsp) = lsp {
    std::fs::write(dir.join(".lsp.json"), lsp).expect("write lsp config");
  }
  if let Some(mcp) = mcp {
    std::fs::write(dir.join(".mcp.json"), mcp).expect("write mcp config");
  }
  dir
}

fn names(infos: &[WorkspaceInfo]) -> Vec<&str> {
  infos.iter().map(|info| info.name.as_str()).collect()
}

#[test]
fn a_failed_service_makes_a_running_workspace_degraded() {
  let service = |server: &str, status| WorkspaceService {
    server: server.to_string(),
    status,
  };
  let running = service("healthy", WorkspaceStatus::Running);
  let failed = service("failed", WorkspaceStatus::Degraded);
  assert_eq!(
    aggregate(&[running.clone(), failed.clone()], &[]),
    WorkspaceStatus::Degraded
  );
  assert_eq!(
    aggregate(&[failed, running], &[]),
    WorkspaceStatus::Degraded,
    "degraded dominates running in either configuration order"
  );
}

#[test]
fn a_project_opens_under_its_basename_and_lists_its_server_names() {
  let dir = project(
    "ws-basic",
    Some(r#"{"servers":{"tsgo":{"command":"fake"},"off":{"disabled":true}}}"#),
    Some(r#"{"mcpServers":{"filesystem":{"command":"fake"}}}"#),
  );
  let registry = Registry::new();
  let info = registry.open(&open(&dir)).expect("open");

  assert_eq!(info.name, dir.file_name().unwrap().to_string_lossy());
  assert_eq!(
    info.path,
    path::display(&std::fs::canonicalize(&dir).expect("canonical root"))
  );
  assert_eq!(info.status, WorkspaceStatus::Stopped);
  assert_eq!(
    info.lsp,
    vec![WorkspaceService {
      server: "tsgo".to_string(),
      status: WorkspaceStatus::Stopped,
    }],
    "a disabled server is not a startable entry"
  );
  assert_eq!(info.mcp[0].server, "filesystem");
  assert_eq!(info.mcp[0].status, WorkspaceStatus::Stopped);
  assert_eq!(registry.list().workspaces, vec![info.clone()]);
  assert_eq!(registry.status(&named(&info.name)).expect("status"), info);
}

#[test]
fn a_missing_configuration_lists_no_servers() {
  let dir = project("ws-noconfig", None, None);
  let info = Registry::new().open(&open(&dir)).expect("open");
  assert!(info.lsp.is_empty());
  assert!(info.mcp.is_empty());
}

#[test]
fn a_visible_only_configuration_lists_no_servers() {
  // Only `.lsp.json` and `.mcp.json` are read. A visible spelling is an
  // ordinary project file, even when it is unusable JSON: it is never
  // parsed, so it can neither add a server nor fail an open.
  let dir = project("ws-visible-only", None, None);
  std::fs::write(
    dir.join("lsp.json"),
    r#"{"servers":{"tsgo":{"command":"visible"}}}"#,
  )
  .expect("write visible lsp config");
  std::fs::write(
    dir.join("mcp.json"),
    r#"{"mcpServers":{"visible":{"command":"fake"}}}"#,
  )
  .expect("write visible mcp config");

  let info = Registry::new().open(&open(&dir)).expect("open");
  assert!(info.lsp.is_empty());
  assert!(info.mcp.is_empty());

  let broken = project("ws-visible-broken", None, None);
  std::fs::write(broken.join("lsp.json"), "{not json").expect("write visible lsp config");
  std::fs::write(broken.join("mcp.json"), "[1]").expect("write visible mcp config");
  let info = Registry::new()
    .open(&open(&broken))
    .expect("an unread file cannot be invalid");
  assert!(info.lsp.is_empty());
  assert!(info.mcp.is_empty());
}

#[test]
fn the_hidden_configuration_is_used_when_both_names_exist() {
  let dir = project("ws-dotted-wins", None, None);
  std::fs::write(dir.join("lsp.json"), r#"{"servers":{"visible":{}}}"#).expect("write");
  std::fs::write(dir.join(".lsp.json"), r#"{"servers":{"hidden":{}}}"#).expect("write");
  std::fs::write(
    dir.join("mcp.json"),
    r#"{"mcpServers":{"visible":{"command":"fake"}}}"#,
  )
  .expect("write");
  std::fs::write(
    dir.join(".mcp.json"),
    r#"{"mcpServers":{"hidden":{"command":"fake"}}}"#,
  )
  .expect("write");

  let info = Registry::new().open(&open(&dir)).expect("open");
  assert_eq!(info.lsp[0].server, "hidden");
  assert_eq!(info.mcp[0].server, "hidden");
}

#[test]
fn an_unusable_configuration_is_reported_and_registers_nothing() {
  let dir = project("ws-invalid", Some("{not json"), None);
  let registry = Registry::new();
  let error = registry.open(&open(&dir)).expect_err("invalid config");

  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
  let data = error.data.expect("structured data");
  assert_eq!(
    data["file"],
    path::display(&std::fs::canonicalize(dir.join(".lsp.json")).expect("canonical config"))
  );
  assert!(registry.list().workspaces.is_empty());

  for (label, content) in [
    ("ws-shape-array", r#"[]"#),
    ("ws-shape-servers", r#"{"servers":[]}"#),
    ("ws-shape-entry", r#"{"servers":{"tsgo":"command"}}"#),
    (
      "ws-shape-disabled",
      r#"{"servers":{"tsgo":{"disabled":"yes"}}}"#,
    ),
  ] {
    let dir = project(label, Some(content), None);
    let error = Registry::new().open(&open(&dir)).expect_err(label);
    assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID), "{label}");
  }

  let dir = project("ws-mcp-shape", None, Some(r#"{"mcpServers":[1]}"#));
  let error = Registry::new().open(&open(&dir)).expect_err("mcp shape");
  assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
}

#[test]
fn an_mcp_entry_that_cannot_be_a_stdio_server_keeps_the_workspace_closed() {
  let dir = project(
    "ws-mcp-command",
    None,
    Some(r#"{"mcpServers":{"filesystem":{}}}"#),
  );
  let registry = Registry::new();
  let error = registry
    .open(&open(&dir))
    .expect_err("an entry with no command");
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
  assert!(
    registry.list().workspaces.is_empty(),
    "an unusable entry must not look like a workspace with no servers"
  );
}

#[test]
fn the_mcp_selection_names_each_configured_server_and_its_generation() {
  let dir = project(
    "ws-mcp-selection",
    None,
    Some(
      r#"{"mcpServers":{
                "one":{"command":"one","args":["--a"]},
                "two":{"command":"two"}
            }}"#,
    ),
  );
  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");

  let selection = registry.mcp(&opened.name).expect("mcp selection");
  assert_eq!(
    selection.registration,
    registry.identity(&opened.name).expect("registered"),
    "the selection carries the generation its servers belong to"
  );
  assert_eq!(
    selection.root,
    std::fs::canonicalize(&dir).expect("canonical root")
  );
  assert_eq!(
    selection
      .servers
      .iter()
      .map(|server| server.name.as_str())
      .collect::<Vec<_>>(),
    ["one", "two"],
    "the wire order is configuration order"
  );
  assert_eq!(selection.servers[0].command, "one");
  assert_eq!(selection.servers[0].args, ["--a"]);
  assert!(selection.servers[1].args.is_empty());

  let error = registry.mcp("nope").expect_err("unknown workspace");
  assert_eq!(error.code.as_str(), "ws_unknown");
}

#[cfg(unix)]
#[test]
fn a_configured_command_is_never_executed_by_open_or_reload() {
  let dir = project("ws-noexec", None, None);
  let marker = dir.join("started");
  let config = serde_json::json!({
      "servers": {
          "tsgo": {
              "command": "sh",
              "args": ["-c", format!("touch {}", marker.display())],
          }
      }
  })
  .to_string();
  std::fs::write(dir.join(".lsp.json"), config).expect("write");

  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");
  registry.reload(&named(&opened.name)).expect("reload");
  std::thread::sleep(std::time::Duration::from_millis(100));
  assert!(
    !marker.exists(),
    "opening a workspace must not run the configured command"
  );
}

#[test]
fn a_duplicate_name_is_refused_with_two_stable_suggestions() {
  let parent = temp_dir("ws-name-taken");
  let first = parent.join("one");
  let second = parent.join("two");
  std::fs::create_dir_all(&first).expect("create");
  std::fs::create_dir_all(&second).expect("create");

  let registry = Registry::new();
  registry.open(&open_as(&first, "proj")).expect("first");

  let error = registry
    .open(&open_as(&second, "proj"))
    .expect_err("duplicate name");
  assert_eq!(error.code.as_str(), "ws_name_taken");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "name_taken");
  assert_eq!(data["name"], "proj");
  assert_eq!(
    data["existing"]["path"],
    path::display(&std::fs::canonicalize(&first).expect("canonical"))
  );
  let parent_name = std::fs::canonicalize(&parent)
    .expect("canonical parent")
    .file_name()
    .expect("parent basename")
    .to_string_lossy()
    .into_owned();
  let suggested = data["suggestions"]["parent_basename"]
    .as_str()
    .expect("suggestion is a string");
  assert!(
    suggested.starts_with(&parent_name) && suggested.ends_with("_two"),
    "{suggested} does not name {parent_name} and the basename"
  );
  assert!(validate_node_name(suggested).is_ok(), "{suggested}");
  let hashed = data["suggestions"]["basename_hash"]
    .as_str()
    .expect("suggestion is a string");
  assert!(hashed.starts_with("two-"), "{hashed}");
  assert_eq!(hashed.len(), "two-".len() + 16);
  // The refused open left the registry alone.
  assert_eq!(names(&registry.list().workspaces), ["proj"]);
}

#[test]
fn the_same_canonical_root_is_refused_even_under_a_second_name() {
  let dir = project("ws-path-taken", None, None);
  let registry = Registry::new();
  let info = registry.open(&open(&dir)).expect("open");
  assert_eq!(
    info.path,
    path::display(&std::fs::canonicalize(&dir).expect("canonical root"))
  );

  let error = registry
    .open(&open_as(&dir, "another"))
    .expect_err("same root");
  assert_eq!(error.code.as_str(), "ws_path_taken");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "path_taken");
  assert_eq!(data["existing"]["name"], info.name.as_str());
  assert_eq!(names(&registry.list().workspaces), [info.name.as_str()]);

  // The same agent reopening the same canonical workspace is a lease, not a
  // registration attempt: it is idempotent and reports the one registration.
  let again = registry.open(&open(&dir)).expect("the same lease repeats");
  assert_eq!(
    again, info,
    "a repeated open adds no holder and no generation"
  );
  assert_eq!(registry.list().workspaces[0].holder_count, 1);
}

#[test]
fn concurrent_opens_of_one_root_register_exactly_one_workspace() {
  let dir = project("ws-race", None, None);
  let registry = std::sync::Arc::new(Registry::new());
  let mut handles = Vec::new();
  for index in 0..8 {
    let registry = std::sync::Arc::clone(&registry);
    // Half the threads reuse the name, half the path: whichever pair meets
    // first, only one registration may survive.
    let params = open_as(&dir, if index % 2 == 0 { "proj" } else { "other" });
    handles.push(std::thread::spawn(move || {
      registry.open(&params).map(|info| info.name)
    }));
  }

  let outcomes: Vec<_> = handles
    .into_iter()
    .map(|handle| handle.join().expect("open thread"))
    .collect();
  assert_eq!(
    registry.list().workspaces.len(),
    1,
    "exactly one registration may hold the root: {outcomes:?}"
  );
  let registered = registry.list().workspaces[0].name.clone();
  for outcome in outcomes.iter().filter_map(|outcome| outcome.as_ref().ok()) {
    assert_eq!(
      outcome, &registered,
      "every lease reports the one registration, whichever name won the race"
    );
  }
  for outcome in outcomes.iter().filter_map(|outcome| outcome.as_ref().err()) {
    assert!(
      matches!(
        outcome.code,
        ErrorCode::WsNameTaken | ErrorCode::WsPathTaken
      ),
      "{outcome:?}"
    );
  }
}

#[cfg(unix)]
#[test]
fn a_symlinked_root_is_the_same_workspace() {
  let dir = project("ws-symlink", None, None);
  let link = dir.parent().expect("parent").join(format!(
    "{}-link",
    dir.file_name().unwrap().to_string_lossy()
  ));
  let _ = std::fs::remove_file(&link);
  std::os::unix::fs::symlink(&dir, &link).expect("symlink");

  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");
  // The link canonicalises to the same root and derives the same name, so it is
  // the same workspace: either spelling takes the same lease.
  let linked = registry
    .open(&open(&link))
    .expect("the same workspace through a link");
  assert_eq!(linked.name, opened.name);
  assert_eq!(linked.path, opened.path);
  assert_eq!(linked.holder_count, 1, "one agent still holds one lease");
  assert_eq!(
    registry.list().workspaces[0].path,
    path::display(&std::fs::canonicalize(&dir).expect("canonical"))
  );
}

#[test]
fn a_name_that_is_not_a_registry_name_is_refused() {
  let dir = project("ws-bad-name", None, None);
  let registry = Registry::new();
  for name in ["Proj", "pro ject", "pro/ject", "", ".", ".."] {
    let error = registry.open(&open_as(&dir, name)).expect_err(name);
    assert_eq!(error.code.as_str(), "bad_frame", "{name}");
    let data = error.data.expect("structured data");
    assert_eq!(data["field"], "name");
    assert_eq!(data["derived"], false);
  }
  assert!(registry.list().workspaces.is_empty());
}

#[test]
fn a_basename_that_is_not_a_registry_name_is_refused_with_a_hint() {
  let dir = temp_dir("ws-derived-name").join("Proj Dir");
  std::fs::create_dir_all(&dir).expect("create");
  let error = Registry::new().open(&open(&dir)).expect_err("derived name");
  assert_eq!(error.code.as_str(), "bad_frame");
  let data = error.data.expect("structured data");
  assert_eq!(data["derived"], true);
  assert_eq!(data["name"], "Proj Dir");
  assert!(data["hint"].as_str().expect("hint").contains("explicit"));
}

#[test]
fn open_requires_an_existing_absolute_directory() {
  let dir = project("ws-not-a-dir", None, None);
  let file = dir.join("a.ts");
  std::fs::write(&file, "x\n").expect("write");

  let registry = Registry::new();
  let error = registry
    .open(&open(&file))
    .expect_err("a file is not a root");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));

  let error = registry
    .open(&open(&dir.join("missing")))
    .expect_err("missing");
  assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));

  let error = registry
    .open(&WorkspaceOpenParams {
      path: "relative/proj".to_string(),
      name: None,
      direnv: None,
      timeout_ms: None,
    })
    .expect_err("relative");
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
}

#[test]
fn reload_replaces_the_service_list_and_keeps_the_root() {
  let dir = project("ws-reload", Some(r#"{"servers":{"one":{}}}"#), None);
  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");
  let before = registry.identity(&opened.name).expect("registered");

  std::fs::write(
    dir.join(".lsp.json"),
    r#"{"servers":{"two":{},"three":{"disabled":true}}}"#,
  )
  .expect("write");
  std::fs::write(
    dir.join(".mcp.json"),
    r#"{"mcpServers":{"filesystem":{"command":"fake"}}}"#,
  )
  .expect("write");

  let reloaded = registry.reload(&named(&opened.name)).expect("reload");
  assert_eq!(
    reloaded
      .info
      .lsp
      .iter()
      .map(|service| service.server.as_str())
      .collect::<Vec<_>>(),
    ["two"]
  );
  assert_eq!(reloaded.info.mcp[0].server, "filesystem");
  assert_eq!(reloaded.info.path, opened.path);
  assert_eq!(
    registry.status(&named(&opened.name)).expect("status"),
    reloaded.info
  );
  assert_ne!(
    reloaded.id, before,
    "a reload is a new generation, so an old stop cannot end its servers"
  );
  assert_eq!(
    registry.identity(&opened.name),
    Some(reloaded.id),
    "the registry reports the generation it just assigned"
  );
}

#[test]
fn a_failed_reload_leaves_the_previous_configuration_in_place() {
  let dir = project("ws-reload-atomic", Some(r#"{"servers":{"one":{}}}"#), None);
  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");

  std::fs::write(dir.join(".lsp.json"), "{ not json").expect("write");
  let error = registry
    .reload(&named(&opened.name))
    .expect_err("broken config");
  assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
  assert_eq!(
    registry.status(&named(&opened.name)).expect("status"),
    opened,
    "a failed reload must not disturb the open workspace"
  );

  // A configuration that disappears reloads to an empty list, not an error.
  std::fs::remove_file(dir.join(".lsp.json")).expect("remove");
  let reloaded = registry.reload(&named(&opened.name)).expect("reload");
  assert!(reloaded.info.lsp.is_empty());
}

#[cfg(unix)]
#[test]
fn reload_cannot_overwrite_a_close_and_reopen_of_the_same_root() {
  let dir = project(
    "ws-reload-generation",
    Some(r#"{"servers":{"old":{}}}"#),
    None,
  );
  let registry = std::sync::Arc::new(Registry::new());
  registry.open(&open_as(&dir, "proj")).expect("open");

  // A FIFO holds the old reload inside its configuration read. Opening the
  // writer proves the reader is blocked before close/reopen begins.
  let config = dir.join(".lsp.json");
  std::fs::remove_file(&config).expect("remove regular config");
  let status = std::process::Command::new("mkfifo")
    .arg(&config)
    .status()
    .expect("run mkfifo");
  assert!(status.success());
  let worker = {
    let registry = registry.clone();
    std::thread::spawn(move || registry.reload(&named("proj")))
  };
  let mut writer = std::fs::OpenOptions::new()
    .write(true)
    .open(&config)
    .expect("pair with reload reader");

  registry
    .close(&named("proj"))
    .expect("close old generation");
  std::fs::remove_file(&config).expect("unlink FIFO");
  std::fs::write(&config, r#"{"servers":{"new":{}}}"#).expect("write new config");
  registry
    .open(&open_as(&dir, "proj"))
    .expect("reopen same root");

  std::io::Write::write_all(&mut writer, br#"{"servers":{"old":{}}}"#).expect("release old reload");
  drop(writer);
  let error = worker
    .join()
    .expect("reload thread")
    .expect_err("stale reload must not commit");
  assert_eq!(error.code.as_str(), "ws_unknown");
  let current = registry.status(&named("proj")).expect("current generation");
  assert_eq!(current.lsp[0].server, "new");
}

#[test]
fn close_forgets_the_name_and_every_later_call_names_it_unknown() {
  let dir = project("ws-close", None, None);
  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");

  let registered = registry.identity(&opened.name).expect("registered");
  let closed = registry.close(&named(&opened.name)).expect("close");
  assert_eq!(closed.info.name, opened.name);
  assert_eq!(closed.info.path, opened.path);
  assert_eq!(closed.info.lsp, opened.lsp);
  assert_eq!(closed.info.mcp, opened.mcp);
  assert_eq!(
    closed.info.lifecycle,
    WorkspaceLifecycle::Closing,
    "the answer describes the registration that stopped resolving"
  );
  assert_eq!(closed.info.holder_count, 0);
  assert_eq!(
    closed.id, registered,
    "closing reports which generation stopped resolving"
  );
  assert!(registry.list().workspaces.is_empty());

  let error = registry.status(&named(&opened.name)).expect_err("closed");
  assert_eq!(error.code.as_str(), "ws_unknown");
  let data = error.data.expect("structured data");
  assert_eq!(data["name"], opened.name.as_str());
  assert_eq!(data["known"], json!([]));

  let error = registry.close(&named(&opened.name)).expect_err("closed");
  assert_eq!(error.code.as_str(), "ws_unknown");
  let error = registry.reload(&named(&opened.name)).expect_err("closed");
  assert_eq!(error.code.as_str(), "ws_unknown");
  assert!(registry.resolve(&opened.name, "a.ts").is_err());
}

#[test]
fn list_is_ordered_by_name_regardless_of_open_order() {
  let parent = temp_dir("ws-order");
  let mut created = Vec::new();
  for name in ["zeta", "alpha", "mid"] {
    let dir = parent.join(name);
    std::fs::create_dir_all(&dir).expect("create");
    created.push((name, dir));
  }

  let registry = Registry::new();
  for (name, dir) in created.iter().rev() {
    registry.open(&open_as(dir, name)).expect("open");
  }
  assert_eq!(names(&registry.list().workspaces), ["alpha", "mid", "zeta"]);
}

#[test]
fn a_workspace_path_is_joined_to_its_root() {
  let dir = project("ws-join", None, None);
  std::fs::create_dir_all(dir.join("src")).expect("create");
  let root = std::fs::canonicalize(&dir).expect("canonical root");
  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");

  assert_eq!(
    registry.resolve(&opened.name, "src/a.ts").expect("resolve"),
    root.join("src").join("a.ts")
  );
  assert_eq!(
    registry
      .resolve(&opened.name, ".")
      .expect("dot is the root"),
    root
  );
  assert_eq!(
    registry
      .resolve(&opened.name, "src/a.ts:10-20")
      .expect("a selector suffix is part of the tail"),
    dir.join("src").join("a.ts:10-20")
  );
}

#[test]
fn absolute_nul_and_parent_segments_are_refused_in_a_workspace_path() {
  let dir = project("ws-refuse", None, None);
  let registry = Registry::new();
  let opened = registry.open(&open(&dir)).expect("open");

  for raw in ["/etc/passwd", "src/../../etc/passwd", "..", "src/.."] {
    let error = registry
      .resolve(&opened.name, raw)
      .expect_err("escapes or absolute");
    assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
    let data = error.data.expect("structured data");
    assert_eq!(data["workspace"], opened.name.as_str());
    assert!(
      matches!(
        data["reason"].as_str(),
        Some(REASON_ESCAPES_WORKSPACE) | Some(path::REASON_ILLEGAL_ON_TARGET)
      ),
      "{raw}: {data}"
    );
  }

  let error = registry.resolve(&opened.name, "src\0/a").expect_err("nul");
  assert_eq!(error.code.as_str(), "path_invalid");

  let error = registry.resolve(&opened.name, "").expect_err("empty");
  assert_eq!(error.code.as_str(), "path_invalid");

  let error = registry.resolve("absent", "a.ts").expect_err("unknown");
  assert_eq!(error.code.as_str(), "ws_unknown");
  assert_eq!(
    error.data.expect("structured data")["known"],
    json!([opened.name])
  );
}

#[test]
fn association_picks_the_deepest_root_and_never_a_prefix_of_it() {
  let outer = project("ws-outer", None, None);
  let inner = outer.join("proj");
  let sibling = outer.parent().unwrap().join(format!(
    "{}-proj2",
    outer.file_name().unwrap().to_string_lossy()
  ));
  std::fs::create_dir_all(&inner).expect("create");
  std::fs::create_dir_all(&sibling).expect("create");

  let registry = Registry::new();
  registry.open(&open_as(&outer, "outer")).expect("outer");
  registry.open(&open_as(&inner, "inner")).expect("inner");

  let outer = std::fs::canonicalize(&outer).expect("canonical outer");
  let inner = std::fs::canonicalize(&inner).expect("canonical inner");
  let sibling = std::fs::canonicalize(&sibling).expect("canonical sibling");

  let file = inner.join("a.ts");
  assert_eq!(
    registry.attribute(&path::display(&file)).as_deref(),
    Some("inner"),
    "the deepest registered root wins"
  );
  assert_eq!(
    registry
      .attribute(&path::display(&outer.join("other.ts")))
      .as_deref(),
    Some("outer")
  );
  assert_eq!(
    registry.attribute(&path::display(&sibling.join("a.ts"))),
    None,
    "/work/proj must not match /work/proj2"
  );
  assert_eq!(
    registry.attribute(&path::display(&inner.join("new-file"))),
    Some("inner".to_string()),
    "a path that does not exist yet is still associated"
  );
}

#[test]
fn the_pure_transition_refuses_other_holders_and_joins_a_close() {
  let mut state = WorkspaceState::Open {
    holders: BTreeSet::from(["agent-a".to_string(), "agent-b".to_string()]),
  };
  assert_eq!(
    begin_close(&mut state, "agent-a"),
    Err(CloseError::InUse {
      other_holders: 1,
      holders: 2,
    }),
    "another holder is the only refusal"
  );
  assert!(
    matches!(state, WorkspaceState::Open { .. }),
    "a refused close changes nothing"
  );

  let mut state = WorkspaceState::Open {
    holders: BTreeSet::from(["agent-a".to_string()]),
  };
  begin_close(&mut state, "agent-a").expect("the only holder may close");
  assert_eq!(
    state,
    WorkspaceState::Closing {
      owner: "agent-a".to_string()
    }
  );
  // Retrying, or another agent asking for the workspace it is closing anyway,
  // joins the accepted transition instead of being terminal.
  begin_close(&mut state, "agent-a").expect("a retry joins the close");
  begin_close(&mut state, "agent-b").expect("a closing workspace is not a refusal");
}

#[test]
fn a_second_agent_becomes_another_holder_of_one_registration() {
  let dir = project("ws-lease-holders", None, None);
  let registry = Registry::new();
  let first = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("agent a opens");
  assert_eq!(first.lifecycle, WorkspaceLifecycle::Open);
  assert_eq!(first.holder_count, 1);

  let second = registry
    .open_for("agent-b", &open(&dir), None)
    .expect("agent b leases the same workspace");
  assert_eq!(second.holder_count, 2);
  assert_eq!(
    registry.identity(&first.name),
    registry.identity(&second.name),
    "a second holder does not replace the registration"
  );

  let repeat = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("the same agent repeats idempotently");
  assert_eq!(repeat.holder_count, 2, "one agent holds exactly one lease");
  assert_eq!(
    registry
      .status(&named(&first.name))
      .expect("status")
      .holder_count,
    2
  );
}

#[test]
fn a_close_refused_for_another_holder_changes_nothing() {
  let dir = project("ws-lease-in-use", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("agent a opens");
  registry
    .open_for("agent-b", &open(&dir), None)
    .expect("agent b opens");

  let error = registry
    .begin_close(&opened.name, "agent-a")
    .expect_err("another holder refuses the close");
  assert_eq!(error.code.as_str(), "precondition_failed");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], REASON_WS_IN_USE);
  assert_eq!(data["holder_count"], 1, "the other holders, not the caller");
  assert_eq!(data["holders"], 2, "the total for logs");

  // Nothing moved: the state, the binding and the admitted work are untouched.
  let status = registry.status(&named(&opened.name)).expect("status");
  assert_eq!(status.lifecycle, WorkspaceLifecycle::Open);
  assert_eq!(status.holder_count, 2);
  assert!(registry.resolve(&opened.name, "a.ts").is_ok());
  assert!(registry.begin_work(&opened.name).expect("open").is_some());
}

#[test]
fn the_only_holder_moves_the_workspace_to_closing_and_new_work_is_refused() {
  let dir = project("ws-lease-closing", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");

  let admission = registry
    .begin_close(&opened.name, "agent-a")
    .expect("the only holder may close");
  assert!(admission.start, "the first close owns the cleanup");
  assert_eq!(admission.info.lifecycle, WorkspaceLifecycle::Closing);
  assert_eq!(admission.info.holder_count, 0);

  // Status and list keep answering; every kind of new work is refused before
  // it can start anything.
  let status = registry
    .status(&named(&opened.name))
    .expect("status answers");
  assert_eq!(status.lifecycle, WorkspaceLifecycle::Closing);
  assert_eq!(
    registry.list().workspaces[0].lifecycle,
    WorkspaceLifecycle::Closing
  );
  let error = registry
    .begin_work(&opened.name)
    .expect_err("a closing workspace accepts no work");
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(REASON_WS_CLOSING));
  assert_eq!(
    registry
      .lease(&opened.name, "agent-b")
      .expect_err("a closing workspace accepts no lease")
      .reason(),
    Some(REASON_WS_CLOSING)
  );
  assert_eq!(
    registry
      .open_for("agent-b", &open(&dir), None)
      .expect_err("open joins the refusal")
      .reason(),
    Some(REASON_WS_CLOSING)
  );
  assert_eq!(
    registry
      .reload(&named(&opened.name))
      .expect_err("a reload is new work")
      .reason(),
    Some(REASON_WS_CLOSING)
  );

  // The answer to a successful close is the record it ended.
  admission.job.finish(WorkspaceCloseReport {
    name: opened.name.clone(),
    registration: admission.registration,
    mcp: None,
    complete: true,
  });
  assert!(registry.finish_close(&opened.name, admission.registration));
  assert_eq!(
    registry
      .status(&named(&opened.name))
      .expect_err("a closed name is unknown")
      .code
      .as_str(),
    "ws_unknown"
  );
}

#[test]
fn retrying_a_close_while_closing_joins_the_same_job() {
  let dir = project("ws-lease-join", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");
  let first = registry
    .begin_close(&opened.name, "agent-a")
    .expect("admitted");
  let second = registry
    .begin_close(&opened.name, "agent-a")
    .expect("a retry is not already_closing");
  assert!(!second.start);
  assert!(Arc::ptr_eq(&first.job, &second.job));
  assert_eq!(second.registration, first.registration);
}

#[test]
fn a_reopened_generation_cannot_join_the_closer_of_the_one_it_replaced() {
  let dir = project("ws-lease-registration", None, None);
  let registry = Registry::new();
  let first = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");
  let abandoned = registry
    .begin_close(&first.name, "agent-a")
    .expect("the first close is admitted");
  assert!(abandoned.start, "the first close owns its cleanup");

  // The worker of the old generation removes the binding before it releases its
  // own job, so the name is openable again while the old closer is still here.
  assert!(registry.finish_close(&abandoned.name, abandoned.registration));
  let reopened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("the same root is openable once the old binding is gone");
  let reopened_registration = registry
    .identity(&reopened.name)
    .expect("the reopened name resolves");
  assert_ne!(reopened_registration, abandoned.registration);

  let second = registry
    .begin_close(&reopened.name, "agent-a")
    .expect("the new registration closes on its own");
  assert!(
    second.start,
    "a new generation must not join the cleanup of the one it replaced"
  );
  assert!(!Arc::ptr_eq(&abandoned.job, &second.job));
  assert_eq!(second.registration, reopened_registration);

  // The new job is the one that ends the new registration.
  second.job.finish(WorkspaceCloseReport {
    name: reopened.name.clone(),
    registration: second.registration,
    mcp: None,
    complete: true,
  });
  assert!(registry.finish_close(&reopened.name, second.registration));
  assert!(registry.status(&named(&reopened.name)).is_err());

  // The old worker's release only drops the entry it owns.
  registry.release_close_job(&abandoned.name, abandoned.registration, &abandoned.job);
}

#[test]
fn a_failed_close_stays_closing_and_a_retry_starts_a_new_job() {
  let dir = project("ws-lease-retry", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");
  let first = registry
    .begin_close(&opened.name, "agent-a")
    .expect("admitted");
  first.job.finish(WorkspaceCloseReport {
    name: opened.name.clone(),
    registration: first.registration,
    mcp: None,
    complete: false,
  });

  let status = registry
    .status(&named(&opened.name))
    .expect("a failed close keeps the record");
  assert_eq!(status.lifecycle, WorkspaceLifecycle::Closing);

  let retry = registry
    .begin_close(&opened.name, "agent-a")
    .expect("a failed close is retryable");
  assert!(retry.start, "a finished failed job is not a running one");
  assert!(!Arc::ptr_eq(&first.job, &retry.job));

  retry.job.finish(WorkspaceCloseReport {
    name: opened.name.clone(),
    registration: retry.registration,
    mcp: None,
    complete: true,
  });
  assert!(registry.finish_close(&opened.name, retry.registration));
  assert!(registry.status(&named(&opened.name)).is_err());
}

#[test]
fn releasing_a_holder_keeps_the_workspace_open_while_another_remains() {
  let dir = project("ws-lease-release", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open a");
  registry
    .open_for("agent-b", &open(&dir), None)
    .expect("open b");

  let mut released = registry.release_agent("agent-a");
  assert_eq!(released.len(), 1);
  let item = released.pop().expect("one workspace held a lease");
  assert_eq!(item.name, opened.name);
  assert_eq!(item.holder_count, 1);
  assert!(item.admission.is_none(), "another holder keeps it open");
  assert_eq!(
    registry
      .status(&named(&opened.name))
      .expect("status")
      .lifecycle,
    WorkspaceLifecycle::Open
  );

  // Releasing an agent that holds nothing is a no-op, not an error.
  assert!(registry.release_agent("agent-a").is_empty());
}

#[test]
fn releasing_the_last_lease_admits_the_close() {
  let dir = project("ws-lease-last", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");

  let mut released = registry.release_agent("agent-a");
  let item = released.pop().expect("the lease was dropped");
  let admission = item
    .admission
    .expect("the last lease admits the close in the same section");
  assert!(admission.start);
  assert_eq!(item.holder_count, 0);
  assert_eq!(
    registry
      .status(&named(&opened.name))
      .expect("status")
      .lifecycle,
    WorkspaceLifecycle::Closing,
    "no open workspace is left without holders"
  );
  assert_eq!(
    registry
      .begin_work(&opened.name)
      .expect_err("closing refuses work")
      .reason(),
    Some(REASON_WS_CLOSING)
  );
}

#[tokio::test]
async fn closing_drains_admitted_work_before_the_binding_is_removed() {
  let dir = project("ws-lease-drain", None, None);
  let registry = Arc::new(Registry::new());
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");

  let work = registry
    .begin_work(&opened.name)
    .expect("work is admitted")
    .expect("registered");
  let admission = registry
    .begin_close(&opened.name, "agent-a")
    .expect("admitted");

  let draining = {
    let activity = Arc::clone(&admission.activity);
    tokio::spawn(async move { activity.drained().await })
  };
  tokio::task::yield_now().await;
  assert!(
    !draining.is_finished(),
    "an admitted operation is not exited by the close"
  );
  assert_eq!(
    registry
      .begin_work(&opened.name)
      .expect_err("admission already happened")
      .reason(),
    Some(REASON_WS_CLOSING)
  );

  drop(work);
  tokio::time::timeout(Duration::from_secs(5), draining)
    .await
    .expect("the drain finishes when the work ends")
    .expect("drain task");
}

#[tokio::test]
async fn drained_trusts_the_atomic_count_over_stale_watch_publications() {
  let activity = Arc::new(Activity::default());
  let guard = activity.enter();
  // A stale zero publication while a guard is alive must not look drained.
  activity.changed.send_replace(0);
  assert!(
    tokio::time::timeout(Duration::from_millis(50), activity.drained())
      .await
      .is_err(),
    "a stale zero publication must not let the drain return early"
  );
  drop(guard);
  // A stale nonzero publication after the last guard left must not hide that
  // the active count is already zero.
  activity.changed.send_replace(7);
  tokio::time::timeout(Duration::from_millis(50), activity.drained())
    .await
    .expect("a stale nonzero publication must not strand the drain");
  // With zero active work no further publication is needed.
  tokio::time::timeout(Duration::from_millis(50), activity.drained())
    .await
    .expect("zero active work returns immediately");
}

#[tokio::test]
async fn a_late_batch_release_reports_the_registration_it_closed() {
  use sigil_protocol::rpc::workspace::WorkspaceReleaseOutcome;

  let registry = Registry::new();
  let x_dir = project("ws-release-batch-x", None, None);
  let y_dir = project("ws-release-batch-y", None, None);
  let x = registry
    .open_for("agent-a", &open_as(&x_dir, "x"), None)
    .expect("open x");
  let y = registry
    .open_for("agent-a", &open_as(&y_dir, "y"), None)
    .expect("open y");
  let x_token = x.registration.clone().expect("x registration token");
  let y_token = y.registration.clone().expect("y registration token");
  assert_ne!(x_token, y_token);

  // Keep y draining so the batch answer arrives only after x has closed and
  // its name has been reopened with a new registration.
  let y_work = registry
    .begin_work("y")
    .expect("y registered")
    .expect("y admits work");
  let released = registry.release_agent("agent-a");
  assert_eq!(released.len(), 2);
  let x_index = released
    .iter()
    .position(|item| item.name == "x")
    .expect("x released");
  let y_index = released
    .iter()
    .position(|item| item.name == "y")
    .expect("y released");
  let x_admission = released[x_index].admission.as_ref().expect("x closes");
  assert!(x_admission.start);
  x_admission.job.finish(WorkspaceCloseReport {
    name: "x".to_string(),
    registration: x_admission.registration,
    mcp: None,
    complete: true,
  });
  assert!(registry.finish_close("x", x_admission.registration));
  let reopened = registry
    .open_for("agent-a", &open_as(&x_dir, "x"), None)
    .expect("reopen x while y drains");
  assert_ne!(reopened.registration.as_deref(), Some(x_token.as_str()));

  let deadline = std::time::Instant::now() + Duration::from_millis(50);
  let x_settled = super::close::settle(&released[x_index], deadline).await;
  assert_eq!(x_settled.outcome, WorkspaceReleaseOutcome::Closed);
  assert_eq!(
    x_settled.registration.as_deref(),
    Some(x_token.as_str()),
    "the late reply names the registration it closed, not the reopened one"
  );
  let y_settled = super::close::settle(&released[y_index], deadline).await;
  assert_eq!(y_settled.outcome, WorkspaceReleaseOutcome::Closing);
  assert_eq!(y_settled.registration, None);
  assert_eq!(
    registry.registration_token("x").as_deref(),
    reopened.registration.as_deref(),
    "the stale batch answer left the reopened binding in place"
  );

  // Finish y's cleanup so the test leaves no pending close behind.
  drop(y_work);
  let y_admission = released[y_index].admission.as_ref().expect("y admission");
  y_admission.job.finish(WorkspaceCloseReport {
    name: "y".to_string(),
    registration: y_admission.registration,
    mcp: None,
    complete: true,
  });
  assert!(registry.finish_close("y", y_admission.registration));
}

#[test]
fn a_release_after_a_failed_close_resumes_it() {
  let dir = project("ws-lease-release-retry", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");
  let first = registry
    .release_agent("agent-a")
    .pop()
    .and_then(|item| item.admission)
    .expect("the last lease admits the close");
  assert!(first.start);
  first.job.finish(WorkspaceCloseReport {
    name: opened.name.clone(),
    registration: first.registration,
    mcp: None,
    complete: false,
  });

  // The agent holds no lease any more, but the retry hook still finds the close
  // it owns: an empty release would leave a failed close with no worker.
  let mut retried = registry.release_agent("agent-a");
  let item = retried.pop().expect("the closing workspace is reported");
  let admission = item.admission.expect("the retry resumes the cleanup");
  assert!(
    admission.start,
    "a finished failed job is resumed, not joined"
  );
  assert_eq!(item.holder_count, 0);

  admission.job.finish(WorkspaceCloseReport {
    name: opened.name.clone(),
    registration: admission.registration,
    mcp: None,
    complete: true,
  });
  assert!(registry.finish_close(&opened.name, admission.registration));
  assert!(registry.status(&named(&opened.name)).is_err());
}

#[test]
fn a_release_joins_a_close_that_is_still_running() {
  let dir = project("ws-lease-release-join", None, None);
  let registry = Registry::new();
  let opened = registry
    .open_for("agent-a", &open(&dir), None)
    .expect("open");
  let first = registry
    .release_agent("agent-a")
    .pop()
    .and_then(|item| item.admission)
    .expect("the last lease admits the close");

  let mut retried = registry.release_agent("agent-a");
  let admission = retried
    .pop()
    .and_then(|item| item.admission)
    .expect("the retry joins");
  assert!(!admission.start);
  assert!(Arc::ptr_eq(&first.job, &admission.job));
  assert_eq!(
    registry
      .status(&named(&opened.name))
      .expect("status")
      .lifecycle,
    WorkspaceLifecycle::Closing
  );
}

/// The commands one MCP configuration lists, in order.
fn commands(workspace: &McpWorkspace) -> Vec<&str> {
  workspace
    .servers
    .iter()
    .map(|server| server.command.as_str())
    .collect()
}

#[test]
fn a_selective_mcp_reload_commits_only_the_names_it_reconciled() {
  let dir = project(
    "ws-mcp-selective",
    None,
    Some(r#"{"mcpServers":{"alpha":{"command":"alpha"},"beta":{"command":"beta"}}}"#),
  );
  let registry = Registry::new();
  registry.open(&open_as(&dir, "proj")).expect("open");

  std::fs::write(
    dir.join(".mcp.json"),
    r#"{"mcpServers":{"alpha":{"command":"alpha2"},"beta":{"command":"beta2"},"gamma":{"command":"gamma"}}}"#,
  )
  .expect("write");

  let alpha = vec!["alpha".to_string()];
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  assert_eq!(
    commands(staged.current()),
    ["alpha2", "beta2", "gamma"],
    "the file's view is what the caller diffs, selected or not"
  );
  registry
    .commit_mcp_reload(&staged, Some(alpha.as_slice()))
    .expect("commit");

  // Only the reconciled entry moved: beta's change and the added server stay
  // pending, because nothing started or stopped them.
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha2", "beta"]
  );

  // The next reload of beta sees its own delta instead of `unchanged`, which is
  // what a whole-table commit would have hidden from it.
  let beta = vec!["beta".to_string()];
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  assert_eq!(commands(staged.previous()), ["alpha2", "beta"]);
  assert_eq!(commands(staged.current()), ["alpha2", "beta2", "gamma"]);
  registry
    .commit_mcp_reload(&staged, Some(beta.as_slice()))
    .expect("commit");
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha2", "beta2"],
    "the second selective reload installs its own entry and nothing else"
  );

  // An all-servers reload is the only one that installs the added entry.
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  registry
    .commit_mcp_reload(&staged, None)
    .expect("all servers");
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha2", "beta2", "gamma"]
  );
}

#[test]
fn an_unselected_mcp_removal_stays_pending_for_its_own_reload() {
  let dir = project(
    "ws-mcp-removal",
    None,
    Some(r#"{"mcpServers":{"alpha":{"command":"alpha"},"beta":{"command":"beta"}}}"#),
  );
  let registry = Registry::new();
  registry.open(&open_as(&dir, "proj")).expect("open");

  std::fs::write(
    dir.join(".mcp.json"),
    r#"{"mcpServers":{"alpha":{"command":"alpha"}}}"#,
  )
  .expect("write");

  let alpha = vec!["alpha".to_string()];
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  registry
    .commit_mcp_reload(&staged, Some(alpha.as_slice()))
    .expect("commit");
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha", "beta"],
    "a removal this reload did not reconcile is not applied"
  );

  let beta = vec!["beta".to_string()];
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  assert_eq!(
    commands(staged.previous()),
    ["alpha", "beta"],
    "the removal is still visible to the reload that names it"
  );
  registry
    .commit_mcp_reload(&staged, Some(beta.as_slice()))
    .expect("commit");
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha"],
    "the selected removal leaves the applied configuration"
  );
}

#[test]
fn a_prepared_mcp_reload_cannot_install_into_a_reopened_workspace() {
  let dir = project(
    "ws-mcp-stale",
    None,
    Some(r#"{"mcpServers":{"alpha":{"command":"alpha"}}}"#),
  );
  let registry = Registry::new();
  registry.open(&open_as(&dir, "proj")).expect("open");

  std::fs::write(
    dir.join(".mcp.json"),
    r#"{"mcpServers":{"beta":{"command":"beta"}}}"#,
  )
  .expect("write");

  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  registry.close(&named("proj")).expect("close");
  registry.open(&open_as(&dir, "proj")).expect("reopen");

  let error = registry
    .commit_mcp_reload(&staged, None)
    .expect_err("a parse of the previous generation installs nothing");
  assert_eq!(error.reason(), Some(mcp::REASON_STALE_REGISTRATION));
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["beta"],
    "the reopened registration keeps the configuration its own open read"
  );
}

#[test]
fn registration_tokens_distinguish_reopen_reload_and_restart() {
  let dir = project("ws-registration-token", None, None);
  let registry = Registry::new();
  let opened = registry.open(&open_as(&dir, "proj")).expect("open");
  let first = opened
    .registration
    .clone()
    .expect("a wire registration token");

  // Reopen the same name at the same root: same path, new registration.
  registry.close(&named("proj")).expect("close");
  let reopened = registry.open(&open_as(&dir, "proj")).expect("reopen");
  let second = reopened
    .registration
    .clone()
    .expect("reopened registration token");
  assert_ne!(
    first, second,
    "same-name same-root reopen is a new registration"
  );
  assert!(second.starts_with(first.split(':').next().unwrap()));

  // A service reload is a new generation too.
  let reloaded = registry.reload(&named("proj")).expect("reload");
  let third = reloaded
    .info
    .registration
    .clone()
    .expect("reloaded registration token");
  assert_ne!(second, third, "reload is a new registration");

  // A restarted process starts its counter at zero again; the process
  // instance component must still distinguish the old token from the new one.
  let restarted = Registry::new();
  let after_restart = restarted
    .open(&open_as(&dir, "proj"))
    .expect("open after restart");
  let fourth = after_restart
    .registration
    .clone()
    .expect("restarted registration token");
  assert_ne!(first, fourth);
  assert_ne!(third, fourth);
  assert_ne!(
    first.split(':').next(),
    fourth.split(':').next(),
    "tokens carry a fresh process-instance component"
  );
}

#[test]
fn a_stale_registration_token_is_refused_for_work_after_reopen() {
  let dir = project("ws-stale-work", None, None);
  let registry = Registry::new();
  let opened = registry.open(&open_as(&dir, "proj")).expect("open");
  let old = opened.registration.clone().expect("token");
  assert!(
    registry
      .begin_work_for("proj", Some(&old))
      .expect("current binding")
      .is_some()
  );

  registry.close(&named("proj")).expect("close");
  let reopened = registry
    .open(&open_as(&dir, "proj"))
    .expect("reopen same name and root");
  let current = reopened.registration.clone().expect("new token");
  assert_ne!(old, current);

  let error = registry
    .begin_work_for("proj", Some(&old))
    .expect_err("an old same-root binding must not run against the new registration");
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(REASON_STALE_BINDING));
  assert!(
    registry
      .begin_work_for("proj", Some(&current))
      .expect("new binding")
      .is_some(),
    "the new registration accepts its own resolved token"
  );

  let error = registry
    .status_snapshot_for("proj", None, Some(&old))
    .expect_err("old token is stale");
  assert_eq!(error.reason(), Some(REASON_STALE_BINDING));
  registry
    .status_snapshot_for("proj", None, Some(&current))
    .expect("current token verifies");

  // A service reload is another generation: work bound to the pre-reload
  // token is stale, while the new token is admitted.
  let reloaded = registry.reload(&named("proj")).expect("reload");
  let reloaded_token = reloaded.info.registration.clone().expect("reloaded token");
  assert_ne!(current, reloaded_token);
  let error = registry
    .begin_work_for("proj", Some(&current))
    .expect_err("reload invalidates work bound to the old registration");
  assert_eq!(error.reason(), Some(REASON_STALE_BINDING));
  assert!(
    registry
      .begin_work_for("proj", Some(&reloaded_token))
      .expect("reloaded binding")
      .is_some()
  );
  assert_eq!(
    registry
      .status_snapshot_for("missing", None, Some(&current))
      .expect_err("unknown stays unknown")
      .code
      .as_str(),
    "ws_unknown"
  );
}

#[test]
fn a_delayed_close_or_reload_cannot_touch_a_reopened_registration() {
  let dir = project("ws-stale-control", None, None);
  let registry = Registry::new();
  let opened = registry.open(&open_as(&dir, "proj")).expect("open");
  let old = opened.registration.clone().expect("token");
  registry.close(&named("proj")).expect("close");
  let reopened = registry.open(&open_as(&dir, "proj")).expect("reopen");
  let current = reopened.registration.clone().expect("new token");

  let error = registry
    .begin_close_for("proj", ANONYMOUS_AGENT, Some(&old))
    .expect_err("an old close must not close the reopened registration");
  assert_eq!(error.reason(), Some(REASON_STALE_BINDING));
  assert_eq!(
    registry
      .status(&named("proj"))
      .expect("still open")
      .lifecycle,
    WorkspaceLifecycle::Open,
    "a refused stale close changed nothing"
  );

  let error = registry
    .reload_for(&named("proj"), None, Some(&old))
    .expect_err("an old reload must not replace the reopened configuration");
  assert_eq!(error.reason(), Some(REASON_STALE_BINDING));
  assert_eq!(
    registry.registration_token("proj").as_deref(),
    Some(current.as_str())
  );

  let error = registry
    .status_snapshot_for("proj", None, Some(&old))
    .expect_err("an old status answer must not describe the new registration");
  assert_eq!(error.reason(), Some(REASON_STALE_BINDING));
  let (snapshot, _) = registry
    .status_snapshot_for("proj", None, Some(&current))
    .expect("current status verifies");
  assert_eq!(
    snapshot.info.registration.as_deref(),
    Some(current.as_str())
  );

  let admission = registry
    .begin_close_for("proj", ANONYMOUS_AGENT, Some(&current))
    .expect("current binding may close");
  assert_eq!(admission.registration, registry.identity("proj").unwrap());
  assert_eq!(
    admission.info.registration.as_deref(),
    Some(current.as_str()),
    "the closing answer keeps the token it stopped admitting"
  );
}

#[test]
fn a_selective_node_mcp_reload_leaves_the_other_servers_pending() {
  let dir = temp_dir("ws-node-mcp-selective");
  let source = dir.join("weaved.toml");
  std::fs::write(
    &source,
    concat!(
      "[mcp.servers.alpha]\n",
      "command = \"alpha\"\n",
      "\n[mcp.servers.beta]\n",
      "command = \"beta\"\n",
    ),
  )
  .expect("write node config");
  let registry = Registry::with_node_mcp(
    crate::config::EnvironmentConfig::default(),
    Some(source.clone()),
    Vec::new(),
  );
  let staged = registry
    .prepare_node_mcp_reload()
    .expect("prepare the node table");
  registry
    .commit_mcp_reload(&staged, None)
    .expect("read the table once");

  std::fs::write(
    &source,
    concat!(
      "[mcp.servers.alpha]\n",
      "command = \"alpha2\"\n",
      "\n[mcp.servers.beta]\n",
      "command = \"beta2\"\n",
    ),
  )
  .expect("rewrite node config");

  let alpha = vec!["alpha".to_string()];
  let staged = registry.prepare_node_mcp_reload().expect("prepare");
  assert_eq!(commands(staged.current()), ["alpha2", "beta2"]);
  registry
    .commit_mcp_reload(&staged, Some(alpha.as_slice()))
    .expect("commit");
  assert_eq!(
    commands(&registry.node_mcp()),
    ["alpha2", "beta"],
    "the node scope keeps an unselected entry exactly as it was"
  );

  let beta = vec!["beta".to_string()];
  let staged = registry.prepare_node_mcp_reload().expect("prepare");
  assert_eq!(commands(staged.previous()), ["alpha2", "beta"]);
  registry
    .commit_mcp_reload(&staged, Some(beta.as_slice()))
    .expect("commit");
  assert_eq!(commands(&registry.node_mcp()), ["alpha2", "beta2"]);
}

#[cfg(unix)]
fn fixture_manager(dir: &Path, name: &str, body: &str) -> String {
  use std::os::unix::fs::PermissionsExt;
  let script = dir.join(name);
  std::fs::write(&script, format!("#!/bin/sh\n{body}\n")).expect("write fixture manager");
  std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))
    .expect("chmod fixture manager");
  script.to_string_lossy().into_owned()
}

#[cfg(target_os = "linux")]
#[test]
fn mise_reload_distinguishes_config_edits_same_export_and_effective_changes() {
  let dir = temp_dir("ws-attune-mise");
  let project = dir.join("project");
  std::fs::create_dir(&project).unwrap();
  let script = fixture_manager(
    &dir,
    "fixture-mise",
    r#"printf '%s' "$*" > invoke.log
printf 'auto=%s hooks=%s' "$MISE_AUTO_INSTALL" "$MISE_NO_HOOKS" > env.log
[ -f reject ] && { echo 'Config files in this directory are not trusted' >&2; exit 1; }
exec cat env.json"#,
  );
  std::fs::write(project.join("env.json"), r#"{"A":"1","PATH":"/mise/bin"}"#).unwrap();
  std::fs::write(project.join("mise.toml"), "[env]\nA = \"1\"\n").unwrap();
  let registry = Registry::with_environment(EnvironmentConfig {
    mise: true,
    mise_bin: Some(script),
    mise_timeout_ms: 5_000,
    ..EnvironmentConfig::default()
  });
  let info = registry.open(&open_as(&project, "proj")).expect("open");
  let wire = info.environment.as_ref().expect("environment reported");
  assert!(!wire.direnv);
  assert_eq!(
    wire.status,
    sigil_protocol::rpc::workspace::EnvironmentStatus::Resolved
  );
  assert_eq!(
    std::fs::read_to_string(project.join("invoke.log")).unwrap(),
    "env --json"
  );
  assert_eq!(
    std::fs::read_to_string(project.join("env.log")).unwrap(),
    "auto=false hooks=1",
    "mise must not auto-install or run config hooks from ws_open"
  );
  let environment = registry.environment("proj").unwrap();
  assert_eq!(environment.source, EnvironmentSource::Mise);
  assert_eq!(environment.lookup("A"), Some("1"));
  assert_eq!(environment.lookup("PATH"), Some("/mise/bin"));
  let admitted = registry.shell_admit(None, &project, None).unwrap().unwrap();
  let first_source = admitted.source.clone();
  let first_token = registry.registration_token("proj").unwrap();

  // A config-file edit that exports the same map is pending, then clears on
  // reload without retiring the borrowing shell's environment source.
  std::fs::write(project.join("mise.toml"), "[env]\nA = \"1\"\n# edited\n").unwrap();
  let reopened = registry.reload(&named("proj")).expect("same-export reload");
  assert_ne!(
    reopened.info.registration.as_deref(),
    Some(first_token.as_str())
  );
  let same = registry.environment("proj").unwrap();
  assert!(environment.same_effective(&same));
  let after_same = registry.shell_admit(None, &project, None).unwrap().unwrap();
  assert!(
    first_source.same_as(&after_same.source),
    "same export must not rotate a live environment generation"
  );

  // Overwriting a variable through mise changes the effective generation.
  std::fs::write(
    project.join("env.json"),
    r#"{"A":"2","PATH":"/mise/bin","NEW":"x"}"#,
  )
  .unwrap();
  registry.reload(&named("proj")).expect("changed reload");
  let changed = registry.environment("proj").unwrap();
  assert_eq!(changed.lookup("A"), Some("2"));
  assert_eq!(changed.lookup("NEW"), Some("x"));
  let after_changed = registry.shell_admit(None, &project, None).unwrap().unwrap();
  assert!(
    !first_source.same_as(&after_changed.source),
    "an effective change retires the borrowing shell source"
  );

  // A null export deletes a variable from the applied environment.
  std::fs::write(project.join("env.json"), r#"{"A":null,"NEW":"2"}"#).unwrap();
  registry.reload(&named("proj")).expect("delete reload");
  let deleted = registry.environment("proj").unwrap();
  assert!(!deleted.env.contains_key("A"));
  assert!(deleted.is_unset("A"));
  assert_eq!(deleted.lookup("NEW"), Some("2"));
  let deleted_source = registry
    .shell_admit(None, &project, None)
    .unwrap()
    .unwrap()
    .source
    .clone();

  // A failed reload keeps the old environment, registration and shell source.
  let token = registry.registration_token("proj").unwrap();
  std::fs::write(project.join("reject"), b"").unwrap();
  std::fs::write(project.join("env.json"), r#"{"NEW":"3"}"#).unwrap();
  let error = registry
    .reload(&named("proj"))
    .expect_err("untrusted reload");
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::EnvironmentUntrusted
  );
  let kept = registry.environment("proj").unwrap();
  assert_eq!(kept.lookup("NEW"), Some("2"));
  assert!(kept.is_unset("A"));
  assert_eq!(
    registry.registration_token("proj").as_deref(),
    Some(token.as_str())
  );
  let after_failed = registry.shell_admit(None, &project, None).unwrap().unwrap();
  assert!(deleted_source.same_as(&after_failed.source));
}

#[cfg(target_os = "linux")]
#[test]
fn selective_mcp_reload_does_not_resolve_or_rotate_the_environment() {
  let dir = temp_dir("ws-attune-service");
  let project = dir.join("project");
  std::fs::create_dir(&project).unwrap();
  let script = fixture_manager(&dir, "fixture-mise", "exec cat env.json");
  std::fs::write(project.join("env.json"), r#"{"A":"1"}"#).unwrap();
  let registry = Registry::with_environment(EnvironmentConfig {
    mise: true,
    mise_bin: Some(script),
    ..EnvironmentConfig::default()
  });
  registry.open(&open_as(&project, "proj")).unwrap();
  let before = registry.shell_admit(None, &project, None).unwrap().unwrap();
  std::fs::write(project.join("env.json"), r#"{"A":"2"}"#).unwrap();
  std::fs::write(
    project.join(".mcp.json"),
    r#"{"mcpServers":{"files":{"command":"fake"}}}"#,
  )
  .unwrap();
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  registry.commit_mcp_reload(&staged, None).expect("commit");
  assert_eq!(registry.environment("proj").unwrap().lookup("A"), Some("1"));
  let after = registry.shell_admit(None, &project, None).unwrap().unwrap();
  assert!(before.source.same_as(&after.source));
}

#[cfg(unix)]
#[test]
fn node_cwd_environment_chooses_the_deepest_open_workspace() {
  let dir = temp_dir("ws-attune-nested");
  let parent = dir.join("parent");
  let child = parent.join("child");
  std::fs::create_dir_all(&child).unwrap();
  let script = fixture_manager(&dir, "fixture-mise", "exec cat env.json");
  std::fs::write(parent.join("env.json"), r#"{"MARK":"parent"}"#).unwrap();
  std::fs::write(child.join("env.json"), r#"{"MARK":"child"}"#).unwrap();
  let registry = Registry::with_environment(EnvironmentConfig {
    mise: true,
    mise_bin: Some(script),
    ..EnvironmentConfig::default()
  });
  registry.open(&open_as(&parent, "parent")).unwrap();
  registry.open(&open_as(&child, "child")).unwrap();
  let (name, environment) = registry
    .environment_for_path(&child.join("file.txt"))
    .unwrap();
  assert_eq!(name, "child");
  assert_eq!(environment.lookup("MARK"), Some("child"));
  let (name, environment) = registry
    .environment_for_path(&parent.join("other.txt"))
    .unwrap();
  assert_eq!(name, "parent");
  assert_eq!(environment.lookup("MARK"), Some("parent"));
  registry.close(&named("child")).unwrap();
  let (name, environment) = registry
    .environment_for_path(&child.join("file.txt"))
    .unwrap();
  assert_eq!(name, "parent");
  assert_eq!(environment.lookup("MARK"), Some("parent"));
}

#[cfg(target_os = "linux")]
#[test]
fn direnv_null_export_records_a_deletion_and_untrusted_open_fails_closed() {
  let dir = temp_dir("ws-attune-direnv");
  let project = dir.join("project");
  std::fs::create_dir(&project).unwrap();
  let script = fixture_manager(
    &dir,
    "fixture-direnv",
    r#"[ -f reject ] && { echo 'direnv: error .envrc is blocked. Run `direnv allow`' >&2; exit 1; }
exec cat env.json"#,
  );
  std::fs::write(project.join("env.json"), r#"{"KEEP":"x","OLD":null}"#).unwrap();
  let registry = Registry::with_environment(EnvironmentConfig {
    direnv: true,
    direnv_bin: Some(script),
    ..EnvironmentConfig::default()
  });
  registry.open(&open_as(&project, "proj")).unwrap();
  let environment = registry.environment("proj").unwrap();
  assert_eq!(environment.source, EnvironmentSource::Direnv);
  assert!(environment.direnv);
  assert_eq!(environment.lookup("KEEP"), Some("x"));
  assert!(environment.is_unset("OLD"));
  let second = dir.join("second");
  std::fs::create_dir(&second).unwrap();
  std::fs::write(second.join("reject"), b"").unwrap();
  let error = registry
    .open(&open_as(&second, "second"))
    .expect_err("untrusted open");
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::EnvironmentUntrusted
  );
  assert!(error.message.contains("direnv"));
}
