use super::*;

#[test]
fn workspace_payloads_report_services_and_states() {
  assert_eq!(
    to_json(WorkspaceService {
      server: "rust-analyzer".to_string(),
      status: WorkspaceStatus::Running,
    }),
    json!({ "server": "rust-analyzer", "status": "running" })
  );
  assert_eq!(
    to_json(WorkspaceOpenParams {
      path: "/home/dev/proj".to_string(),
      name: None,
      direnv: None,
      timeout_ms: None,
    }),
    json!({ "path": "/home/dev/proj" })
  );
  assert_eq!(
    to_json(WorkspaceOpenParams {
      path: "/home/dev/proj".to_string(),
      name: Some("proj".to_string()),
      direnv: Some(false),
      timeout_ms: Some(5_000),
    }),
    json!({
        "path": "/home/dev/proj",
        "name": "proj",
        "direnv": false,
        "timeout_ms": 5000
    })
  );
  assert_eq!(
    to_json(WorkspaceNameParams {
      name: "proj".to_string(),
    }),
    json!({ "name": "proj" })
  );
  assert_eq!(
    to_json(WorkspaceCloseParams {
      name: "proj".to_string(),
      timeout_ms: 30_000,
    }),
    json!({ "name": "proj", "timeout_ms": 30000 })
  );
  assert_eq!(
    to_json(WorkspaceReleaseParams {
      agent: None,
      timeout_ms: 5_000,
    }),
    json!({ "timeout_ms": 5000 }),
    "an absent agent releases the calling agent"
  );
  assert_eq!(
    to_json(WorkspaceReleaseResult {
      agent: "agent-7f3".to_string(),
      workspaces: vec![WorkspaceReleaseItem {
        name: "proj".to_string(),
        outcome: WorkspaceReleaseOutcome::Released,
        holder_count: 2,
        registration: None,
        reason: None,
      }],
    }),
    json!({
        "agent": "agent-7f3",
        "workspaces": [{
            "name": "proj",
            "outcome": "released",
            "holder_count": 2,
        }],
    })
  );
  assert_eq!(
    to_json(WorkspaceReleaseItem {
      name: "proj".to_string(),
      outcome: WorkspaceReleaseOutcome::Closed,
      holder_count: 0,
      registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
      reason: None,
    }),
    json!({
        "name": "proj",
        "outcome": "closed",
        "registration": "6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1",
        "holder_count": 0,
    })
  );
  let info = WorkspaceInfo {
    name: "proj".to_string(),
    path: "/home/dev/proj".to_string(),
    status: WorkspaceStatus::Degraded,
    lifecycle: WorkspaceLifecycle::Closing,
    holder_count: 0,
    registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
    lsp: vec![WorkspaceService {
      server: "rust-analyzer".to_string(),
      status: WorkspaceStatus::Running,
    }],
    mcp: vec![WorkspaceService {
      server: "codegraph".to_string(),
      status: WorkspaceStatus::Stopped,
    }],
    environment: Some(WorkspaceEnvironment {
      source: crate::rpc::workspace::EnvironmentSource::Native,
      direnv: false,
      status: EnvironmentStatus::Skipped,
    }),
  };
  assert_eq!(
    to_json(info.clone()),
    json!({
        "name": "proj",
        "path": "/home/dev/proj",
        "status": "degraded",
        "lifecycle": "closing",
        "holder_count": 0,
        "registration": "6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1",
        "lsp": [{ "server": "rust-analyzer", "status": "running" }],
        "mcp": [{ "server": "codegraph", "status": "stopped" }],
        "environment": { "source": "native", "direnv": false, "status": "skipped" },
    })
  );
  assert_eq!(
    to_json(WorkspaceListResult {
      workspaces: vec![info],
      held: None,
    }),
    json!({
        "workspaces": [{
            "name": "proj",
            "path": "/home/dev/proj",
            "status": "degraded",
            "lifecycle": "closing",
            "holder_count": 0,
            "registration": "6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1",
            "lsp": [{ "server": "rust-analyzer", "status": "running" }],
            "mcp": [{ "server": "codegraph", "status": "stopped" }],
            "environment": { "source": "native", "direnv": false, "status": "skipped" },
        }],
    })
  );
}

