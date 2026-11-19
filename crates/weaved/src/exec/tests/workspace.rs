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
}
