use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::exec::{StopSignal, StreamTask, Terminal};
use crate::workspace::Registry;
use crate::workspace::mcp::test_server::{write_node_entries, write_node_servers};

/// Write one `.mcp.json` into a fixture workspace.
fn configure(root: &std::path::Path, entries: Value) {
  std::fs::write(
    root.join(".mcp.json"),
    json!({ "mcpServers": entries }).to_string(),
  )
  .expect("write mcp config");
}

/// Re-read and install every entry, exactly as an all-servers reload does.
fn reload_all(registry: &Registry, name: &str) -> McpWorkspace {
  let staged = registry.prepare_mcp_reload(name).expect("reload config");
  registry
    .commit_mcp_reload(&staged, None)
    .expect("install the re-read configuration");
  staged.current().clone()
}

/// Re-read the configuration and wait for every selected reconcile.
///
/// The previous snapshot is the caller's; the registry re-read produces the
/// current one, exactly as the RPC does it.
async fn reconciled(
  harness: &Harness,
  registry: &Arc<Registry>,
  previous: &McpWorkspace,
  servers: Option<&[String]>,
) -> (McpWorkspace, Vec<McpServerState>) {
  let current = reload_all(registry, &previous.name);
  let jobs = harness
    .runtime
    .accept_reload(Arc::clone(registry), previous, &current, servers)
    .expect("accept the reload");
  let mut states = Vec::with_capacity(jobs.len());
  for job in jobs {
    states.push(
      job
        .wait(Duration::from_secs(5))
        .await
        .expect("the accepted reconcile settles"),
    );
  }
  (current, states)
}

fn selected(workspace: &McpWorkspace) -> Vec<&McpServer> {
  workspace.servers.iter().collect()
}

/// The command of each entry a configuration lists, in order.
fn commands(workspace: &McpWorkspace) -> Vec<&str> {
  workspace
    .servers
    .iter()
    .map(|server| server.command.as_str())
    .collect()
}

/// One `mcp.reload` through the real request path, so the transaction the RPC
/// runs — parse, validate the selection, install, accept — is what is exercised.
async fn rpc(harness: &Harness, registry: &Arc<Registry>, params: Value) -> Terminal {
  let (out, _events) = tokio::sync::mpsc::channel(8);
  crate::workspace::mcp::reload(
    StreamTask {
      request: crate::test_support::request(
        "reload",
        sigil_protocol::rpc::methods::METHOD_MCP_RELOAD,
        params,
        5_000,
      ),
      out,
      stop: StopSignal::new(),
      watch: crate::observe::Watch::new(),
    },
    Arc::clone(registry),
    Arc::clone(&harness.runtime),
  )
  .await
}

/// The per-server answer one successful reload carries.
fn terminal_states(terminal: Terminal) -> Vec<McpServerState> {
  match terminal {
    Terminal::Ok(value) => {
      serde_json::from_value::<sigil_protocol::rpc::mcp::McpLifecycleResult>(value)
        .expect("lifecycle result shape")
        .servers
    }
    Terminal::Err(error) => panic!("the reload must succeed: {}", error.message),
  }
}

