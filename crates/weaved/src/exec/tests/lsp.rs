use super::*;

#[cfg(unix)]
#[tokio::test]
async fn opening_reading_and_running_commands_never_start_a_server() {
  let dir = temp_dir("exec-lsp-noexec");
  std::fs::create_dir_all(dir.join("src")).expect("create");
  std::fs::write(dir.join("src").join("a.rs"), "fn main() {}\n").expect("write");
  let marker = dir.join("started");
  let config = serde_json::json!({
      "rust-analyzer": {
          "command": "sh",
          "args": ["-c", format!("touch {}", marker.display())],
      }
  });
  std::fs::write(
    dir.join(".lsp.json"),
    serde_json::json!({ "servers": config }).to_string(),
  )
  .expect("write lsp config");

  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  assert_eq!(info.lsp[0].server, "rust-analyzer");
  assert_eq!(
    info.lsp[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped,
    "opening names the server and starts nothing"
  );

  let served = std::fs::canonicalize(&dir)
    .expect("canonical")
    .join("src")
    .join("a.rs")
    .to_string_lossy()
    .into_owned();
  for (id, method, params) in [
    ("s1", METHOD_FS_STAT, serde_json::json!({ "path": served })),
    (
      "r1",
      METHOD_FS_READ,
      serde_json::json!({ "path": served, "selector": ["1-10"] }),
    ),
    (
      "g1",
      METHOD_SEARCH_GREP,
      serde_json::json!({ "pattern": "fn", "path": served }),
    ),
    (
      "w1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": info.name }),
    ),
  ] {
    assert!(
      matches!(
        backend.execute(
          &request(id, method, params, 5_000),
          &crate::observe::Watch::default()
        ),
        Terminal::Ok(_) | Terminal::Err(_)
      ),
      "{method} answers"
    );
  }
  // A command that really runs does not start a language server either.
  let terminal = backend
    .stream(
      StreamTask {
        request: request(
          "c1",
          METHOD_SHELL_RUN,
          serde_json::json!({
              "shell": "bash",
              "command": "true",
              "workspace": info.name,
              "timeout_ms": 5_000,
          }),
          10_000,
        ),
        watch: crate::observe::Watch::new(),
        out: mpsc::channel(8).0,
        stop: StopSignal::new(),
      },
      shell::LinkContext::default(),
    )
    .expect("shell.run streams")
    .await;
  assert!(matches!(terminal, Terminal::Ok(_)), "{terminal:?}");

  std::thread::sleep(Duration::from_millis(150));
  assert!(
    !marker.exists(),
    "nothing opened, read or run may execute the configured command"
  );
}

