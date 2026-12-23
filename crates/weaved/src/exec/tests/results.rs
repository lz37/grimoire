use serde_json::json;
use sigil_protocol::rpc::workspace::WorkspaceInfo;

use super::*;

fn backend(dir: &Path) -> NodeBackend {
  NodeBackend::with_config(
    Arc::new(Shells::detect()),
    EnvironmentConfig::default(),
    true,
    crate::stream::open_store(dir.to_owned(), result_core::Limits::default()).unwrap(),
    Default::default(),
  )
}

fn result(
  backend: &NodeBackend,
  method: &str,
  agent: &str,
  workspace: Option<&str>,
  id: &str,
) -> Result<Value, ProtocolError> {
  result_bound(backend, method, agent, workspace, id, None)
}

fn result_request(
  method: &str,
  agent: &str,
  workspace: Option<&str>,
  id: &str,
  binding: Option<RequestBinding>,
) -> Request {
  let mut params = json!({});
  if let Some(name) = workspace {
    params["workspace"] = json!(name);
  }
  if method != METHOD_RESULT_LIST {
    params["id"] = json!(id);
  }
  let mut rpc = request("result", method, params, 5_000);
  rpc.agent = Some(agent.to_owned());
  rpc.binding = binding;
  rpc
}

fn result_bound(
  backend: &NodeBackend,
  method: &str,
  agent: &str,
  workspace: Option<&str>,
  id: &str,
  binding: Option<RequestBinding>,
) -> Result<Value, ProtocolError> {
  let rpc = result_request(method, agent, workspace, id, binding);
  let _admission = backend.admit(&rpc)?;
  match backend.execute(&rpc, &Watch::default()) {
    Terminal::Ok(value) => Ok(value),
    Terminal::Err(error) => Err(error),
  }
}

async fn produce(backend: &NodeBackend, target: Option<&str>, dir: &Path, job: bool) -> String {
  produce_as(backend, "caller", target, dir, job).await
}

async fn produce_as(
  backend: &NodeBackend,
  agent: &str,
  target: Option<&str>,
  dir: &Path,
  job: bool,
) -> String {
  let mut params = json!({
    "shell": "bash", "command": "printf 'retained output\\n%8192s\\n' x",
    "max_bytes": 4096, "workdir": dir,
  });
  if let Some(name) = target {
    params["workspace"] = json!(name);
    params["workdir"] = json!(".");
  }
  let method = if job {
    METHOD_SHELL_START
  } else {
    params["timeout_ms"] = json!(5000);
    METHOD_SHELL_RUN
  };
  let mut rpc = request("shell", method, params, 6_000);
  rpc.agent = Some(agent.to_owned());
  let terminal = streamed(backend, rpc).await;
  let Terminal::Ok(answer) = terminal else {
    panic!("shell: {terminal:?}")
  };
  let id = answer["id"].as_str().expect("a retained result").to_owned();
  if job {
    let job = backend.jobs.settle_wait(&id, Duration::from_secs(5)).await;
    assert_eq!(job.exit_code, Some(0));
  }
  id
}

fn open_named(backend: &NodeBackend, dir: &Path, name: &str) -> WorkspaceInfo {
  let Terminal::Ok(result) = backend.execute(
    &request(
      "o",
      METHOD_WORKSPACE_OPEN,
      json!({ "path": dir.to_string_lossy(), "name": name }),
      5_000,
    ),
    &Watch::default(),
  ) else {
    panic!("open must succeed");
  };
  serde_json::from_value(result).expect("workspace shape")
}

fn close_alias(backend: &NodeBackend, name: &str) {
  backend
    .workspaces
    .close(&sigil_protocol::rpc::workspace::WorkspaceNameParams {
      name: name.to_string(),
    })
    .expect("close must succeed");
}