#[tokio::test]
async fn a_selective_reload_leaves_the_other_servers_for_their_own_reload() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let alpha2 = harness.server("alpha2", Fixture::default());
  let beta = harness.server("beta", Fixture::default());
  let beta2 = harness.server("beta2", Fixture::default());
  let (registry, workspace) = project("mcp-reload-selective", &["alpha", "beta"]);
  harness
    .runtime
    .start(&workspace, &selected(&workspace))
    .await
    .expect("start the enabled servers");
  assert_eq!(alpha.initializes(), 1);
  assert_eq!(beta.initializes(), 1);

  configure(
    &workspace.root,
    json!({
        "alpha": { "command": "alpha2" },
        "beta": { "command": "beta2" },
    }),
  );

  // A selection this target does not configure installs nothing, so the pending
  // changes are exactly as they were.
  let Terminal::Err(error) = rpc(
    &harness,
    &registry,
    json!({ "workspace": "proj", "servers": ["nope"] }),
  )
  .await
  else {
    panic!("an unknown name is refused before anything is installed");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha", "beta"],
    "a refused selection leaves the applied configuration alone"
  );
  assert_eq!(alpha.initializes(), 1);
  assert_eq!(beta.initializes(), 1);

  // Only alpha is reconciled, and only alpha's entry is installed.
  let states = terminal_states(
    rpc(
      &harness,
      &registry,
      json!({ "workspace": "proj", "servers": ["alpha"] }),
    )
    .await,
  );
  assert_eq!(states.len(), 1, "only the named server was reconciled");
  assert_eq!(states[0].server, "alpha");
  assert_eq!(states[0].status, WorkspaceStatus::Running);
  assert_eq!(alpha2.initializes(), 1, "the changed entry started once");
  eventually("the changed server's old process ends", || {
    alpha.open() == 0
  })
  .await;
  assert_eq!(beta.initializes(), 1, "beta was not this reload's business");
  // Every field is compared, not just the command, so a change the earlier
  // reload left unreconciled is still visible here.
  let pending = registry.prepare_mcp_reload("proj").expect("prepare");
  assert_ne!(
    pending.previous().servers[1],
    pending.current().servers[1],
    "beta's own change stays pending"
  );
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha2", "beta"],
    "beta keeps the entry its process still runs"
  );

  // Beta's own reload still sees the change its earlier omission left pending.
  let beta_states = terminal_states(
    rpc(
      &harness,
      &registry,
      json!({ "workspace": "proj", "servers": ["beta"] }),
    )
    .await,
  );
  assert_eq!(beta_states.len(), 1);
  assert_eq!(beta_states[0].status, WorkspaceStatus::Running);
  assert_eq!(
    beta2.initializes(),
    1,
    "the delayed reload replaced the process the earlier one left running"
  );
  eventually("the stale process ends", || beta.open() == 0).await;
  assert_eq!(
    alpha2.initializes(),
    1,
    "the second reload did not touch alpha"
  );
  assert_eq!(
    commands(&registry.mcp("proj").expect("mcp")),
    ["alpha2", "beta2"]
  );
}

#[tokio::test]
async fn a_selected_unchanged_reload_starts_down_and_replaces_running_only_for_that_name() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let beta = harness.server("beta", Fixture::default());
  let (registry, workspace) = project("mcp-reload-unchanged", &["alpha", "beta"]);
  harness
    .runtime
    .start(&workspace, &[&workspace.servers[1]])
    .await
    .expect("start only beta");

  for handshakes in 1..=2 {
    let states = terminal_states(
      rpc(
        &harness,
        &registry,
        json!({"workspace":"proj", "servers":["alpha"]}),
      )
      .await,
    );
    assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);
    assert_eq!(alpha.initializes(), handshakes);
    assert_eq!(alpha.open(), 1);
    assert_eq!(beta.initializes(), 1);
    assert_eq!(beta.open(), 1);
  }
}

#[tokio::test]
async fn a_selective_node_reload_leaves_the_other_servers_for_their_own_reload() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let alpha2 = harness.server("alpha2", Fixture::default());
  let beta = harness.server("beta", Fixture::default());
  let beta2 = harness.server("beta2", Fixture::default());
  let dir = crate::test_support::temp_dir("mcp-reload-node-selective");
  let path = dir.join("weaved.toml");
  write_node_servers(&path, &["alpha", "beta"]);
  let servers = crate::config::Config::node_mcp_from_file(&path).expect("node server table");
  let registry = Arc::new(Registry::with_node_mcp(
    crate::config::EnvironmentConfig::default(),
    Some(path.clone()),
    servers,
  ));
  let scope = registry.node_mcp();
  harness
    .runtime
    .start(&scope, &selected(&scope))
    .await
    .expect("start the node servers");
  assert_eq!(alpha.initializes(), 1);
  assert_eq!(beta.initializes(), 1);

  write_node_entries(
    &path,
    json!({
      "alpha": { "command": "alpha2" },
      "beta": { "command": "beta2" },
    }),
  );
  let states = terminal_states(rpc(&harness, &registry, json!({ "servers": ["alpha"] })).await);
  assert_eq!(states.len(), 1);
  assert_eq!(
    states[0].status,
    WorkspaceStatus::Running,
    "{:?}",
    states[0].error
  );
  assert_eq!(alpha2.initializes(), 1);
  eventually("the node entry's old process ends", || alpha.open() == 0).await;
  assert_eq!(beta.initializes(), 1, "beta was not this reload's business");
  assert_eq!(commands(&registry.node_mcp()), ["alpha2", "beta"]);

  let beta_states = terminal_states(rpc(&harness, &registry, json!({ "servers": ["beta"] })).await);
  assert_eq!(beta_states.len(), 1);
  assert_eq!(
    beta2.initializes(),
    1,
    "the node table kept beta's old entry until beta's own reload"
  );
  eventually("the node entry's stale process ends", || beta.open() == 0).await;
  assert_eq!(commands(&registry.node_mcp()), ["alpha2", "beta2"]);
}

