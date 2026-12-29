use serde::de::DeserializeOwned;
use sigil_protocol::rpc::methods::{METHOD_RELOAD_COMMIT, METHOD_RELOAD_PREVIEW};
use tokio::sync::mpsc;

use super::*;
use crate::exec::StopSignal;
use crate::workspace::mcp::test_server::{Fixture, Fixtures, project};

struct Harness {
  runtime: Runtime,
  link: LinkContext,
}

impl Harness {
  fn new(registry: Arc<Registry>, mcp: Arc<McpRuntime>) -> Self {
    Self {
      runtime: Runtime {
        registry,
        mcp,
        lsp: Arc::default(),
      },
      link: LinkContext::default(),
    }
  }

  async fn ask<T: DeserializeOwned>(
    &self,
    agent: &str,
    method: &str,
    params: Value,
  ) -> Result<T, ProtocolError> {
    let request = Request {
      id: "scoped-reload".into(),
      method: method.to_owned(),
      params,
      agent: Some(agent.to_owned()),
      session: None,
      deadline_ms: 5000,
      binding: None,
    };
    let task = StreamTask {
      request,
      out: mpsc::channel(1).0,
      stop: StopSignal::new(),
      watch: crate::observe::Watch::new(),
    };
    let link = LinkContext {
      users: Arc::clone(&self.link.users),
      #[cfg(any(target_os = "linux", windows))]
      sessions: Arc::clone(&self.link.sessions),
      ..LinkContext::default()
    };
    let value = super::request(
      task,
      link,
      self.runtime.clone(),
      method == METHOD_RELOAD_COMMIT,
    )
    .await?;
    Ok(serde_json::from_value(value).expect("typed reply"))
  }
}

#[tokio::test]
async fn named_service_reload_protects_only_live_users_of_that_instance() {
  let (registry, workspace) = project("reload-named-usage", &["first", "second"]);
  let fixtures = Arc::new(Fixtures::new());
  let first = fixtures.server("first", Fixture::default());
  let second = fixtures.server("second", Fixture::default());
  let h = Harness::new(Arc::clone(&registry), Arc::new(fixtures.runtime()));
  registry.lease("proj", "lease-only").unwrap();
  let mcp = &h.runtime.mcp;
  let selected: Vec<_> = workspace.servers.iter().collect();
  mcp.start(&workspace, &selected).await.unwrap();
  for (config, agent) in selected.into_iter().zip(["reader-first", "reader-second"]) {
    let call = usage::Call::new(
      Arc::clone(&registry),
      Some("proj"),
      Some(h.link.users.identify(Some(agent))),
    );
    call
      .run(mcp.call(&workspace, config, "echo", serde_json::Map::new()))
      .await
      .unwrap();
  }
  let params = json!({"workspace":"proj", "component":"mcp", "server":"first"});
  let old: ReloadPreviewResult = h
    .ask("author", METHOD_RELOAD_PREVIEW, params.clone())
    .await
    .unwrap();
  assert_eq!(
    old
      .affected
      .iter()
      .map(|row| row.agent.as_str())
      .collect::<Vec<_>>(),
    ["reader-first"]
  );
  assert!(old.notify_agents.is_empty());
  h.link.users.release("reader-first");
  let mut stale = params.clone();
  stale["revision"] = json!(old.revision);
  assert_eq!(
    h.ask::<ReloadCommitResult>("author", METHOD_RELOAD_COMMIT, stale)
      .await
      .unwrap_err()
      .reason(),
    Some(REASON_RELOAD_REVISION_CHANGED)
  );
  assert_eq!(first.initializes(), 1);
  let fresh: ReloadPreviewResult = h
    .ask("author", METHOD_RELOAD_PREVIEW, params.clone())
    .await
    .unwrap();
  assert!(fresh.affected.is_empty());
  assert_eq!(fresh.configuration, old.configuration);
  let mut commit = params;
  commit["revision"] = json!(fresh.revision);
  let answer: ReloadCommitResult = h
    .ask("author", METHOD_RELOAD_COMMIT, commit.clone())
    .await
    .unwrap();
  assert_eq!(answer.outcomes[0].status, ReloadStatus::Restarted);
  assert_eq!(answer.outcomes[0].server.as_deref(), Some("first"));
  assert_eq!(first.initializes(), 2);
  assert_eq!(second.initializes(), 1);
  assert_eq!(
    h.ask::<ReloadCommitResult>("author", METHOD_RELOAD_COMMIT, commit)
      .await
      .unwrap_err()
      .reason(),
    Some(REASON_RELOAD_REVISION_CHANGED)
  );
}

#[tokio::test]
async fn a_duplicate_healthy_start_does_not_stale_a_service_approval() {
  let (registry, workspace) = project("reload-duplicate-start", &["catalog"]);
  let fixtures = Arc::new(Fixtures::new());
  let handle = fixtures.server("catalog", Fixture::default());
  let h = Harness::new(Arc::clone(&registry), Arc::new(fixtures.runtime()));
  let service = &workspace.servers[0];
  h.runtime.mcp.start(&workspace, &[service]).await.unwrap();
  usage::Call::new(
    Arc::clone(&registry),
    Some("proj"),
    Some(h.link.users.identify(Some("beta"))),
  )
  .run(
    h.runtime
      .mcp
      .call(&workspace, service, "echo", serde_json::Map::new()),
  )
  .await
  .unwrap();
  let params = json!({"workspace":"proj", "component":"mcp", "server":"catalog"});
  let preview: ReloadPreviewResult = h
    .ask("alpha", METHOD_RELOAD_PREVIEW, params.clone())
    .await
    .unwrap();
  assert_eq!(preview.affected[0].agent, "beta");
  registry.lease("proj", "charlie").unwrap();
  usage::Call::new(
    Arc::clone(&registry),
    Some("proj"),
    Some(h.link.users.identify(Some("charlie"))),
  )
  .run(h.runtime.mcp.start(&workspace, &[service]))
  .await
  .unwrap();
  assert_eq!(handle.initializes(), 1);

  let mut commit = params;
  commit["revision"] = json!(preview.revision);
  let result: ReloadCommitResult = h.ask("alpha", METHOD_RELOAD_COMMIT, commit).await.unwrap();
  assert_eq!(result.affected, preview.affected);
  assert_eq!(result.outcomes[0].status, ReloadStatus::Restarted);
  assert_eq!(handle.initializes(), 2);
}

