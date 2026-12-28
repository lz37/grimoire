use super::*;

#[tokio::test]
async fn a_write_and_an_edit_are_answered_once_each() {
  let path = temp_dir("exec-write").join("a.ts");
  let served = path.to_string_lossy().into_owned();
  let (out, mut answers) = mpsc::channel(8);
  let mut dispatcher = Dispatcher::new(
    out,
    Arc::new(NodeBackend::new(Arc::new(Shells::detect()))),
    crate::observe::Watch::new(),
  );

  dispatcher.spawn(request(
    "w",
    METHOD_FS_WRITE,
    serde_json::json!({
        "path": served,
        "content": "one\ntwo\n",
        "precondition": { "kind": "absent" },
    }),
    10_000,
  ));
  let frame = timeout(Duration::from_secs(5), answers.recv())
    .await
    .expect("write answer")
    .expect("frame");
  let Response::Ok { id, result } = response(frame) else {
    panic!("the write must succeed");
  };
  assert_eq!(id, "w");
  let written: sigil_protocol::rpc::fs::FsWriteResult =
    serde_json::from_value(result).expect("write result shape");
  assert_eq!(
    written.operation,
    sigil_protocol::rpc::fs::WriteOperation::Created
  );
  assert_eq!(written.before, None);

  dispatcher.spawn(request(
    "e",
    METHOD_FS_EDIT,
    serde_json::json!({
        "path": served,
        "old_string": "two",
        "new_string": "TWO",
        "replace_all": false,
        "precondition": { "kind": "version", "version": written.version },
    }),
    10_000,
  ));
  let frame = timeout(Duration::from_secs(5), answers.recv())
    .await
    .expect("edit answer")
    .expect("frame");
  let Response::Ok { id, result } = response(frame) else {
    panic!("the edit must succeed");
  };
  assert_eq!(id, "e");
  let edited: sigil_protocol::rpc::fs::FsEditResult =
    serde_json::from_value(result).expect("edit result shape");
  assert_eq!(edited.replacements, 1);
  assert_eq!(
    std::fs::read_to_string(&path).expect("read file"),
    "one\nTWO\n"
  );
  assert!(dispatcher.cancel("e").is_none(), "both slots are settled");
}

#[tokio::test]
async fn a_cancelled_write_is_answered_by_the_cancel_only() {
  struct Delayed {
    inner: NodeBackend,
    delay: Duration,
  }

  impl Backend for Delayed {
    fn execute(&self, request: &Request, _watch: &Watch) -> Terminal {
      std::thread::sleep(self.delay);
      self
        .inner
        .execute(request, &crate::observe::Watch::default())
    }
  }

  let path = temp_dir("exec-write-cancel").join("a.ts");
  let served = path.to_string_lossy().into_owned();
  let (out, mut answers) = mpsc::channel(8);
  let backend: Arc<dyn Backend> = Arc::new(Delayed {
    inner: NodeBackend::new(Arc::new(Shells::detect())),
    delay: Duration::from_millis(100),
  });
  let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
  dispatcher.spawn(request(
    "w",
    METHOD_FS_WRITE,
    serde_json::json!({ "path": served, "content": "one\n" }),
    10_000,
  ));

  let stop = dispatcher.cancel("w").expect("a live request");
  stop.stop();
  assert!(dispatcher.cancel("w").is_none(), "a repeat is quiet");
  assert!(
    timeout(Duration::from_millis(400), answers.recv())
      .await
      .is_err(),
    "a cancelled write must not also answer with its own result"
  );
}

#[cfg(unix)]
fn resource_create(path: &str, workspace: Option<(&str, &str)>) -> Request {
  let mut params = serde_json::json!({
    "path": path,
    "content": "original\n",
    "precondition": { "kind": "resource_absent" },
  });
  if let Some((name, _)) = workspace {
    params["workspace"] = serde_json::json!(name);
  }
  let mut call = request("resource", METHOD_FS_WRITE, params, 5_000);
  call.binding = Some(RequestBinding {
    node_id: "bound-node".to_string(),
    workspace: workspace.map(|(name, _)| name.to_string()),
    registration: workspace.map(|(_, registration)| registration.to_string()),
  });
  call
}