#[test]
fn workspace_identity_result_reports_identity_and_omits_absent_remote_fields() {
  assert_eq!(
    to_json(WorkspaceIdentityResult {
      directory: "v1-2049-42".to_string(),
      remote: None,
      ambiguous: None,
    }),
    json!({ "directory": "v1-2049-42" })
  );
  assert_eq!(
    to_json(WorkspaceIdentityResult {
      directory: "v1-2049-42".to_string(),
      remote: Some("github.com/Acme/Grimoire".to_string()),
      ambiguous: None,
    }),
    json!({
        "directory": "v1-2049-42",
        "remote": "github.com/Acme/Grimoire",
    })
  );
  assert_eq!(
    to_json(WorkspaceIdentityResult {
      directory: "v1-2049-42".to_string(),
      remote: None,
      ambiguous: Some(true),
    }),
    json!({
        "directory": "v1-2049-42",
        "ambiguous": true,
    })
  );
  let parsed: WorkspaceIdentityResult =
    serde_json::from_str(r#"{"directory":"v1-2049-42"}"#).expect("parses");
  assert_eq!(parsed.directory, "v1-2049-42");
  assert_eq!(parsed.remote, None);
  assert_eq!(parsed.ambiguous, None);
}

#[test]
fn absent_workspace_keeps_the_m1_json_byte_for_byte() {
  assert_eq!(
    serde_json::to_string(&FsStatParams {
      path: "/home/dev/proj/src/a.ts".to_string(),
      workspace: None,
    })
    .expect("serialises"),
    r#"{"path":"/home/dev/proj/src/a.ts"}"#
  );
  assert_eq!(
    serde_json::to_string(&ShellRunParams {
      handoff: false,
      description: None,
      shell: Some(ShellKind::Bash),
      command: "ls".to_string(),
      workdir: Some("/w".to_string()),
      timeout_ms: 1,
      workspace: None,
      max_bytes: None,
      program_bytes: None,
      commands: None,
      fresh: false,
      session: None,
      result_submission: None,
    })
    .expect("serialises"),
    r#"{"shell":"bash","command":"ls","workdir":"/w","timeout_ms":1}"#
  );
  assert_eq!(
    serde_json::to_string(&FsEditParams {
      path: "a.ts".to_string(),
      old_string: "42".to_string(),
      new_string: "43".to_string(),
      replace_all: false,
      precondition: None,
      workspace: None,
      format: None,
    })
    .expect("serialises"),
    r#"{"path":"a.ts","old_string":"42","new_string":"43","replace_all":false}"#
  );
}

#[test]
fn a_named_workspace_makes_paths_and_workdir_relative() {
  assert_eq!(
    to_json(ShellRunParams {
      handoff: false,
      description: None,
      shell: Some(ShellKind::Bash),
      command: "pnpm build".to_string(),
      workdir: Some("src".to_string()),
      timeout_ms: 120_000,
      workspace: Some("proj".to_string()),
      max_bytes: Some(65_536),
      program_bytes: None,
      commands: None,
      fresh: false,
      session: None,
      result_submission: None,
    }),
    json!({
        "shell": "bash",
        "command": "pnpm build",
        "workdir": "src",
        "timeout_ms": 120_000,
        "workspace": "proj",
        "max_bytes": 65_536,
    })
  );
  assert_eq!(
    to_json(FsWriteParams {
      path: "src/a.ts".to_string(),
      content: "hello\n".to_string(),
      precondition: None,
      workspace: Some("proj".to_string()),
      format: None,
    }),
    json!({
        "path": "src/a.ts",
        "content": "hello\n",
        "workspace": "proj",
    })
  );
}

#[test]
fn results_report_the_workspace_the_node_resolved() {
  assert_eq!(
    to_json(FsStatResult {
      path: "src/a.ts".to_string(),
      kind: EntryKind::File,
      size: 42,
      version: "v1".to_string(),
      mtime_ms: None,
      workspace: Some("proj".to_string()),
    }),
    json!({
        "path": "src/a.ts",
        "kind": "file",
        "size": 42,
        "version": "v1",
        "workspace": "proj",
    })
  );
  assert_eq!(
    to_json(FsReadResult {
      path: "src/a.ts".to_string(),
      text: String::new(),
      first_line: 1,
      last_line: 0,
      total_lines: 0,
      next_selector: None,
      truncated: false,
      version: "v1".to_string(),
      resolved_as: ReadResolution::Literal,
      workspace: Some("proj".to_string()),
      program: None,
    }),
    json!({
        "path": "src/a.ts",
        "text": "",
        "first_line": 1,
        "last_line": 0,
        "total_lines": 0,
        "truncated": false,
        "version": "v1",
        "resolved_as": "literal",
        "workspace": "proj",
    })
  );
  assert_eq!(
    to_json(FsEditResult {
      path: "src/a.ts".to_string(),
      version: "v2".to_string(),
      replacements: 1,
      before: "42".to_string(),
      after: "43".to_string(),
      workspace: Some("proj".to_string()),
      lsp: Vec::new(),
      format: None,
    }),
    json!({
        "path": "src/a.ts",
        "version": "v2",
        "replacements": 1,
        "before": "42",
        "after": "43",
        "workspace": "proj",
    })
  );
  // No associated workspace means no `workspace` key at all.
  assert!(
    to_json(FsWriteResult {
      path: "/tmp/new.txt".to_string(),
      operation: WriteOperation::Created,
      version: "v1".to_string(),
      before: None,
      after: "hello\n".to_string(),
      project_version: None,
      workspace: None,
      lsp: Vec::new(),
      format: None,
    })
    .get("workspace")
    .is_none()
  );
}

#[test]
fn request_binding_carries_node_and_workspace_identity() {
  assert_eq!(
    to_json(RequestBinding {
      node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
      workspace: None,
      registration: None,
    }),
    json!({ "node_id": "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f" })
  );
  let bound = RequestBinding {
    node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
    workspace: Some("proj".to_string()),
    registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
  };
  assert_eq!(
    to_json(bound.clone()),
    json!({
        "node_id": "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f",
        "workspace": "proj",
        "registration": "6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1",
    })
  );
  let parsed: RequestBinding =
    serde_json::from_str(r#"{"node_id":"n","workspace":"proj"}"#).expect("parses");
  assert_eq!(parsed.node_id, "n");
  assert_eq!(parsed.workspace.as_deref(), Some("proj"));
  assert_eq!(parsed.registration, None);
}

#[test]
fn an_absent_registration_omits_the_field_on_legacy_payloads() {
  let info = WorkspaceInfo {
    name: "proj".to_string(),
    path: "/home/dev/proj".to_string(),
    status: WorkspaceStatus::Stopped,
    lifecycle: WorkspaceLifecycle::Open,
    holder_count: 0,
    registration: None,
    lsp: Vec::new(),
    mcp: Vec::new(),
    environment: None,
  };
  let value = to_json(info);
  assert!(value.get("registration").is_none());
  let parsed: WorkspaceInfo = serde_json::from_str(
    r#"{"name":"proj","path":"/home/dev/proj","status":"stopped","lsp":[],"mcp":[]}"#,
  )
  .expect("parses");
  assert_eq!(parsed.registration, None);
}

#[test]
fn workspace_is_optional_when_parsing() {
  let params: FsStatParams = serde_json::from_str(r#"{"path":"/tmp/a.txt"}"#).expect("parses");
  assert_eq!(params.workspace, None);
  let params: FsStatParams =
    serde_json::from_str(r#"{"path":"a.txt","workspace":"proj"}"#).expect("parses");
  assert_eq!(params.workspace.as_deref(), Some("proj"));
  let list: WorkspaceListResult = serde_json::from_str(r#"{"workspaces":[]}"#).expect("parses");
  assert!(list.workspaces.is_empty());
  // A workspace record written before the lease fields existed still parses:
  // both default to an open workspace with no holders.
  let info: WorkspaceInfo = serde_json::from_str(
    r#"{"name":"proj","path":"/home/dev/proj","status":"stopped","lsp":[],"mcp":[]}"#,
  )
  .expect("parses");
  assert_eq!(info.lifecycle, WorkspaceLifecycle::Open);
  assert_eq!(info.holder_count, 0);
}