#[tokio::test]
async fn one_failed_start_keeps_the_other_servers_running_and_their_statuses() {
  let harness = Harness::new();
  let good = harness.server("alpha", Fixture::default());
  let bad = harness.server("beta", Fixture::default().refusing());
  let (_registry, workspace) = project("mcp-partial-start", &["alpha", "beta"]);

  let states = harness
    .runtime
    .start(&workspace, &selected(&workspace))
    .await
    .expect("a start answers one state per server, even when one fails");

  assert_eq!(states[0].server, "alpha");
  assert_eq!(states[0].status, WorkspaceStatus::Running);
  assert!(states[0].error.is_none());
  assert_eq!(states[1].server, "beta");
  assert_eq!(states[1].status, WorkspaceStatus::Degraded);
  assert_eq!(
    states[1].error.as_ref().and_then(ProtocolError::reason),
    Some(crate::workspace::mcp::REASON_MCP_START_FAILED),
    "the failed server carries its own reason"
  );

  // The workspace projection keeps both outcomes, not just the failure.
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "alpha"),
    WorkspaceStatus::Running
  );
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "beta"),
    WorkspaceStatus::Degraded
  );
  assert_eq!(good.initializes(), 1, "the healthy server was started once");
  assert_eq!(bad.initializes(), 0, "the refusing server never handshook");
}

#[tokio::test]
async fn a_reload_without_a_selection_refreshes_every_enabled_entry() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let beta = harness.server("beta", Fixture::default());
  let beta2 = harness.server("beta2", Fixture::default());
  let delta = harness.server("delta", Fixture::default());
  let (registry, workspace) = project_with(
    "mcp-reload-diff",
    json!({
        "alpha": { "command": "alpha" },
        "beta": { "command": "beta" },
        "gamma": { "command": "gamma", "enabled": false },
    }),
  );

  harness
    .runtime
    .start(&workspace, &selected(&workspace))
    .await
    .expect("start the enabled servers");
  assert_eq!(alpha.initializes(), 1);
  assert_eq!(beta.initializes(), 1);

  configure(
    &workspace.root,
    json!({
        "alpha": { "command": "alpha" },
        "beta": { "command": "beta2" },
        "delta": { "command": "delta" },
    }),
  );
  let (current, states) = reconciled(&harness, &registry, &workspace, None).await;

  // Order is the new configuration's order, then the names it removed.
  let names: Vec<&str> = states.iter().map(|state| state.server.as_str()).collect();
  assert_eq!(names, ["alpha", "beta", "delta", "gamma"]);

  assert_eq!(states[0].status, WorkspaceStatus::Running);
  assert_eq!(
    alpha.initializes(),
    2,
    "an unchanged server also receives a fresh connection"
  );
  assert_eq!(alpha.open(), 1);
  assert_eq!(states[1].status, WorkspaceStatus::Running);
  eventually("the changed server's old process ends", || beta.open() == 0).await;
  assert_eq!(beta2.initializes(), 1, "the changed entry started once");
  assert_eq!(states[2].status, WorkspaceStatus::Running);
  assert_eq!(delta.initializes(), 1, "the added entry started once");
  assert_eq!(states[3].status, WorkspaceStatus::Stopped);
  assert!(states[3].error.is_none());
  assert_eq!(
    current
      .servers
      .iter()
      .map(|server| server.name.as_str())
      .collect::<Vec<_>>(),
    ["alpha", "beta", "delta"],
    "the registry now holds the re-read configuration"
  );
  assert_eq!(current.servers[1].command, "beta2");

  // A name neither configuration declares is a broken request that names the
  // selection it could have made, removals included.
  let unknown = vec!["nope".to_string()];
  let error =
    match harness
      .runtime
      .accept_reload(Arc::clone(&registry), &workspace, &current, Some(&unknown))
    {
      Ok(_) => panic!("an unknown name is refused before any process is touched"),
      Err(error) => error,
    };
  assert_eq!(error.code.as_str(), "bad_frame");
  let data = error.data.expect("structured data");
  assert_eq!(data["unknown"], json!(["nope"]));
  assert_eq!(data["known"], json!(["alpha", "beta", "delta", "gamma"]));
}

