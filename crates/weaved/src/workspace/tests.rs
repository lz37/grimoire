use super::*;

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
    assert_eq!(names(&registry.list().workspaces), [info.name]);

    // The same open repeated is still a registration attempt, not a lookup:
    // answering it with the existing record would hide a caller that thinks
    // it created something.
    let again = registry
        .open(&open(&dir))
        .expect_err("reopening the same root");
    assert_eq!(again.code.as_str(), "ws_path_taken");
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
        outcomes.iter().filter(|outcome| outcome.is_ok()).count(),
        1,
        "exactly one open may register the root: {outcomes:?}"
    );
    for outcome in outcomes.iter().filter_map(|outcome| outcome.as_ref().err()) {
        assert!(
            matches!(
                outcome.code,
                ErrorCode::WsNameTaken | ErrorCode::WsPathTaken
            ),
            "{outcome:?}"
        );
    }
    assert_eq!(registry.list().workspaces.len(), 1);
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
    registry.open(&open(&dir)).expect("open");
    let error = registry
        .open(&open(&link))
        .expect_err("same root through a link");
    assert_eq!(error.code.as_str(), "ws_path_taken");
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

    std::io::Write::write_all(&mut writer, br#"{"servers":{"old":{}}}"#)
        .expect("release old reload");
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
    assert_eq!(closed.info, opened);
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
