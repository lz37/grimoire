use super::*;

/// The registry lives in the backend, not in a link: a second request on the
/// same backend still sees a workspace opened by the first (that is what a
/// reconnect is), and a rebuilt backend starts empty (that is a restart).
#[test]
fn a_workspace_outlives_the_link_but_not_the_backend() {
  let dir = temp_dir("exec-workspaces");
  let canonical = std::fs::canonicalize(&dir).expect("canonical temp dir");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));

  let opened = backend.execute(
    &request(
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy() }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  );
  let Terminal::Ok(result) = opened else {
    panic!("opening the temp directory must succeed: {opened:?}");
  };
  let info: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
  assert_eq!(info.path, canonical.to_string_lossy().into_owned());

  let Terminal::Ok(result) = backend.execute(
    &request("l1", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
    &crate::observe::Watch::default(),
  ) else {
    panic!("list must succeed");
  };
  let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
  assert_eq!(listed.workspaces, vec![info]);

  let rebuilt = NodeBackend::new(Arc::new(Shells::detect()));
  let Terminal::Ok(result) = rebuilt.execute(
    &request("l2", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
    &crate::observe::Watch::default(),
  ) else {
    panic!("list must succeed");
  };
  let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
  assert!(
    listed.workspaces.is_empty(),
    "a new backend is a new process and knows no workspace"
  );
}

#[test]
fn workspace_list_returns_every_registered_fact_without_paging() {
  let parent = temp_dir("ws-complete-list");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let watch = crate::observe::Watch::default();
  for index in 0..301 {
    let name = format!("ws{index:03}");
    let dir = parent.join(&name);
    std::fs::create_dir(&dir).expect("create workspace");
    let opened = backend.execute(
      &request(
        &name,
        METHOD_WORKSPACE_OPEN,
        serde_json::json!({ "path": dir, "name": name }),
        5_000,
      ),
      &watch,
    );
    assert!(matches!(opened, Terminal::Ok(_)), "open: {opened:?}");
  }
  let Terminal::Ok(result) = backend.execute(
    &request("l1", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
    &watch,
  ) else {
    panic!("list must succeed");
  };
  assert_eq!(result.as_object().expect("workspace facts").len(), 1);
  let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
  assert_eq!(listed.workspaces.len(), 301);
  assert_eq!(listed.workspaces[0].name, "ws000");
  assert_eq!(listed.workspaces[300].name, "ws300");
}

#[test]
fn workspace_list_reports_only_the_callers_leases() {
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let watch = crate::observe::Watch::default();
  for (agent, name) in [("root-one", "first"), ("root-two", "second")] {
    let dir = temp_dir(name);
    let opened = backend.execute(
      &Request {
        agent: Some(agent.to_string()),
        ..request(
          "open",
          METHOD_WORKSPACE_OPEN,
          serde_json::json!({ "path": dir, "name": name }),
          5_000,
        )
      },
      &watch,
    );
    assert!(matches!(opened, Terminal::Ok(_)), "open: {opened:?}");
  }
  let list = |agent: &str| {
    let Terminal::Ok(value) = backend.execute(
      &Request {
        agent: Some(agent.to_string()),
        ..request(
          "list",
          METHOD_WORKSPACE_LIST,
          serde_json::json!({ "include_held": true }),
          5_000,
        )
      },
      &watch,
    ) else {
      panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(value).expect("list shape");
    assert_eq!(
      listed
        .workspaces
        .iter()
        .map(|row| row.name.as_str())
        .collect::<Vec<_>>(),
      ["first", "second"],
    );
    listed.held.expect("requested caller leases")
  };
  assert_eq!(list("root-one"), ["first"]);
  assert_eq!(list("root-two"), ["second"]);
  assert!(list("unrelated").is_empty());
}

#[test]
fn workspace_status_reads_the_live_document_without_changing_fact_requests() {
  let dir = temp_dir("exec-workspace-status-page");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let status = |params| {
    let terminal = backend.execute(
      &request("s1", METHOD_WORKSPACE_STATUS, params, 5_000),
      &crate::observe::Watch::default(),
    );
    let Terminal::Ok(value) = terminal else {
      panic!("workspace.status must answer: {terminal:?}");
    };
    serde_json::from_value::<WorkspaceStatusResult>(value).expect("workspace status shape")
  };
  let facts = status(serde_json::json!({ "name": info.name }));
  assert_eq!(facts.info, info);
  assert_eq!(facts.page, None);
  let first = status(serde_json::json!({ "name": info.name, "selector": ["folded:1-3"] }));
  assert_eq!(first.info, info);
  let page = first.page.expect("a document page was requested");
  assert!(page.text.starts_with("1:| Workspace | Root | Status |"));
  assert_eq!(page.last_line, 3);
  assert!(page.truncated);
  let next = page.next_selector.expect("the document continues");
  assert!(next[0].starts_with("folded:4-"));
  let last = status(serde_json::json!({ "name": info.name, "selector": next }))
    .page
    .expect("final page");
  assert!(last.text.ends_with("No services."));
  assert_eq!(last.next_selector, None);
}

/// A request carrying an agent label, which is the only identity a lease uses.
fn request_as(
  id: &str,
  method: &str,
  params: serde_json::Value,
  agent: &str,
  deadline_ms: u64,
) -> Request {
  let mut request = request(id, method, params, deadline_ms);
  request.agent = Some(agent.to_string());
  request
}

#[tokio::test]
async fn an_open_leases_the_calling_agent_and_release_ends_it() {
  let dir = temp_dir("exec-workspace-leases");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));

  let Terminal::Ok(value) = backend.execute(
    &request_as(
      "a1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy() }),
      "agent-a",
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("agent a opens");
  };
  let opened: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(opened.holder_count, 1);

  // The same canonical workspace from a second agent is another holder, not a
  // second registration and not a conflict.
  let Terminal::Ok(value) = backend.execute(
    &request_as(
      "b1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy(), "name": opened.name }),
      "agent-b",
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("agent b leases the same workspace");
  };
  let shared: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(shared.holder_count, 2);

  // One holder's close is refused before any state or process changes.
  let terminal = streamed(
    &backend,
    request_as(
      "c1",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": opened.name, "timeout_ms": 5_000 }),
      "agent-a",
      5_000,
    ),
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("another holder must refuse the close: {terminal:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "ws_in_use");
  assert_eq!(data["holder_count"], 1);
  assert!(
    backend.workspaces.identity(&opened.name).is_some(),
    "a refused close removed nothing"
  );

  // Releasing one agent drops only its lease; the workspace stays open for the
  // one that remains.
  let Terminal::Ok(value) = streamed(
    &backend,
    request_as(
      "r1",
      METHOD_WORKSPACE_RELEASE,
      serde_json::json!({ "agent": "agent-a", "timeout_ms": 5_000 }),
      "agent-a",
      5_000,
    ),
  )
  .await
  else {
    panic!("release must succeed");
  };
  let released: sigil_protocol::rpc::workspace::WorkspaceReleaseResult =
    serde_json::from_value(value).expect("release shape");
  assert_eq!(released.agent, "agent-a");
  assert_eq!(released.workspaces.len(), 1);
  assert_eq!(
    released.workspaces[0].outcome,
    sigil_protocol::rpc::workspace::WorkspaceReleaseOutcome::Released
  );
  assert_eq!(released.workspaces[0].holder_count, 1);
  let Terminal::Ok(value) = backend.execute(
    &request(
      "s1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": opened.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("status must answer");
  };
  let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(
    status.lifecycle,
    sigil_protocol::rpc::workspace::WorkspaceLifecycle::Open
  );
  assert_eq!(status.holder_count, 1);

  // Releasing the last lease closes the workspace completely.
  let Terminal::Ok(value) = streamed(
    &backend,
    request_as(
      "r2",
      METHOD_WORKSPACE_RELEASE,
      serde_json::json!({ "agent": "agent-b", "timeout_ms": 5_000 }),
      "agent-b",
      5_000,
    ),
  )
  .await
  else {
    panic!("the last release must close");
  };
  let released: sigil_protocol::rpc::workspace::WorkspaceReleaseResult =
    serde_json::from_value(value).expect("release shape");
  assert_eq!(
    released.workspaces[0].outcome,
    sigil_protocol::rpc::workspace::WorkspaceReleaseOutcome::Closed
  );
  assert!(backend.workspaces.identity(&opened.name).is_none());
}

#[tokio::test]
async fn a_close_that_times_out_keeps_sweeping_and_refuses_new_work() {
  let dir = temp_dir("exec-workspace-close-timeout");
  let backend = Arc::new(NodeBackend::new(Arc::new(Shells::detect())));
  let Terminal::Ok(value) = backend.execute(
    &request(
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy() }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("open");
  };
  let opened: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");

  // Work admitted before the close keeps the cleanup waiting, so the caller's
  // budget expires while the close is still running.
  let work = backend
    .workspaces
    .begin_work(&opened.name)
    .expect("open accepts work")
    .expect("registered");
  let terminal = streamed(
    &backend,
    request(
      "c1",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": opened.name, "timeout_ms": 20 }),
      5_000,
    ),
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("a close past its budget must time out: {terminal:?}");
  };
  assert_eq!(error.code.as_str(), "timeout");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "ws_close_in_progress");
  assert_eq!(data["workspace"], opened.name.as_str());

  // The record is closing and visible; new workspace work is refused by the
  // dispatcher before it can start.
  let Terminal::Ok(value) = backend.execute(
    &request(
      "s1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": opened.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("status must answer while closing");
  };
  let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(
    status.lifecycle,
    sigil_protocol::rpc::workspace::WorkspaceLifecycle::Closing
  );

  let (mut dispatcher, mut answers) = linked(Arc::clone(&backend) as Arc<dyn Backend>);
  let refused = dispatched(
    &mut dispatcher,
    &mut answers,
    request(
      "w1",
      METHOD_FS_READ,
      serde_json::json!({ "path": "a.ts", "workspace": opened.name }),
      5_000,
    ),
  )
  .await;
  let Response::Err { error, .. } = refused else {
    panic!("a closing workspace must refuse new work: {refused:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some("ws_closing"));

  // Finishing the admitted work lets the running close finish; a second close
  // joins it and answers success.
  drop(work);
  let terminal = streamed(
    &backend,
    request(
      "c2",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": opened.name, "timeout_ms": 5_000 }),
      5_000,
    ),
  )
  .await;
  assert!(matches!(terminal, Terminal::Ok(_)), "{terminal:?}");
  assert!(backend.workspaces.identity(&opened.name).is_none());
}

fn bound_request(
  id: &str,
  method: &str,
  params: serde_json::Value,
  agent: &str,
  binding: Option<RequestBinding>,
) -> Request {
  let mut request = request_as(id, method, params, agent, 5_000);
  request.binding = binding;
  request
}

fn workspace_binding(name: &str, registration: Option<&str>) -> RequestBinding {
  RequestBinding {
    node_id: "node-a".to_string(),
    workspace: Some(name.to_string()),
    registration: registration.map(str::to_string),
  }
}

#[tokio::test]
async fn a_stale_write_and_close_cannot_reach_a_reopened_same_root_registration() {
  let dir = temp_dir("exec-stale-write");
  let target = dir.join("a.txt");
  std::fs::write(&target, "before\n").expect("write before");
  let backend = Arc::new(NodeBackend::new(Arc::new(Shells::detect())));
  let watch = Watch::default();

  let Terminal::Ok(value) = backend.execute(
    &request_as(
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy(), "name": "proj" }),
      "agent-a",
      5_000,
    ),
    &watch,
  ) else {
    panic!("open must succeed");
  };
  let opened: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  let old = opened.registration.clone().expect("registration token");
  let closed = streamed(
    &backend,
    bound_request(
      "c1",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": "proj", "timeout_ms": 5_000 }),
      "agent-a",
      Some(workspace_binding("proj", Some(&old))),
    ),
  )
  .await;
  assert!(matches!(closed, Terminal::Ok(_)), "{closed:?}");

  // While the name is absent, a pinned registration is refused at admission
  // instead of being admitted unguarded and resolving against a later reopen.
  let missing = backend
    .workspaces
    .begin_work_for("proj", Some(&old))
    .expect_err("a missing workspace cannot admit a pinned registration");
  assert_eq!(missing.code.as_str(), "precondition_failed");
  assert_eq!(
    missing.reason(),
    Some(crate::workspace::REASON_STALE_BINDING)
  );
  assert!(
    backend
      .workspaces
      .begin_work_for("proj", None)
      .expect("an unbound legacy lookup still reports absence")
      .is_none()
  );
  let (mut dispatcher, mut answers) = linked(Arc::clone(&backend) as Arc<dyn Backend>);
  let absent_write = dispatched(
    &mut dispatcher,
    &mut answers,
    bound_request(
      "w0",
      METHOD_FS_WRITE,
      serde_json::json!({ "path": "a.txt", "content": "stale\n", "workspace": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&old))),
    ),
  )
  .await;
  let Response::Err { error, .. } = absent_write else {
    panic!("a missing bound workspace must refuse before work: {absent_write:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  assert_eq!(
    std::fs::read_to_string(&target).expect("the absent target was not touched"),
    "before\n"
  );

  // Same name and same root reopened: a new registration for the same root.
  let Terminal::Ok(value) = backend.execute(
    &request_as(
      "o2",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy(), "name": "proj" }),
      "agent-a",
      5_000,
    ),
    &watch,
  ) else {
    panic!("reopen must succeed");
  };
  let reopened: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  let current = reopened.registration.clone().expect("new token");
  assert_ne!(old, current, "a reopen is a new registration");

  // A write resolved against the old registration must not land on the new one.
  let stale_write = dispatched(
    &mut dispatcher,
    &mut answers,
    bound_request(
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({ "path": "a.txt", "content": "stale\n", "workspace": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&old))),
    ),
  )
  .await;
  let Response::Err { error, .. } = stale_write else {
    panic!("a stale write must be refused: {stale_write:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  assert_eq!(
    std::fs::read_to_string(&target).expect("stale write must not touch the file"),
    "before\n"
  );

  // A binding that names another workspace alias is refused before dispatch.
  let wrong_alias = dispatched(
    &mut dispatcher,
    &mut answers,
    bound_request(
      "w2",
      METHOD_FS_READ,
      serde_json::json!({ "path": "a.txt", "workspace": "proj" }),
      "agent-a",
      Some(RequestBinding {
        node_id: "node-a".to_string(),
        workspace: Some("other".to_string()),
        registration: Some(current.clone()),
      }),
    ),
  )
  .await;
  let Response::Err { error, .. } = wrong_alias else {
    panic!("a mismatched workspace binding must be refused: {wrong_alias:?}");
  };
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));

  // The reopened registration accepts the work its own binding resolved.
  let fresh_write = dispatched(
    &mut dispatcher,
    &mut answers,
    bound_request(
      "w3",
      METHOD_FS_WRITE,
      serde_json::json!({ "path": "a.txt", "content": "fresh\n", "workspace": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&current))),
    ),
  )
  .await;
  assert!(
    matches!(fresh_write, Response::Ok { .. }),
    "{fresh_write:?}"
  );
  assert_eq!(
    std::fs::read_to_string(&target).expect("fresh write must land"),
    "fresh\n"
  );

  // A stale close must not close the reopened registration.
  let stale_close = streamed(
    &backend,
    bound_request(
      "c2",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": "proj", "timeout_ms": 5_000 }),
      "agent-a",
      Some(workspace_binding("proj", Some(&old))),
    ),
  )
  .await;
  let Terminal::Err(error) = stale_close else {
    panic!("a stale close must be refused: {stale_close:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  assert!(
    backend.workspaces.identity("proj").is_some(),
    "a refused stale close changed nothing"
  );

  // A stale status answer must not describe the newer registration.
  let stale_status = backend.execute(
    &bound_request(
      "s1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&old))),
    ),
    &watch,
  );
  let Terminal::Err(error) = stale_status else {
    panic!("a stale status must be refused: {stale_status:?}");
  };
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  let Terminal::Ok(value) = backend.execute(
    &bound_request(
      "s2",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&current))),
    ),
    &watch,
  ) else {
    panic!("the current binding reads status");
  };
  let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(status.registration.as_deref(), Some(current.as_str()));

  // A stale reload is refused at admission; the current binding reloads into a
  // new generation, after which the previous token is stale in turn.
  let stale_reload = dispatched(
    &mut dispatcher,
    &mut answers,
    bound_request(
      "r1",
      METHOD_WORKSPACE_RELOAD,
      serde_json::json!({ "name": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&old))),
    ),
  )
  .await;
  let Response::Err { error, .. } = stale_reload else {
    panic!("a stale reload must be refused: {stale_reload:?}");
  };
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  let reloaded = dispatched(
    &mut dispatcher,
    &mut answers,
    bound_request(
      "r2",
      METHOD_WORKSPACE_RELOAD,
      serde_json::json!({ "name": "proj" }),
      "agent-a",
      Some(workspace_binding("proj", Some(&current))),
    ),
  )
  .await;
  let Response::Ok { result, .. } = reloaded else {
    panic!("the current binding reloads: {reloaded:?}");
  };
  let info: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
  let latest = info.registration.clone().expect("reloaded token");
  assert_ne!(current, latest, "a reload is a new generation");

  let stale_after_reload = streamed(
    &backend,
    bound_request(
      "c3",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": "proj", "timeout_ms": 5_000 }),
      "agent-a",
      Some(workspace_binding("proj", Some(&current))),
    ),
  )
  .await;
  let Terminal::Err(error) = stale_after_reload else {
    panic!("the registration a reload replaced is stale");
  };
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));

  let closed = streamed(
    &backend,
    bound_request(
      "c4",
      METHOD_WORKSPACE_CLOSE,
      serde_json::json!({ "name": "proj", "timeout_ms": 5_000 }),
      "agent-a",
      Some(workspace_binding("proj", Some(&latest))),
    ),
  )
  .await;
  assert!(matches!(closed, Terminal::Ok(_)), "{closed:?}");
  assert!(backend.workspaces.identity("proj").is_none());
}