#[tokio::test]
async fn disabling_and_reenabling_one_entry_closes_and_starts_it() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let (registry, workspace) = project("mcp-reload-enable", &["alpha"]);
  harness
    .runtime
    .start(&workspace, &selected(&workspace))
    .await
    .expect("start");
  assert_eq!(alpha.initializes(), 1);

  configure(
    &workspace.root,
    json!({ "alpha": { "command": "alpha", "enabled": false } }),
  );
  let (disabled, states) = reconciled(&harness, &registry, &workspace, None).await;
  assert_eq!(states[0].status, WorkspaceStatus::Stopped);
  eventually("the disabled server's process ends", || alpha.open() == 0).await;
  assert_eq!(
    harness
      .runtime
      .status(&disabled.name, disabled.registration, "alpha"),
    WorkspaceStatus::Stopped
  );

  configure(
    &workspace.root,
    json!({ "alpha": { "command": "alpha", "enabled": true } }),
  );
  let (_enabled, states) = reconciled(&harness, &registry, &disabled, None).await;
  assert_eq!(states[0].status, WorkspaceStatus::Running);
  assert_eq!(alpha.initializes(), 2, "the re-enabled entry started again");
}

#[tokio::test]
async fn concurrent_callers_share_one_reload_and_a_short_caller_only_stops_waiting() {
  let harness = Harness::new();
  let slow = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_millis(250)),
  );
  let (registry, previous) = project("mcp-reload-single-flight", &[]);

  configure(&previous.root, json!({ "slow": { "command": "slow" } }));
  let current = reload_all(&registry, "proj");

  let first = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &current, None)
    .expect("the first caller accepts");
  // The next caller already sees the committed file. Added and unchanged
  // snapshots targeting the same definition still share one handshake.
  let second = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &current, &current, None)
    .expect("the second caller joins");
  assert!(
    Arc::ptr_eq(&first[0], &second[0]),
    "two callers of the same workspace and server wait on the same operation"
  );

  assert!(
    first[0].wait(Duration::from_millis(20)).await.is_none(),
    "a caller's budget expires while the accepted reload is still running"
  );
  let settled = first[0]
    .wait(Duration::from_secs(5))
    .await
    .expect("the accepted reload finished after its caller gave up");
  assert_eq!(settled.status, WorkspaceStatus::Running);
  assert_eq!(
    slow.initializes(),
    1,
    "the joined callers started the server once, not twice"
  );
  assert!(second[0].wait(Duration::from_secs(5)).await.is_some());
}

#[tokio::test]
async fn a_newer_configuration_is_reconciled_after_the_reload_it_superseded() {
  let harness = Harness::new();
  let slow = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_secs(1)),
  );
  let slow2 = harness.server("slow2", Fixture::default());
  let (registry, previous) = project("mcp-reload-chain", &[]);

  // The first configuration's start is gated by its own handshake, so it is
  // still in flight when the file moves on.
  configure(&previous.root, json!({ "slow": { "command": "slow" } }));
  let v2 = reload_all(&registry, "proj");
  let first = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &v2, None)
    .expect("the first configuration is accepted");
  eventually("the first configuration's handshake starts", || {
    slow.initializes() == 1
  })
  .await;

  // The same server now names another command. The reload commits it and must
  // reconcile it after the start it superseded, not join that start and report
  // its state as if the newer configuration had applied.
  configure(&previous.root, json!({ "slow": { "command": "slow2" } }));
  let states = terminal_states(rpc(&harness, &registry, json!({ "workspace": "proj" })).await);
  assert_eq!(states.len(), 1);
  assert_eq!(states[0].server, "slow");
  assert_eq!(
    states[0].status,
    WorkspaceStatus::Running,
    "{:?}",
    states[0].error
  );
  assert_eq!(slow.initializes(), 1, "the superseded start ran once");
  assert_eq!(
    slow2.initializes(),
    1,
    "the newest configuration ran after it"
  );
  eventually("the superseded process ends", || slow.open() == 0).await;
  assert_eq!(slow2.open(), 1);
  assert_eq!(commands(&registry.mcp("proj").expect("mcp")), ["slow2"]);
  assert_eq!(
    first[0]
      .wait(Duration::from_secs(5))
      .await
      .expect("the superseded start still settles")
      .status,
    WorkspaceStatus::Running,
    "the job the newer configuration was chained behind still answers"
  );

  // A later explicit reload refreshes the newest definition, not its predecessor.
  let states = terminal_states(rpc(&harness, &registry, json!({ "workspace": "proj" })).await);
  assert_eq!(states.len(), 1);
  assert_eq!(states[0].status, WorkspaceStatus::Running);
  assert_eq!(
    slow2.initializes(),
    2,
    "a new reload restarts the newest process"
  );
  assert_eq!(slow2.open(), 1);
}