#[tokio::test]
async fn a_legacy_agent_named_like_a_new_owner_cannot_supply_an_unscoped_result() {
  let storage = temp_dir("result-legacy");
  let writer = backend(&storage);
  let id = produce(&writer, None, &storage, false).await;
  let file = writer.streams.scan().unwrap().pop().unwrap();
  let source = writer.streams.storage().path(&file.key);
  drop(writer);
  // The former key format allowed any agent label, including the exact
  // string now used as the scoped owner's input to the storage adapter.
  let owner = crate::stream::ResultOwner::node(Some("caller")).key();
  let legacy = storage.join(format!(
    "{}-{id}.jsonl",
    result_core::agent_prefix(Some(&owner))
  ));
  std::fs::rename(source, &legacy).unwrap();
  let reader = backend(&storage);
  let read = result(&reader, METHOD_RESULT_READ, "caller", None, &id).unwrap_err();
  assert_eq!(read.reason(), Some(REASON_RESULT_UNAVAILABLE));
  assert_eq!(
    result(&reader, METHOD_RESULT_LIST, "caller", None, &id).unwrap()["total"],
    0
  );
  assert_eq!(
    result(&reader, METHOD_RESULT_RELEASE, "caller", None, &id).unwrap()["released"],
    false
  );
  assert!(legacy.is_file());
  assert_eq!(
    reader.streams.scan().unwrap()[0].id,
    id,
    "cleanup can still find it"
  );
}