#[cfg(unix)]
#[tokio::test]
async fn resource_creates_start_from_empty_node_and_workspace_hierarchies() {
  let home = temp_dir("resource-home").canonicalize().unwrap();
  let project = temp_dir("resource-workspace").canonicalize().unwrap();
  let mut backend = NodeBackend::new(Arc::new(Shells::detect()));
  backend.agents_root = Some(home.join(".agents"));
  let workspace = opened(&backend, &project);
  let reloaded = backend
    .workspaces
    .reload(&WorkspaceNameParams {
      name: workspace.name.clone(),
    })
    .expect("reload the workspace before dispatching the old selection");
  let old = workspace.registration.as_deref().unwrap();
  let current = reloaded.info.registration.as_deref().unwrap();
  let (mut dispatcher, mut answers) = linked(Arc::new(backend));
  let skill = home.join(".agents/skills/review/SKILL.md");
  let command = ".agents/commands/review.md";

  let ordinary = request(
    "flat",
    METHOD_FS_WRITE,
    serde_json::json!({
      "path": skill,
      "content": "not a resource operation",
      "precondition": { "kind": "absent" },
    }),
    5_000,
  );
  let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, ordinary).await
  else {
    panic!("a flat write must not initialize resource directories");
  };
  assert_eq!(error.reason(), Some("not_found"));
  assert!(!home.join(".agents").exists());

  let stale = resource_create(command, Some((&workspace.name, old)));
  let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, stale).await else {
    panic!("stale workspace must refuse before initializing .agents");
  };
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  assert!(!project.join(".agents").exists());

  for (call, path, shown) in [
    (
      resource_create(skill.to_str().unwrap(), None),
      skill.clone(),
      skill.display().to_string(),
    ),
    (
      resource_create(command, Some((&workspace.name, current))),
      project.join(command),
      command.to_string(),
    ),
  ] {
    let Response::Ok { result, .. } = dispatched(&mut dispatcher, &mut answers, call).await else {
      panic!("a bound resource write may initialize an empty hierarchy");
    };
    let written: FsWriteResult = serde_json::from_value(result).unwrap();
    assert_eq!(
      written.operation,
      sigil_protocol::rpc::fs::WriteOperation::Created
    );
    assert_eq!(written.path, shown);
    assert_eq!(std::fs::read_to_string(path).unwrap(), "original\n");
  }
}

#[cfg(unix)]
#[tokio::test]
async fn resource_creates_refuse_wrong_paths_links_and_existing_entries() {
  let home = temp_dir("resource-reject-home").canonicalize().unwrap();
  let project = temp_dir("resource-reject-workspace")
    .canonicalize()
    .unwrap();
  let outside = temp_dir("resource-outside").canonicalize().unwrap();
  let mut backend = NodeBackend::new(Arc::new(Shells::detect()));
  backend.agents_root = Some(home.join(".agents"));
  let workspace = opened(&backend, &project);
  let bound = Some((
    workspace.name.as_str(),
    workspace.registration.as_deref().unwrap(),
  ));
  let (mut dispatcher, mut answers) = linked(Arc::new(backend));
  let wrong_root = outside.join(".agents/commands/review.md");
  for call in [
    resource_create(".agents/commands/review.md", None),
    resource_create(wrong_root.to_str().unwrap(), None),
    resource_create(wrong_root.to_str().unwrap(), bound),
    resource_create(".agents/../other/commands/review.md", bound),
    resource_create(".agents/commands/invalid name.md", bound),
    resource_create(".agents/commands/review.md/", bound),
  ] {
    let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, call).await else {
      panic!("invalid resource address unexpectedly succeeded");
    };
    assert_eq!(error.code.as_str(), "path_invalid");
  }
  assert!(!home.join(".agents").exists());
  assert!(!project.join(".agents").exists());
  assert!(!outside.join(".agents").exists());

  use std::os::unix::fs::symlink;
  symlink(&outside, project.join(".agents")).unwrap();
  let call = resource_create(".agents/commands/review.md", bound);
  let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, call).await else {
    panic!("an ancestor symlink must not redirect creation");
  };
  assert_eq!(error.reason(), Some("resource_path_outside_source"));
  assert!(!outside.join("commands").exists());

  let commands = home.join(".agents/commands");
  std::fs::create_dir_all(&commands).unwrap();
  let existing = commands.join("existing.md");
  let dangling = commands.join("dangling.md");
  let absent_target = outside.join("absent.md");
  std::fs::write(&existing, "keep\n").unwrap();
  symlink(&absent_target, &dangling).unwrap();
  for path in [&existing, &dangling] {
    let call = resource_create(path.to_str().unwrap(), None);
    let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, call).await else {
      panic!("an existing final directory entry must not be overwritten");
    };
    assert_eq!(error.reason(), Some("already_exists"));
  }
  assert_eq!(std::fs::read_to_string(existing).unwrap(), "keep\n");
  assert_eq!(std::fs::read_link(dangling).unwrap(), absent_target);
  assert!(!absent_target.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn project_resource_create_checks_and_refreshes_the_selected_directory_version() {
  let root = temp_dir("resource-selected-directory")
    .canonicalize()
    .unwrap();
  let path = root.join(".agents/commands/new.md");
  let version = || crate::fs::path::version(&std::fs::metadata(&root).unwrap());
  let mut stale = resource_create(path.to_str().unwrap(), None);
  stale.params["precondition"]["project"] = serde_json::json!({ "path": root, "version": "old" });
  let (mut dispatcher, mut answers) =
    linked(Arc::new(NodeBackend::new(Arc::new(Shells::detect()))));
  let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, stale).await else {
    panic!("a stale project proof must stop before touching the directory");
  };
  assert_eq!(error.reason(), Some("stale_version"));
  assert!(!root.join(".agents").exists());

  let mut current = resource_create(path.to_str().unwrap(), None);
  current.params["precondition"]["project"] =
    serde_json::json!({ "path": root, "version": version() });
  let Response::Ok { result, .. } = dispatched(&mut dispatcher, &mut answers, current).await else {
    panic!("a current proof may initialize its selected directory");
  };
  let written: FsWriteResult = serde_json::from_value(result).unwrap();
  assert_eq!(written.project_version, Some(version()));
  assert_eq!(std::fs::read_to_string(path).unwrap(), "original\n");
}