#[cfg(unix)]
#[tokio::test]
async fn a_successful_write_queues_one_version_per_tracked_file() {
  let dir = lsp_project(
    "exec-lsp-receipt",
    serde_json::json!({ "rust-analyzer": {
            "command": "sleep",
            "args": ["30"],
            "fileTypes": [".rs"],
        } }),
  );
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);

  let mut versions = Vec::new();
  for id in ["w1", "w2"] {
    let Terminal::Ok(result) = backend.execute(
      &request(
        id,
        METHOD_FS_WRITE,
        serde_json::json!({
            "path": "src/a.rs",
            "content": "fn main() {}\n",
            "workspace": info.name,
        }),
        5_000,
      ),
      &crate::observe::Watch::default(),
    ) else {
      panic!("a write inside a workspace must succeed");
    };
    let written: sigil_protocol::rpc::fs::FsWriteResult =
      serde_json::from_value(result).expect("write shape");
    assert_eq!(written.lsp.len(), 1, "one server handles this file");
    let receipt = &written.lsp[0];
    assert_eq!(receipt.server, "rust-analyzer");
    versions.push(receipt.version);
  }
  assert_eq!(versions, vec![1, 2], "versions are monotonic per document");

  // A file no configured server handles is written and not queued.
  let Terminal::Ok(result) = backend.execute(
    &request(
      "w3",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": "notes.txt",
          "content": "text\n",
          "workspace": info.name,
      }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the write must succeed");
  };
  let written: sigil_protocol::rpc::fs::FsWriteResult =
    serde_json::from_value(result).expect("write shape");
  assert!(written.lsp.is_empty(), "no server handles .txt");

  // An absolute path outside every workspace is written and not queued.
  let outside = temp_dir("exec-lsp-outside").join("a.rs");
  let Terminal::Ok(result) = backend.execute(
    &request(
      "w4",
      METHOD_FS_WRITE,
      serde_json::json!({ "path": outside.to_string_lossy(), "content": "fn x() {}\n" }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the write must succeed");
  };
  let written: sigil_protocol::rpc::fs::FsWriteResult =
    serde_json::from_value(result).expect("write shape");
  assert_eq!(written.workspace, None);
  assert!(written.lsp.is_empty(), "no workspace, no queue");

  // The status is the live one: one server, shared by both writes.
  let Terminal::Ok(result) = backend.execute(
    &request(
      "s1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("status must answer");
  };
  let status: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
  assert_eq!(
    status.lsp[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Running
  );
  assert_eq!(
    status.status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Running
  );
  assert_eq!(
    backend.lsp.service_status(&info.name, "typescript"),
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped,
    "a server this node does not run is never started"
  );
}

#[cfg(unix)]
#[tokio::test]
async fn inline_writes_own_only_the_language_server_that_queued_their_document() {
  use serde_json::json;
  use sigil_protocol::rpc::reload::{ReloadImpactComponent, ReloadPreviewResult};

  let root = lsp_project(
    "lsp-write-owners",
    json!({
      "rust": {"command":"sleep", "args":["30"], "fileTypes":[".rs"]},
      "typescript": {"command":"sleep", "args":["30"], "fileTypes":[".ts"]},
    }),
  );
  let backend = Arc::new(NodeBackend::new(Arc::new(Shells::detect())));
  let workspace = opened(&backend, &root).name;
  let (mut dispatcher, mut answers) = linked(backend);
  for (agent, params, server) in [
    (
      "beta",
      json!({"workspace":workspace, "path":"src/a.rs", "content":"fn main() {}\n"}),
      "rust",
    ),
    (
      "charlie",
      json!({"path":root.join("src/b.ts"), "content":"export {}\n"}),
      "typescript",
    ),
  ] {
    let mut write = request(agent, METHOD_FS_WRITE, params, 5_000);
    write.agent = Some(agent.to_owned());
    let Response::Ok { result, .. } = dispatched(&mut dispatcher, &mut answers, write).await else {
      panic!("file mutation must succeed");
    };
    let receipt: FsWriteResult = serde_json::from_value(result).unwrap();
    assert_eq!(receipt.lsp.len(), 1);
    assert_eq!(receipt.lsp[0].server, server);
    assert_eq!(receipt.lsp[0].version, 1);
  }

  for (agent, server) in [("beta", "rust"), ("charlie", "typescript")] {
    let mut preview = request(
      server,
      METHOD_RELOAD_PREVIEW,
      json!({"workspace":workspace, "component":"lsp", "server":server}),
      5_000,
    );
    preview.agent = Some("alpha".to_owned());
    let Response::Ok { result, .. } = dispatched(&mut dispatcher, &mut answers, preview).await
    else {
      panic!("the reload must identify the document consumer");
    };
    let preview: ReloadPreviewResult = serde_json::from_value(result).unwrap();
    assert_eq!(preview.affected.len(), 1);
    let owner = &preview.affected[0];
    assert_eq!(owner.agent, agent);
    assert_eq!(owner.impacts.len(), 1);
    assert_eq!(owner.impacts[0].component, ReloadImpactComponent::Lsp);
    assert_eq!(owner.impacts[0].server.as_deref(), Some(server));
    assert!(owner.impacts[0].generation.is_some());
  }
}

#[cfg(unix)]
#[test]
fn a_failed_write_or_edit_starts_nothing() {
  let dir = temp_dir("exec-lsp-failed");
  std::fs::create_dir_all(dir.join("src")).expect("create");
  let marker = dir.join("started");
  std::fs::write(
    dir.join(".lsp.json"),
    serde_json::json!({
        "servers": {
            "rust-analyzer": {
                "command": "sh",
                "args": ["-c", format!("touch {}", marker.display())],
            }
        }
    })
    .to_string(),
  )
  .expect("write lsp config");
  let file = dir.join("src").join("a.rs");
  std::fs::write(&file, "one\n").expect("write");

  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);

  // A precondition that cannot hold, and an edit that matches nothing, are
  // both failures before anything could be queued.
  for (id, method, params) in [
    (
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": "src/a.rs",
          "content": "two\n",
          "precondition": { "kind": "absent" },
          "workspace": info.name,
      }),
    ),
    (
      "e1",
      METHOD_FS_EDIT,
      serde_json::json!({
          "path": "src/a.rs",
          "old_string": "absent",
          "new_string": "present",
          "replace_all": false,
          "workspace": info.name,
      }),
    ),
  ] {
    assert!(
      matches!(
        backend.execute(
          &request(id, method, params, 5_000),
          &crate::observe::Watch::default()
        ),
        Terminal::Err(_)
      ),
      "{method} must fail"
    );
  }
  std::thread::sleep(Duration::from_millis(150));
  assert!(!marker.exists(), "a failed mutation queues nothing");
  assert_eq!(
    backend.lsp.service_status(&info.name, "rust-analyzer"),
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped
  );
}