#[test]
fn workspace_identity_reports_physical_identity_and_static_remote() {
  let dir = temp_dir("exec-workspace-identity");
  std::fs::create_dir_all(dir.join(".git")).expect("create .git");
  std::fs::write(
    dir.join(".git").join("config"),
    "[remote \"origin\"]\n\turl = https://user:secret@example.test/Team/Repo.git\n",
  )
  .expect("write config");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  let observe = |backend: &NodeBackend, value| {
    let terminal = backend.execute(
      &request("i1", METHOD_WORKSPACE_IDENTITY, value, 5_000),
      &crate::observe::Watch::default(),
    );
    let Terminal::Ok(value) = terminal else {
      panic!("workspace.identity must answer: {terminal:?}");
    };
    serde_json::from_value::<WorkspaceIdentityResult>(value).expect("identity shape")
  };

  let first = observe(&backend, serde_json::json!({ "name": info.name }));
  assert!(first.directory.starts_with("v1-"));
  assert_eq!(first.remote.as_deref(), Some("example.test/Team/Repo"));
  assert_eq!(first.ambiguous, None);
  let encoded = serde_json::to_string(&first).expect("identity encodes");
  assert!(!encoded.contains("secret"));
  assert!(!encoded.contains("https://"));

  // The same physical directory has the same identity through a fresh backend
  // (a node restart) and after the workspace name is reopened.
  let rebuilt = NodeBackend::new(Arc::new(Shells::detect()));
  let reopened = opened(&rebuilt, &dir);
  let restarted = observe(&rebuilt, serde_json::json!({ "name": reopened.name }));
  assert_eq!(restarted.directory, first.directory);

  // A conflicting remote is reported as ambiguous, never merged.
  std::fs::write(
    dir.join(".git").join("config"),
    "[remote \"origin\"]\n\turl = https://example.test/Team/One.git\n[remote \"upstream\"]\n\turl = https://example.test/Team/Two.git\n",
  )
  .expect("rewrite config");
  let ambiguous = observe(&backend, serde_json::json!({ "name": info.name }));
  assert_eq!(ambiguous.directory, first.directory);
  assert_eq!(ambiguous.remote, None);
  assert_eq!(ambiguous.ambiguous, Some(true));

  // A stale registration binding cannot observe the reopened workspace.
  let stale = bound_request(
    "i2",
    METHOD_WORKSPACE_IDENTITY,
    serde_json::json!({ "name": info.name }),
    "agent-a",
    Some(workspace_binding(
      &info.name,
      reopened.registration.as_deref(),
    )),
  );
  let Terminal::Err(error) = backend.execute(&stale, &crate::observe::Watch::default()) else {
    panic!("a stale identity observation must be refused");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));

  let missing = backend.execute(
    &request(
      "i3",
      METHOD_WORKSPACE_IDENTITY,
      serde_json::json!({ "name": "missing" }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  );
  let Terminal::Err(error) = missing else {
    panic!("an unknown workspace must be refused");
  };
  assert_eq!(error.code.as_str(), "ws_unknown");
}

#[cfg(unix)]
#[test]
fn workspace_identity_rejects_a_redirected_registered_root_without_git() {
  use std::os::unix::fs::symlink;

  let parent = temp_dir("exec-workspace-identity-redirect");
  let root = parent.join("project");
  let other = parent.join("other");
  std::fs::create_dir_all(&root).expect("create project");
  std::fs::create_dir_all(&other).expect("create other");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &root);
  std::fs::rename(&root, parent.join("moved")).expect("move original aside");
  symlink(&other, &root).expect("replace root with symlink");
  let terminal = backend.execute(
    &request(
      "r1",
      METHOD_WORKSPACE_IDENTITY,
      serde_json::json!({ "name": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  );
  let Terminal::Err(error) = terminal else {
    panic!("a redirected root must be refused");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::REASON_DIRECTORY_CHANGED)
  );
}

#[test]
fn close_and_release_are_stream_methods_in_the_method_table() {
  use sigil_protocol::rpc::methods::Method;

  use crate::exec::methods::{Class, InlineMethod, StreamMethod};
  assert_eq!(
    Method::parse("workspace.release"),
    Some(Method::WorkspaceRelease)
  );
  assert!(METHODS.contains(&"workspace.close"));
  assert!(METHODS.contains(&"workspace.release"));
  assert!(matches!(
    Class::of(Method::WorkspaceClose),
    Class::Stream(StreamMethod::WorkspaceClose)
  ));
  assert!(matches!(
    Class::of(Method::WorkspaceRelease),
    Class::Stream(StreamMethod::WorkspaceRelease)
  ));
  assert!(matches!(
    Class::of(Method::WorkspaceOpen),
    Class::Inline(InlineMethod::WorkspaceOpen)
  ));
  assert!(matches!(
    Class::of(Method::WorkspaceStatus),
    Class::Inline(InlineMethod::WorkspaceStatus)
  ));
  assert!(METHODS.contains(&"workspace.identity"));
  assert_eq!(
    Method::parse("workspace.identity"),
    Some(Method::WorkspaceIdentity)
  );
  assert!(matches!(
    Class::of(Method::WorkspaceIdentity),
    Class::Inline(InlineMethod::WorkspaceIdentity)
  ));
}