#[tokio::test]
async fn result_ownership_survives_restart_without_crossing_agent_workspace_or_node_boundaries() {
  let storage = temp_dir("result-owners");
  let writer = backend(&storage);
  let root = temp_dir("result-first");
  let first = opened(&writer, &root).name;
  let other_root = temp_dir("result-other");
  let other = opened(&writer, &other_root).name;
  let targets = [Some(first.as_str()), Some(other.as_str()), None];
  let mut ids = Vec::new();
  for target in targets {
    ids.push(produce(&writer, target, &root, target == Some(other.as_str())).await);
  }
  for (owner, id) in targets.into_iter().zip(&ids) {
    for target in targets {
      for agent in ["caller", "other"] {
        let listed = result(&writer, METHOD_RESULT_LIST, agent, target, id).unwrap();
        if owner == target && agent == "caller" {
          assert_eq!(listed["total"], 1);
          assert_eq!(listed["results"][0]["id"], id.as_str());
          continue;
        }
        assert!(
          !listed["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == id.as_str())
        );
        assert!(!listed["page"]["text"].as_str().unwrap().contains(id));
        let refusal = result(&writer, METHOD_RESULT_READ, agent, target, id).unwrap_err();
        assert_eq!(refusal.reason(), Some(REASON_RESULT_UNAVAILABLE));
        let released = result(&writer, METHOD_RESULT_RELEASE, agent, target, id).unwrap();
        assert_eq!(released["released"], false);
      }
    }
  }
  drop(writer);
  // The result store survives a restart; the workspace aliases must be
  // reopened at the same roots to identify the original output.
  let reader = backend(&storage);
  opened(&reader, &root);
  opened(&reader, &other_root);
  for (owner, id) in targets.into_iter().zip(&ids) {
    let page = result(&reader, METHOD_RESULT_READ, "caller", owner, id).unwrap();
    assert!(page["text"].as_str().unwrap().contains("retained output"));
    let released = result(&reader, METHOD_RESULT_RELEASE, "caller", owner, id).unwrap();
    assert_eq!(released["released"], true);
    assert_eq!(
      result(&reader, METHOD_RESULT_LIST, "caller", owner, id).unwrap()["total"],
      0
    );
  }
}

#[tokio::test]
async fn reopening_an_alias_at_a_different_root_separates_results_until_the_same_root_returns() {
  let storage = temp_dir("result-reopen-store");
  let first_root = temp_dir("result-reopen-first");
  let second_root = temp_dir("result-reopen-second");
  let other_root = temp_dir("result-reopen-other");
  let writer = backend(&storage);
  open_named(&writer, &first_root, "proj");
  open_named(&writer, &other_root, "other");

  let old = produce(&writer, Some("proj"), &first_root, false).await;
  let teammate = produce_as(&writer, "teammate", Some("proj"), &first_root, true).await;
  let other = produce(&writer, Some("other"), &other_root, false).await;
  let node = produce(&writer, None, &first_root, false).await;

  close_alias(&writer, "proj");
  // An unknown workspace alias has no root to resolve and must not fall back
  // to node ownership.
  assert_eq!(
    result(&writer, METHOD_RESULT_READ, "caller", Some("proj"), &old)
      .unwrap_err()
      .reason(),
    Some(REASON_RESULT_UNAVAILABLE)
  );
  assert_eq!(
    result(&writer, METHOD_RESULT_LIST, "caller", Some("proj"), &old).unwrap()["total"],
    0
  );
  assert_eq!(
    result(&writer, METHOD_RESULT_RELEASE, "caller", Some("proj"), &old).unwrap()["released"],
    false
  );
  open_named(&writer, &second_root, "proj");
  let moved = produce(&writer, Some("proj"), &second_root, false).await;

  // A different root under the same alias owns only what it produced there.
  let listed = result(&writer, METHOD_RESULT_LIST, "caller", Some("proj"), &old).unwrap();
  assert_eq!(listed["total"], 1);
  assert_eq!(listed["results"][0]["id"], moved.as_str());
  assert!(!listed["page"]["text"].as_str().unwrap().contains(&old));
  assert_eq!(
    result(&writer, METHOD_RESULT_READ, "caller", Some("proj"), &old)
      .unwrap_err()
      .reason(),
    Some(REASON_RESULT_UNAVAILABLE)
  );
  assert_eq!(
    result(&writer, METHOD_RESULT_RELEASE, "caller", Some("proj"), &old).unwrap()["released"],
    false
  );
  assert_eq!(
    result(
      &writer,
      METHOD_RESULT_READ,
      "teammate",
      Some("proj"),
      &teammate
    )
    .unwrap_err()
    .reason(),
    Some(REASON_RESULT_UNAVAILABLE)
  );
  assert!(
    result(&writer, METHOD_RESULT_READ, "caller", Some("proj"), &moved).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );

  // Other callers, workspaces and the node target keep their own results.
  assert!(
    result(&writer, METHOD_RESULT_READ, "caller", Some("other"), &other).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
  assert!(
    result(&writer, METHOD_RESULT_READ, "caller", None, &node).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );

  // Returning the alias to the original root recovers the original results
  // without exposing the second root's result.
  close_alias(&writer, "proj");
  open_named(&writer, &first_root, "proj");
  assert!(
    result(&writer, METHOD_RESULT_READ, "caller", Some("proj"), &old).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
  assert!(
    result(
      &writer,
      METHOD_RESULT_READ,
      "teammate",
      Some("proj"),
      &teammate
    )
    .unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
  assert_eq!(
    result(&writer, METHOD_RESULT_READ, "caller", Some("proj"), &moved)
      .unwrap_err()
      .reason(),
    Some(REASON_RESULT_UNAVAILABLE)
  );
  assert_eq!(
    result(&writer, METHOD_RESULT_LIST, "caller", Some("proj"), &old).unwrap()["total"],
    1
  );

  // A restarted node recovers the same root after the alias is reopened; the
  // result store itself is the only state that survived.
  drop(writer);
  let reader = backend(&storage);
  open_named(&reader, &first_root, "proj");
  open_named(&reader, &other_root, "other");
  assert!(
    result(&reader, METHOD_RESULT_READ, "caller", Some("proj"), &old).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
  assert_eq!(
    result(&reader, METHOD_RESULT_LIST, "caller", Some("proj"), &old).unwrap()["total"],
    1
  );
  assert_eq!(
    result(&reader, METHOD_RESULT_RELEASE, "caller", Some("proj"), &old).unwrap()["released"],
    true
  );
  assert_eq!(
    result(&reader, METHOD_RESULT_LIST, "caller", Some("proj"), &old).unwrap()["total"],
    0
  );
  assert!(
    result(
      &reader,
      METHOD_RESULT_READ,
      "teammate",
      Some("proj"),
      &teammate
    )
    .unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
  assert!(
    result(&reader, METHOD_RESULT_READ, "caller", Some("other"), &other).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
  assert!(
    result(&reader, METHOD_RESULT_READ, "caller", None, &node).unwrap()["text"]
      .as_str()
      .unwrap()
      .contains("retained output")
  );
}

fn binding_for(workspace: &str, registration: Option<&str>) -> RequestBinding {
  RequestBinding {
    node_id: "node-a".to_string(),
    workspace: Some(workspace.to_string()),
    registration: registration.map(str::to_string),
  }
}

#[tokio::test]
async fn result_access_pins_the_current_registration_and_the_durable_root_owner() {
  let storage = temp_dir("result-binding-store");
  let root = temp_dir("result-binding-root");
  let other_root = temp_dir("result-binding-other");
  let writer = backend(&storage);

  let opened = open_named(&writer, &root, "proj");
  let old = opened.registration.clone().expect("registration token");
  let id = produce(&writer, Some("proj"), &root, false).await;

  // A bound result call while the workspace is absent is stale, not gone: the
  // result itself is still held by its durable owner.
  close_alias(&writer, "proj");
  for method in [
    METHOD_RESULT_READ,
    METHOD_RESULT_LIST,
    METHOD_RESULT_RELEASE,
  ] {
    let absent = result_bound(
      &writer,
      method,
      "caller",
      Some("proj"),
      &id,
      Some(binding_for("proj", Some(&old))),
    )
    .unwrap_err();
    assert_eq!(absent.code.as_str(), "precondition_failed", "{method}");
    assert_eq!(
      absent.reason(),
      Some(crate::workspace::REASON_STALE_BINDING),
      "{method}"
    );
  }

  // Same name and same root reopened: a new registration for the same durable
  // result owner. Only the current token resolves the owner.
  let reopened = open_named(&writer, &root, "proj");
  let current = reopened.registration.clone().expect("registration token");
  assert_ne!(old, current, "a reopen is a new working generation");
  let stale = result_bound(
    &writer,
    METHOD_RESULT_READ,
    "caller",
    Some("proj"),
    &id,
    Some(binding_for("proj", Some(&old))),
  )
  .unwrap_err();
  assert_eq!(stale.code.as_str(), "precondition_failed");
  assert_eq!(stale.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  let page = result_bound(
    &writer,
    METHOD_RESULT_READ,
    "caller",
    Some("proj"),
    &id,
    Some(binding_for("proj", Some(&current))),
  )
  .expect("the current registration and durable owner read the result");
  assert!(page["text"].as_str().unwrap().contains("retained output"));
  let listed = result_bound(
    &writer,
    METHOD_RESULT_LIST,
    "caller",
    Some("proj"),
    &id,
    Some(binding_for("proj", Some(&current))),
  )
  .expect("the current registration lists the result");
  assert_eq!(listed["total"], 1);

  // A binding for another workspace alias cannot read this workspace's result.
  let wrong_alias = result_bound(
    &writer,
    METHOD_RESULT_READ,
    "caller",
    Some("proj"),
    &id,
    Some(binding_for("other", Some(&current))),
  )
  .unwrap_err();
  assert_eq!(wrong_alias.code.as_str(), "precondition_failed");
  assert_eq!(
    wrong_alias.reason(),
    Some(crate::workspace::REASON_STALE_BINDING)
  );

  // A workspace result call cannot silently become node-scoped under a
  // workspace binding.
  let node_scoped = result_bound(
    &writer,
    METHOD_RESULT_READ,
    "caller",
    None,
    &id,
    Some(binding_for("proj", Some(&current))),
  )
  .unwrap_err();
  assert_eq!(
    node_scoped.reason(),
    Some(crate::workspace::REASON_STALE_BINDING)
  );

  // The same alias rebound to another root is another owner: even with the
  // current registration token, the old result is not read there.
  close_alias(&writer, "proj");
  let moved = open_named(&writer, &other_root, "proj");
  let moved_token = moved.registration.clone().expect("registration token");
  let unavailable = result_bound(
    &writer,
    METHOD_RESULT_READ,
    "caller",
    Some("proj"),
    &id,
    Some(binding_for("proj", Some(&moved_token))),
  )
  .unwrap_err();
  assert_eq!(unavailable.code.as_str(), "gone");
  assert_eq!(unavailable.reason(), Some(REASON_RESULT_UNAVAILABLE));
}

#[tokio::test]
async fn a_real_dispatcher_refuses_bound_result_access_against_absent_or_stale_registration() {
  let storage = temp_dir("result-dispatcher-store");
  let root = temp_dir("result-dispatcher-root");
  let other_root = temp_dir("result-dispatcher-other");
  let writer = Arc::new(backend(&storage));
  let opened = open_named(&writer, &root, "proj");
  let old = opened.registration.clone().expect("registration token");
  let id = produce(&writer, Some("proj"), &root, false).await;

  let (mut dispatcher, mut answers) = linked(Arc::clone(&writer) as Arc<dyn Backend>);

  // Absent workspace under a pinned registration: precondition_failed, never
  // gone (which would tell the caller the result was retired).
  close_alias(&writer, "proj");
  let absent = dispatched(
    &mut dispatcher,
    &mut answers,
    result_request(
      METHOD_RESULT_READ,
      "caller",
      Some("proj"),
      &id,
      Some(binding_for("proj", Some(&old))),
    ),
  )
  .await;
  let Response::Err { error, .. } = absent else {
    panic!("an absent bound workspace must refuse: {absent:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));

  // Same-root reopen: the old token stays stale, the current token reads the
  // result at the durable owner.
  let reopened = open_named(&writer, &root, "proj");
  let current = reopened.registration.clone().expect("registration token");
  let stale = dispatched(
    &mut dispatcher,
    &mut answers,
    result_request(
      METHOD_RESULT_READ,
      "caller",
      Some("proj"),
      &id,
      Some(binding_for("proj", Some(&old))),
    ),
  )
  .await;
  let Response::Err { error, .. } = stale else {
    panic!("a stale bound result call must refuse: {stale:?}");
  };
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::workspace::REASON_STALE_BINDING));
  let fresh = dispatched(
    &mut dispatcher,
    &mut answers,
    result_request(
      METHOD_RESULT_READ,
      "caller",
      Some("proj"),
      &id,
      Some(binding_for("proj", Some(&current))),
    ),
  )
  .await;
  let Response::Ok { result, .. } = fresh else {
    panic!("the current registration reads the result: {fresh:?}");
  };
  assert!(result["text"].as_str().unwrap().contains("retained output"));

  // Another root under the same alias does not inherit the old owner.
  close_alias(&writer, "proj");
  let moved = open_named(&writer, &other_root, "proj");
  let moved_token = moved.registration.clone().expect("registration token");
  let unavailable = dispatched(
    &mut dispatcher,
    &mut answers,
    result_request(
      METHOD_RESULT_READ,
      "caller",
      Some("proj"),
      &id,
      Some(binding_for("proj", Some(&moved_token))),
    ),
  )
  .await;
  let Response::Err { error, .. } = unavailable else {
    panic!("an unrelated root must not read the old result: {unavailable:?}");
  };
  assert_eq!(error.code.as_str(), "gone");
  assert_eq!(error.reason(), Some(REASON_RESULT_UNAVAILABLE));
}
