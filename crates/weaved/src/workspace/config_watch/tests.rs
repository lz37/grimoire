use std::fs;
use std::time::Instant;

use serde_json::{Value, json};
use sigil_protocol::frame::NOTIFY_CONFIG_CHANGED;
use sigil_protocol::rpc::workspace::WorkspaceOpenParams;

use super::*;
use crate::test_support::temp_dir;

fn setup() -> (Arc<Registry>, Arc<Notices>) {
  let registry = Arc::new(Registry::new());
  let notices = Notices::with_window(Duration::from_millis(125));
  registry.watch(Arc::clone(&notices));
  (registry, notices)
}

fn open(registry: &Registry, dir: &Path, agent: &str) -> u64 {
  registry
    .open_for(
      agent,
      &WorkspaceOpenParams {
        path: dir.to_string_lossy().into_owned(),
        name: Some("proj".into()),
        direnv: None,
        timeout_ms: None,
      },
      None,
    )
    .unwrap();
  registry.identity("proj").unwrap()
}

fn notice(notices: &Notices) -> Value {
  let deadline = Instant::now() + Duration::from_secs(4);
  loop {
    let batch = notices.ready(Instant::now());
    if let [notice] = batch.as_slice() {
      assert_eq!(notice.kind, NOTIFY_CONFIG_CHANGED);
      return notice.data.clone();
    }
    assert!(
      batch.is_empty() && Instant::now() < deadline,
      "expected a single change, got {batch:?}"
    );
    std::thread::sleep(Duration::from_millis(10));
  }
}

#[test]
fn empty_registration_watches_atomic_changes_across_leases_without_activating_them() {
  let (registry, notices) = setup();
  let root = temp_dir("watch-empty");
  let id = open(&registry, &root, "first");
  assert_eq!(open(&registry, &root, "second"), id);
  assert_eq!(registry.release_agent("first")[0].holder_count, 1);
  let config = root.join(".mcp.json");
  let temporary = root.join(".tmp");
  fs::write(&config, "{").unwrap();
  fs::write(
    &temporary,
    r#"{"mcpServers":{"new":{"command":"private-value"}}}"#,
  )
  .unwrap();
  fs::rename(&temporary, &config).unwrap();
  assert_eq!(
    notice(&notices),
    json!({"workspace":"proj", "changes":[{"family":"mcp","kind":"added","server":"new"}]})
  );
  assert!(registry.mcp("proj").unwrap().servers.is_empty());
  let staged = registry.prepare_mcp_reload("proj").unwrap();
  registry.commit_mcp_reload(&staged, None).unwrap();
  assert_eq!(registry.status_snapshot("proj", None).unwrap().1, None);
  fs::remove_file(&config).unwrap();
  assert_eq!(
    notice(&notices)["changes"],
    json!([{"family":"mcp","kind":"removed","server":"new"}])
  );
  fs::write(
    &config,
    r#"{ "mcpServers": { "new": {"enabled":true, "command": "private-value"} } }"#,
  )
  .unwrap();
  assert_eq!(registry.status_snapshot("proj", None).unwrap().1, None);
  fs::write(
    &config,
    r#"{"mcpServers":{"new":{"command":"private-value","enabled":false}}}"#,
  )
  .unwrap();
  assert_eq!(notice(&notices)["changes"][0]["kind"], "disabled");
}