#[tokio::test]
async fn a_removal_superseded_by_a_re_added_entry_stops_the_old_process() {
  let harness = Harness::new();
  let slow = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_secs(1)),
  );
  let slow2 = harness.server("slow2", Fixture::default());
  let (registry, previous) = project("mcp-reload-readd", &[]);

  // The original start is gated so the removal and the re-add are both accepted
  // before it finishes; the queue therefore holds Close then Restart.
  configure(&previous.root, json!({ "slow": { "command": "slow" } }));
  let v2 = reload_all(&registry, "proj");
  let start = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &v2, None)
    .expect("the first configuration is accepted");
  eventually("the first configuration's handshake starts", || {
    slow.initializes() == 1
  })
  .await;

  configure(&previous.root, json!({}));
  let gone = reload_all(&registry, "proj");
  let close = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &v2, &gone, None)
    .expect("the removal is accepted behind the gated start");

  configure(&previous.root, json!({ "slow": { "command": "slow2" } }));
  let v3 = reload_all(&registry, "proj");
  let readd = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &gone, &v3, None)
    .expect("the re-added configuration is accepted behind the removal");

  assert_eq!(
    start[0]
      .wait(Duration::from_secs(5))
      .await
      .expect("the gated start settles")
      .status,
    WorkspaceStatus::Running
  );
  assert_eq!(
    close[0]
      .wait(Duration::from_secs(5))
      .await
      .expect("the superseded removal settles")
      .status,
    WorkspaceStatus::Running,
    "a superseded removal reports the existing state without closing the connection"
  );
  assert_eq!(
    readd[0]
      .wait(Duration::from_secs(5))
      .await
      .expect("the re-added configuration settles")
      .status,
    WorkspaceStatus::Running
  );

  assert_eq!(
    slow.initializes(),
    1,
    "the original configuration started once"
  );
  assert_eq!(
    slow2.initializes(),
    1,
    "the re-added configuration started once"
  );
  eventually("the superseded process ends", || slow.open() == 0).await;
  assert_eq!(slow2.open(), 1, "the re-added process is the one running");
  assert_eq!(commands(&registry.mcp("proj").expect("mcp")), ["slow2"]);
}

#[tokio::test]
async fn a_chain_of_newer_configurations_leaves_the_newest_one_running() {
  let harness = Harness::new();
  let slow = harness.server(
    "slow",
    Fixture::default().slow_initialize(Duration::from_millis(300)),
  );
  let slow2 = harness.server("slow2", Fixture::default());
  let slow3 = harness.server("slow3", Fixture::default());
  let (registry, previous) = project("mcp-reload-chain-many", &[]);

  // The gated start holds the chain open while two newer configurations arrive.
  configure(&previous.root, json!({ "slow": { "command": "slow" } }));
  let v2 = reload_all(&registry, "proj");
  let jobs2 = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &previous, &v2, None)
    .expect("the first configuration is accepted");
  eventually("the gated start begins", || slow.initializes() == 1).await;

  configure(&previous.root, json!({ "slow": { "command": "slow2" } }));
  let v3 = reload_all(&registry, "proj");
  let jobs3 = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &v2, &v3, None)
    .expect("the second configuration is accepted");
  configure(&previous.root, json!({ "slow": { "command": "slow3" } }));
  let v4 = reload_all(&registry, "proj");
  let jobs4 = harness
    .runtime
    .accept_reload(Arc::clone(&registry), &v3, &v4, None)
    .expect("the third configuration is accepted");
  assert!(
    !Arc::ptr_eq(&jobs2[0], &jobs3[0]) && !Arc::ptr_eq(&jobs3[0], &jobs4[0]),
    "a differing configuration gets its own accepted job"
  );

  let settled = jobs2[0]
    .wait(Duration::from_secs(5))
    .await
    .expect("the gated start settles");
  assert_eq!(settled.status, WorkspaceStatus::Running);
  assert!(
    jobs3[0].wait(Duration::from_secs(5)).await.is_some(),
    "the middle configuration still answers its caller"
  );
  let settled = jobs4[0]
    .wait(Duration::from_secs(5))
    .await
    .expect("the newest configuration settles");
  assert_eq!(
    settled.status,
    WorkspaceStatus::Running,
    "{:?}",
    settled.error
  );
  assert_eq!(slow.initializes(), 1, "the gated start ran once");
  assert_eq!(
    slow2.initializes(),
    0,
    "a configuration the last one superseded before it ran is coalesced into it"
  );
  assert_eq!(slow3.initializes(), 1, "the newest configuration ran last");
  eventually("the newest process is the one left open", || {
    slow3.open() == 1 && slow.open() == 0
  })
  .await;
  assert_eq!(commands(&registry.mcp("proj").expect("mcp")), ["slow3"]);
}