#[cfg(unix)]
#[tokio::test]
async fn a_missing_server_binary_leaves_the_write_successful_and_reports_degraded() {
  let dir = temp_dir("exec-lsp-missing");
  std::fs::create_dir_all(dir.join("src")).expect("create");
  let program = dir.join("bin").join("rust-analyzer");
  std::fs::write(
    dir.join(".lsp.json"),
    serde_json::json!({
        "servers": { "rust-analyzer": {
            "command": program.to_string_lossy(),
            "fileTypes": [".rs"],
        } }
    })
    .to_string(),
  )
  .expect("write lsp config");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);

  let Terminal::Ok(result) = backend.execute(
    &request(
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": "src/a.rs",
          "content": "fn main() {}\n",
          "workspace": info.name,
      }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the bytes are on disk whether or not a server can run");
  };
  let written: sigil_protocol::rpc::fs::FsWriteResult =
    serde_json::from_value(result).expect("write shape");
  assert!(
    written.lsp.is_empty(),
    "nothing was queued, so there is no receipt"
  );
  assert_eq!(
    std::fs::read_to_string(dir.join("src").join("a.rs")).expect("read"),
    "fn main() {}\n"
  );

  let Terminal::Ok(result) = backend.execute(
    &request(
      "s1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("status must answer");
  };
  let status: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
  assert_eq!(
    status.lsp[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Degraded
  );
  assert_eq!(
    status.status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Degraded
  );

  let terminal = streamed(
    &backend,
    request(
      "d1",
      METHOD_LSP_DIAGNOSTICS,
      serde_json::json!({ "path": "src/a.rs", "workspace": info.name }),
      10_000,
    ),
  )
  .await;
  // A server that cannot start is that section's failure: the call still
  // answers, naming the server and the reason, with no diagnostics for it.
  let Terminal::Ok(result) = terminal else {
    panic!("a whole-call failure would hide the other servers' answers");
  };
  let answer: sigil_protocol::rpc::lsp::LspDiagnosticsResult =
    serde_json::from_value(result).expect("diagnostics shape");
  assert_eq!(answer.workspace, info.name);
  assert!(
    answer.page.text.starts_with("1:## rust-analyzer"),
    "{}",
    answer.page.text
  );
  assert!(
    answer.page.text.contains("error `lsp_unavailable`"),
    "the section states the start failure: {}",
    answer.page.text
  );
  assert!(
    !answer.page.text.contains("| Line |"),
    "a server that never started has no diagnostics table: {}",
    answer.page.text
  );
}

#[cfg(unix)]
#[tokio::test]
async fn a_close_and_a_reload_stop_the_server_and_a_new_use_starts_another() {
  let dir = lsp_project(
    "exec-lsp-stop",
    serde_json::json!({ "rust-analyzer": {
            "command": "sleep",
            "args": ["30"],
            "fileTypes": [".rs"],
        } }),
  );
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let write = |id: &str| {
    backend.execute(
      &request(
        id,
        METHOD_FS_WRITE,
        serde_json::json!({
            "path": "src/a.rs",
            "content": "fn main() {}\n",
            "workspace": info.name,
        }),
        5_000,
      ),
      &crate::observe::Watch::default(),
    )
  };
  assert!(matches!(write("w1"), Terminal::Ok(_)));
  assert_eq!(
    backend.lsp.service_status(&info.name, "rust-analyzer"),
    sigil_protocol::rpc::workspace::WorkspaceStatus::Running
  );

  // A reload that takes effect stops the old process; the answer says so.
  let Terminal::Ok(result) = backend.execute(
    &request(
      "g1",
      METHOD_WORKSPACE_RELOAD,
      serde_json::json!({ "name": info.name }),
      10_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("reload must succeed");
  };
  let reloaded: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
  assert_eq!(
    reloaded.lsp[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped
  );
  assert_eq!(
    reloaded.status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped
  );

  // The next matching write starts one again, from the same configuration.
  assert!(matches!(write("w2"), Terminal::Ok(_)));
  assert_eq!(
    backend.lsp.service_status(&info.name, "rust-analyzer"),
    sigil_protocol::rpc::workspace::WorkspaceStatus::Running
  );

  // A close stops it too, and the name is gone.
  let Terminal::Ok(_) = streamed(
    &backend,
    request(
      "c1",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": info.name, "timeout_ms": 10_000 }),
      10_000,
    ),
  )
  .await
  else {
    panic!("close must succeed");
  };
  assert_eq!(
    backend.lsp.service_status(&info.name, "rust-analyzer"),
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped
  );
}

#[cfg(unix)]
#[tokio::test]
async fn a_second_server_runs_for_its_own_file_types_and_a_disabled_one_never_does() {
  let dir = temp_dir("exec-lsp-second");
  std::fs::create_dir_all(dir.join("src")).expect("create");
  let started = dir.join("typescript-started");
  let forbidden = dir.join("disabled-started");
  std::fs::write(
    dir.join(".lsp.json"),
    serde_json::json!({
        "servers": {
            "typescript": {
                "command": "sh",
                "args": [
                    "-c",
                    format!("touch {}; exec sleep 30", started.display()),
                ],
                "fileTypes": [".ts"],
                "languageId": "typescript",
            },
            "off": {
                "disabled": true,
                "command": "sh",
                "args": ["-c", format!("touch {}", forbidden.display())],
                "fileTypes": [".ts"],
            },
        }
    })
    .to_string(),
  )
  .expect("write lsp config");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);

  // Any enabled entry whose file types match starts: it is not a built-in table.
  let Terminal::Ok(result) = backend.execute(
    &request(
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": "src/a.ts",
          "content": "export const a = 1\n",
          "workspace": info.name,
      }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("the write must succeed");
  };
  let written: sigil_protocol::rpc::fs::FsWriteResult =
    serde_json::from_value(result).expect("write shape");
  assert_eq!(written.lsp.len(), 1, "the matching server queued a version");
  assert_eq!(written.lsp[0].server, "typescript");

  let began = std::time::Instant::now();
  while !started.exists() {
    assert!(
      began.elapsed() < Duration::from_secs(5),
      "the configured command runs for its own file type"
    );
    std::thread::sleep(Duration::from_millis(10));
  }
  assert!(
    !forbidden.exists(),
    "a disabled entry is not a startable server, whatever its command"
  );
  assert_eq!(
    backend.lsp.service_status(&info.name, "typescript"),
    sigil_protocol::rpc::workspace::WorkspaceStatus::Running
  );
}

/// `wait_ms` bounds one server's wait; the request's own relative deadline
/// bounds the whole call, so a long wait under a short deadline answers
/// `timeout` at the deadline instead of outliving it.
#[cfg(unix)]
#[tokio::test]
async fn a_diagnostics_wait_is_bounded_by_the_request_deadline() {
  let dir = silent_lsp_project("exec-lsp-deadline");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let began = std::time::Instant::now();
  let terminal = streamed(
    &backend,
    request(
      "d1",
      METHOD_LSP_DIAGNOSTICS,
      serde_json::json!({
          "path": "src/a.rs",
          "workspace": info.name,
          "wait_ms": 5_000,
      }),
      150,
    ),
  )
  .await;
  assert!(
    began.elapsed() < Duration::from_secs(2),
    "the deadline bounds the whole call; wait_ms only bounds one wait"
  );
  let Terminal::Err(error) = terminal else {
    panic!("a missed deadline must not answer diagnostics");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(error.reason(), Some("deadline"));
  assert_eq!(error.data.expect("data")["deadline_ms"], 150);
}

/// A withdrawn query stops waiting at once and keeps quiet: the loop that
/// cancelled it owns the one `cancelled` frame.
#[cfg(unix)]
#[tokio::test]
async fn a_cancelled_diagnostics_request_is_answered_by_the_cancel_only() {
  let dir = silent_lsp_project("exec-lsp-cancel");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let (out, mut answers) = mpsc::channel(8);
  let mut dispatcher = Dispatcher::new(out, Arc::new(backend), crate::observe::Watch::new());
  dispatcher.spawn(request(
    "d1",
    METHOD_LSP_DIAGNOSTICS,
    serde_json::json!({
        "path": "src/a.rs",
        "workspace": info.name,
        "wait_ms": 30_000,
    }),
    30_000,
  ));

  // Let the call reach its wait, then withdraw it the way the loop does.
  tokio::time::sleep(Duration::from_millis(100)).await;
  let began = std::time::Instant::now();
  let stop = dispatcher.cancel("d1").expect("a live request");
  stop.stop();
  assert!(
    timeout(Duration::from_millis(600), answers.recv())
      .await
      .is_err(),
    "a cancelled query must not also answer with its own result"
  );
  assert!(
    began.elapsed() < Duration::from_secs(2),
    "a cancel ends the wait instead of running it out"
  );
  assert!(dispatcher.cancel("d1").is_none(), "settled exactly once");
}

/// A real child process is started by `mcp.start`, and one that cannot speak
/// the protocol is reported per server instead of failing the call.
#[cfg(unix)]
#[tokio::test]
async fn a_real_child_that_cannot_handshake_is_one_servers_failure() {
  let dir = temp_dir("exec-mcp-real");
  std::fs::write(
    dir.join(".mcp.json"),
    serde_json::json!({
        "mcpServers": {
            "broken": { "command": "sh", "args": ["-c", "exit 1"] }
        }
    })
    .to_string(),
  )
  .expect("write mcp config");

  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let Terminal::Ok(value) = streamed(
    &backend,
    request(
      "s1",
      METHOD_MCP_START,
      serde_json::json!({ "workspace": info.name }),
      5_000,
    ),
  )
  .await
  else {
    panic!("starting a broken server is a per-server outcome");
  };
  let started: sigil_protocol::rpc::mcp::McpLifecycleResult =
    serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(
    started.servers[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Degraded
  );
  assert_eq!(
    started.servers[0]
      .error
      .as_ref()
      .and_then(sigil_protocol::error::ProtocolError::reason),
    Some("mcp_start_failed")
  );

  let Terminal::Ok(value) = backend.execute(
    &request(
      "w1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("status must succeed");
  };
  let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(
    status.mcp[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Degraded,
    "the workspace reports the failure it owns"
  );
  assert_eq!(
    status.status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Degraded
  );
}