#[cfg(unix)]
#[test]
fn publishing_a_registration_detaches_old_lsp_status_before_shutdown() {
  let root = crate::test_support::temp_dir("reload-lsp-status");
  std::fs::write(
    root.join(".lsp.json"),
    r#"{"servers":{"rust":{"command":"sleep","args":["30"],"fileTypes":[".rs"]}}}"#,
  )
  .unwrap();
  let registry = Arc::new(Registry::new());
  let original = registry
    .open(&WorkspaceOpenParams {
      name: Some("proj".into()),
      path: path::display(&root),
      direnv: None,
      timeout_ms: None,
    })
    .unwrap();
  let h = Harness::new(Arc::clone(&registry), Arc::default());
  let ordered = crate::fs::mutate::exclusive();
  let document = registry.root("proj").unwrap().join("a.rs");
  let receipts = h.runtime.lsp.synced(
    "proj",
    document.parent().unwrap(),
    &registry.lsp_servers("proj").unwrap(),
    &Environment::skipped(),
    &document,
    "fn main() {}",
    &ordered,
  );
  drop(ordered);
  assert_eq!(receipts[0].server, "rust");
  let old_status = h.runtime.lsp.status_lookup("proj");
  assert_eq!(old_status("rust"), WorkspaceStatus::Running);

  let plan = Plan::read(
    &registry,
    &crate::test_support::request("switch", METHOD_RELOAD_COMMIT, json!({}), 5_000),
    ReloadPreviewParams {
      workspace: Some("proj".into()),
      component: None,
      server: None,
    },
    h.link.users.identify(Some("alpha")),
  )
  .unwrap();
  let (preview, _) = plan.inspect(&h.runtime, None).unwrap();
  let (_, fence) = plan
    .inspect(&h.runtime, Some(&preview.preview.revision))
    .unwrap();
  let mut applied = plan
    .install(
      &h.runtime,
      &fence.unwrap().switch,
      Some(Environment::skipped()),
    )
    .unwrap();
  assert_ne!(applied.registration, original.registration);
  assert_eq!(
    old_status("rust"),
    WorkspaceStatus::Running,
    "the old process has not been stopped yet"
  );
  assert_eq!(
    h.runtime.lsp.status_lookup("proj")("rust"),
    WorkspaceStatus::Stopped
  );
  applied.retired_lsp.take().unwrap().stop();
}

#[tokio::test]
async fn approved_configuration_change_is_refused_before_replacing_any_services() {
  let (registry, workspace) = project("reload-configuration-changed", &["catalog"]);
  let fixtures = Arc::new(Fixtures::new());
  let handle = fixtures.server("catalog", Fixture::default());
  std::fs::write(
    workspace.root.join(".lsp.json"),
    r#"{"servers":{"broken":{"fileTypes":[".rs"]}}}"#,
  )
  .unwrap();
  let h = Harness::new(Arc::clone(&registry), Arc::new(fixtures.runtime()));
  h.runtime
    .mcp
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .unwrap();
  let params = json!({"workspace":"proj"});
  let first: ReloadPreviewResult = h
    .ask("author", METHOD_RELOAD_PREVIEW, params.clone())
    .await
    .unwrap();
  let token = registry.registration_token("proj").unwrap();
  std::fs::write(
    workspace.root.join(".mcp.json"),
    r#"{"mcpServers":{"catalog":{"command":"catalog","args":["new"]}}}"#,
  )
  .unwrap();
  let mut commit = params.clone();
  commit["revision"] = json!(first.revision);
  assert_eq!(
    h.ask::<ReloadCommitResult>("author", METHOD_RELOAD_COMMIT, commit)
      .await
      .unwrap_err()
      .reason(),
    Some(REASON_RELOAD_REVISION_CHANGED)
  );
  assert_eq!(
    registry.registration_token("proj").as_deref(),
    Some(token.as_str())
  );
  assert_eq!(handle.initializes(), 1);

  let second: ReloadPreviewResult = h
    .ask("author", METHOD_RELOAD_PREVIEW, params.clone())
    .await
    .unwrap();
  assert_ne!(second.configuration, first.configuration);
  let mut commit = params;
  commit["revision"] = json!(second.revision);
  let answer: ReloadCommitResult = h.ask("author", METHOD_RELOAD_COMMIT, commit).await.unwrap();
  let after = answer.registration_id.as_deref().unwrap();
  assert_ne!(after, token);
  assert_eq!(registry.registration_token("proj").as_deref(), Some(after));
  assert_eq!(handle.initializes(), 2);
  assert!(answer.outcomes.iter().any(
    |row| row.component == ReloadOutcomeComponent::Mcp && row.status == ReloadStatus::Restarted
  ));
  let failure = answer
    .outcomes
    .iter()
    .find(|row| row.server.as_deref() == Some("broken"))
    .unwrap();
  assert_eq!(failure.status, ReloadStatus::Failed);
  assert_eq!(
    failure.error.as_ref().unwrap().code,
    ErrorCode::LspUnavailable
  );
}