#[test]
fn pending_is_relative_to_the_selected_applied_version_even_when_an_edit_overtakes_reload() {
  let (registry, notices) = setup();
  let root = temp_dir("watch-overlap");
  open(&registry, &root, "agent");
  let config = root.join(".mcp.json");
  fs::write(
    &config,
    r#"{"mcpServers":{"a":{"command":"old"},"b":{"command":"b"}}}"#,
  )
  .unwrap();
  let staged = registry.prepare_mcp_reload("proj").unwrap();
  fs::write(
    &config,
    r#"{"mcpServers":{"a":{"command":"new"},"b":{"command":"b"}}}"#,
  )
  .unwrap();
  assert_eq!(
    registry.status_snapshot("proj", None).unwrap().1.unwrap()[0].kind,
    Kind::Added
  );
  registry
    .commit_mcp_reload(&staged, Some(&["a".into()]))
    .unwrap();
  let changes = registry.status_snapshot("proj", None).unwrap().1.unwrap();
  assert_eq!(
    changes,
    [
      fact(Family::Mcp, Kind::Modified, Some("a")),
      fact(Family::Mcp, Kind::Added, Some("b"))
    ]
  );
  fs::write(&config, "not JSON").unwrap();
  assert!(registry.prepare_mcp_reload("proj").is_err());
  assert_eq!(
    registry.status_snapshot("proj", None).unwrap().1.unwrap(),
    [fact(Family::Mcp, Kind::Invalid, None)]
  );
  assert_eq!(
    registry.mcp("proj").unwrap().servers,
    staged.current().servers[..1]
  );
  fs::write(&config, r#"{"mcpServers":{"a":{"command":"old"}}}"#).unwrap();
  assert_eq!(registry.status_snapshot("proj", None).unwrap().1, None);
  assert!(
    notices
      .ready(Instant::now() + Duration::from_secs(1))
      .is_empty()
  );
}

#[test]
fn close_admission_retracts_queued_changes_and_fences_old_generation_reads() {
  let (registry, notices) = setup();
  let root = temp_dir("watch-old");
  let id = open(&registry, &root, "owner");
  let watches = registry.watches.get().unwrap();
  let stale = Arc::clone(&lock(&watches.directories)[&registry.root("proj").unwrap()][0]);
  fs::write(root.join(".lsp.json"), r#"{"servers":{"old":{}}}"#).unwrap();
  assert_eq!(
    registry.status_snapshot("proj", None).unwrap().1.unwrap()[0]
      .server
      .as_deref(),
    Some("old")
  );
  let admission = registry
    .release_agent("owner")
    .pop()
    .unwrap()
    .admission
    .unwrap();
  assert!(
    notices
      .ready(Instant::now() + Duration::from_secs(1))
      .is_empty()
  );
  assert!(registry.finish_close("proj", admission.registration));
  let second = temp_dir("watch-second");
  let fresh = open(&registry, &second, "owner");
  assert_ne!(id, fresh);
  fs::write(second.join(".lsp.json"), r#"{"servers":{"new":{}}}"#).unwrap();
  fs::write(root.join(".lsp.json"), "{").unwrap();
  stale.refresh(&registry, &notices, |_, _| {
    panic!("retired binding published")
  });
  assert_eq!(
    notice(&notices),
    json!({"workspace":"proj", "changes":[{"family":"lsp", "kind":"added", "server":"new"}]})
  );
}

#[test]
fn node_watches_only_its_loaded_table_and_shares_the_directory_with_a_workspace() {
  let root = temp_dir("watch-node");
  let source = root.join("custom.toml");
  fs::write(&source, "name = 'first'").unwrap();
  let registry = Arc::new(Registry::with_node_mcp(
    Default::default(),
    Some(source.clone()),
    Vec::new(),
  ));
  let notices = Notices::with_window(Duration::from_millis(125));
  registry.watch(Arc::clone(&notices));
  fs::write(&source, "name = 'second'\n[mcp]\nidle_ms = 10").unwrap();
  assert_eq!(registry.mcp_snapshot(None).unwrap().1, None);
  open(&registry, &root, "owner");
  registry.release_agent("owner");
  fs::write(&source, "[mcp.servers.tool]\ncommand='classified'").unwrap();
  assert_eq!(
    notice(&notices),
    json!({"changes":[{"family":"mcp","kind":"added","server":"tool"}]})
  );
  assert!(registry.node_mcp().servers.is_empty());
}

#[cfg(unix)]
#[test]
fn passive_reads_reject_replaced_pipes_without_stalling_other_bindings() {
  let root = temp_dir("watch-pipe");
  let source = root.join("config.toml");
  fs::write(&source, "").unwrap();
  let registry = Arc::new(Registry::with_node_mcp(
    Default::default(),
    Some(source.clone()),
    Vec::new(),
  ));
  let notices = Notices::with_window(Duration::from_millis(125));
  registry.watch(Arc::clone(&notices));
  open(&registry, &root, "owner");
  for path in [
    root.join(".mcp.json"),
    root.join(".lsp.json"),
    source.clone(),
  ] {
    let fifo = root.join("incoming");
    assert!(
      std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .unwrap()
        .success()
    );
    fs::rename(&fifo, path).unwrap();
  }
  let (tx, rx) = std::sync::mpsc::channel();
  let read = Arc::clone(&registry);
  std::thread::spawn(move || {
    let ws = read.status_snapshot("proj", None).unwrap().1;
    let node = read.mcp_snapshot(None).unwrap().1;
    tx.send((ws, node)).unwrap();
  });
  let (ws, node) = rx
    .recv_timeout(Duration::from_secs(3))
    .expect("passive open blocked on a pipe");
  assert_eq!(
    ws.unwrap(),
    [
      fact(Family::Mcp, Kind::Invalid, None),
      fact(Family::Lsp, Kind::Invalid, None)
    ]
  );
  assert_eq!(node.unwrap(), [fact(Family::Mcp, Kind::Invalid, None)]);
  let replacement = root.join("incoming");
  fs::write(&replacement, "[mcp.servers.fresh]\ncommand='ok'").unwrap();
  fs::rename(replacement, source).unwrap();
  assert_eq!(
    registry.mcp_snapshot(None).unwrap().1.unwrap(),
    [fact(Family::Mcp, Kind::Added, Some("fresh"))]
  );
}

#[test]
fn a_reload_never_hides_a_server_from_both_status_and_pending() {
  let (registry, _) = setup();
  let root = temp_dir("watch-commit");
  open(&registry, &root, "owner");
  let empty = registry.prepare_mcp_reload("proj").unwrap();
  fs::write(
    root.join(".mcp.json"),
    r#"{"mcpServers":{"added":{"command":"a"}}}"#,
  )
  .unwrap();
  let populated = registry.prepare_mcp_reload("proj").unwrap();
  std::thread::scope(|scope| {
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let other = Arc::clone(&barrier);
    let writer = Arc::clone(&registry);
    scope.spawn(move || {
      for stage in [&populated, &empty].into_iter().cycle().take(32) {
        other.wait();
        writer.commit_mcp_reload(stage, None).unwrap();
      }
    });
    let mut observed = Vec::new();
    for _ in 0..32 {
      barrier.wait();
      let (ws, changes) = registry.mcp_snapshot(Some("proj")).unwrap();
      observed.push((ws.servers.len(), changes));
    }
    for (count, changes) in observed {
      assert!(matches!(count, 0 | 1));
      assert_eq!(
        changes,
        (count == 0).then(|| vec![fact(Family::Mcp, Kind::Added, Some("added"))])
      );
    }
  });
}

#[test]
fn unavailable_directory_reports_failure_but_status_still_repairs_silent_changes() {
  let missing = temp_dir("watch-failure").join("not-yet-created");
  let source = missing.join("weaved.toml");
  let registry = Arc::new(Registry::with_node_mcp(
    Default::default(),
    Some(source.clone()),
    Vec::new(),
  ));
  registry.watch(Notices::new());
  fs::create_dir(&missing).unwrap();
  fs::write(&source, "[mcp.servers.alpha]\ncommand='one'").unwrap();
  assert_eq!(
    registry.mcp_snapshot(None).unwrap().1.unwrap(),
    [
      fact(Family::Mcp, Kind::Added, Some("alpha")),
      fact(Family::Mcp, Kind::WatchFailed, None)
    ]
  );
  let staged = registry.prepare_node_mcp_reload().unwrap();
  registry.commit_mcp_reload(&staged, None).unwrap();
  assert_eq!(
    registry.mcp_snapshot(None).unwrap().1.unwrap(),
    [fact(Family::Mcp, Kind::WatchFailed, None)]
  );
}

#[cfg(unix)]
#[test]
fn environment_config_edits_are_pending_until_reload_and_never_reapplied_by_watching() {
  use std::os::unix::fs::PermissionsExt;

  use crate::config::EnvironmentConfig;

  let scratch = temp_dir("watch-environment");
  let project = scratch.join("project");
  fs::create_dir(&project).unwrap();
  let script = scratch.join("fixture-mise");
  fs::write(&script, "#!/bin/sh\nexec cat env.json\n").unwrap();
  fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
  fs::write(project.join("env.json"), r#"{"A":"1"}"#).unwrap();
  fs::write(project.join("mise.toml"), "[env]\nA = \"1\"\n").unwrap();

  let registry = Arc::new(Registry::with_environment(EnvironmentConfig {
    mise: true,
    mise_bin: Some(script.to_string_lossy().into_owned()),
    ..EnvironmentConfig::default()
  }));
  let notices = Notices::with_window(Duration::from_millis(125));
  registry.watch(Arc::clone(&notices));
  open(&registry, &project, "owner");
  assert_eq!(registry.status_snapshot("proj", None).unwrap().1, None);

  fs::write(project.join("mise.toml"), "[env]\nA = \"1\"\n# edited\n").unwrap();
  assert_eq!(
    notice(&notices),
    json!({
      "workspace": "proj",
      "changes": [{"family": "environment", "kind": "modified", "server": "mise.toml"}]
    })
  );
  assert_eq!(
    registry.environment("proj").unwrap().lookup("A"),
    Some("1"),
    "watching an edit never reapplies the environment"
  );
  let pending = registry.status_snapshot("proj", None).unwrap().1.unwrap();
  assert_eq!(pending.len(), 1);
  assert_eq!(pending[0].family, Family::Environment);
  assert_eq!(pending[0].kind, Kind::Modified);
  assert_eq!(pending[0].server.as_deref(), Some("mise.toml"));

  registry
    .reload(&sigil_protocol::rpc::workspace::WorkspaceNameParams {
      name: "proj".into(),
    })
    .unwrap();
  assert_eq!(registry.status_snapshot("proj", None).unwrap().1, None);

  fs::remove_file(project.join("mise.toml")).unwrap();
  assert_eq!(
    notice(&notices)["changes"],
    json!([{"family": "environment", "kind": "removed", "server": "mise.toml"}])
  );
  registry
    .reload(&sigil_protocol::rpc::workspace::WorkspaceNameParams {
      name: "proj".into(),
    })
    .unwrap();
  fs::write(project.join("mise.toml"), "[env]\nA = \"1\"\n").unwrap();
  assert_eq!(
    notice(&notices)["changes"],
    json!([{"family": "environment", "kind": "added", "server": "mise.toml"}])
  );
}
