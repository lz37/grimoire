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
  let mut params = json!({});
  if let Some(name) = workspace {
    params["workspace"] = json!(name);
  }
  if method != METHOD_RESULT_LIST {
    params["id"] = json!(id);
  }
  let mut rpc = request("result", method, params, 5_000);
  rpc.agent = Some(agent.to_owned());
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