#[cfg(unix)]
#[tokio::test]
async fn resource_and_program_mutations_cannot_authorize_an_unobserved_write() {
  let home = temp_dir("resource-write-proof").canonicalize().unwrap();
  let mut backend = NodeBackend::new(Arc::new(Shells::detect()));
  backend.agents_root = Some(home.join(".agents"));
  let skill = home.join(".agents/skills/review/SKILL.md");
  let program_file = home.join("standalone.md");
  let program_create = request(
    "program-create",
    METHOD_FS_WRITE,
    serde_json::json!({ "path": program_file, "content": "original\n", "precondition": { "kind": "explicit_absent" } }),
    5_000,
  );
  let (mut dispatcher, mut answers) = linked(Arc::new(backend));
  for (path, create) in [
    (
      skill.clone(),
      resource_create(skill.to_str().unwrap(), None),
    ),
    (program_file, program_create),
  ] {
    let Response::Ok { result, .. } = dispatched(&mut dispatcher, &mut answers, create).await
    else {
      panic!("create failed");
    };
    let original: FsWriteResult = serde_json::from_value(result).unwrap();
    let observed = || {
      request(
        "ordinary",
        METHOD_FS_WRITE,
        serde_json::json!({ "path": path, "content": "must not land", "precondition": { "kind": "observed" } }),
        5_000,
      )
    };
    let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, observed()).await
    else {
      panic!("a scoped create is not an ordinary read");
    };
    assert_eq!(error.reason(), Some("not_observed"));

    let update = request(
      "explicit-update",
      METHOD_FS_WRITE,
      serde_json::json!({ "path": path, "content": "updated\n", "precondition": { "kind": "explicit_version", "version": original.version } }),
      5_000,
    );
    let Response::Ok { result, .. } = dispatched(&mut dispatcher, &mut answers, update).await
    else {
      panic!("the create's returned version must still authorize an explicit update");
    };
    let updated: FsWriteResult = serde_json::from_value(result).unwrap();
    let edit = request(
      "explicit-edit",
      METHOD_FS_EDIT,
      serde_json::json!({
        "path": path,
        "old_string": "updated",
        "new_string": "edited",
        "replace_all": false,
        "precondition": { "kind": "explicit_version", "version": updated.version },
      }),
      5_000,
    );
    let edited = dispatched(&mut dispatcher, &mut answers, edit).await;
    assert!(matches!(edited, Response::Ok { .. }), "{edited:?}");
    let Response::Err { error, .. } = dispatched(&mut dispatcher, &mut answers, observed()).await
    else {
      panic!("a scoped update is not an ordinary read");
    };
    assert_eq!(error.reason(), Some("not_observed"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "edited\n");
  }
}
