use std::collections::BTreeMap;

use super::*;
use crate::rpc::methods::METHOD_NODE_PING;

pub(super) fn samples() -> Vec<Sample> {
  let request = Request {
    id: REQUEST_ID.to_string(),
    method: METHOD_NODE_PING.to_string(),
    params: serde_json::json!({}),
    agent: None,
    session: None,
    deadline_ms: 5_000,
    binding: Some(RequestBinding {
      node_id: NODE_ID.to_string(),
      workspace: Some("proj".to_string()),
      registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
    }),
  };
  let heartbeat = Heartbeat {
    ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
    pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
  };
  let page = |text: &str| ReadPage {
    text: text.to_string(),
    first_line: 1,
    last_line: 1,
    total_lines: 2,
    truncated: true,
    next_selector: Some(vec!["2-2".to_string()]),
  };
  vec![
    sample(
      "ShellInfo",
      ShellInfo {
        available: true,
        path: Some("/bin/bash".to_string()),
      },
    ),
    sample(
      "ShellLimits",
      ShellLimits {
        node_scope_enabled: true,
        default_shell: ShellKind::Bash,
        max_output_bytes: 4095,
        output_ceiling_bytes: 8192,
      },
    ),
    sample(
      "ReloadPreviewParams",
      ReloadPreviewParams {
        workspace: Some("proj".to_string()),
        component: Some(ReloadComponent::Mcp),
        server: Some("catalog".to_string()),
      },
    ),
    sample(
      "ReloadCommitParams",
      ReloadCommitParams {
        workspace: Some("proj".to_string()),
        component: Some(ReloadComponent::Mcp),
        server: Some("catalog".to_string()),
        revision: "observed".to_string(),
        timeout_ms: Some(60_000),
      },
    ),
    sample(
      "ReloadImpact",
      ReloadImpact {
        component: ReloadImpactComponent::Mcp,
        server: Some("catalog".to_string()),
        generation: Some("opaque-instance".to_string()),
      },
    ),
    sample(
      "ReloadAffectedAgent",
      ReloadAffectedAgent {
        agent: "agent-2".to_string(),
        impacts: vec![ReloadImpact {
          component: ReloadImpactComponent::Shell,
          server: None,
          generation: None,
        }],
      },
    ),
    sample(
      "ReloadPreviewResult",
      ReloadPreviewResult {
        revision: "observed".to_string(),
        configuration: "configuration".to_string(),
        affected: Vec::new(),
        notify_agents: vec!["agent-3".to_string()],
      },
    ),
    sample(
      "ReloadOutcome",
      ReloadOutcome {
        component: ReloadOutcomeComponent::Lsp,
        server: Some("rust-analyzer".to_string()),
        status: ReloadStatus::Failed,
        error: Some(ProtocolError::new(
          ErrorCode::LspUnavailable,
          "server exited",
        )),
      },
    ),
    sample(
      "ReloadCommitResult",
      ReloadCommitResult {
        registration_id: Some("current".to_string()),
        affected: Vec::new(),
        notify_agents: Vec::new(),
        outcomes: vec![ReloadOutcome {
          component: ReloadOutcomeComponent::Shell,
          server: None,
          status: ReloadStatus::Reset,
          error: None,
        }],
      },
    ),
    sample("Heartbeat", heartbeat),
    sample(
      "ResultRetention",
      ResultRetention {
        store_id: Some("0123456789abcdef0123456789abcdef".into()),
        idle_ttl_ms: 3_600_000,
        max_lifetime_ms: 86_400_000,
      },
    ),
    sample("Hello", WeavedToSigil::Hello(hello())),
    sample(
      "Challenge",
      SigilToWeaved::Challenge(Challenge {
        nonce: Nonce::from_bytes([9u8; NONCE_BYTES]),
      }),
    ),
    sample(
      "Auth",
      WeavedToSigil::Auth(Auth {
        signature: AuthSignature::from_bytes([4u8; SIGNATURE_BYTES]),
      }),
    ),
    sample(
      "Welcome",
      SigilToWeaved::Welcome(Welcome {
        node_id: NODE_ID.to_string(),
        protocol_version: PROTOCOL_VERSION.to_string(),
        heartbeat,
      }),
    ),
    sample("Request", SigilToWeaved::Request(request)),
    sample(
      "RequestBinding",
      RequestBinding {
        node_id: NODE_ID.to_string(),
        workspace: Some("proj".to_string()),
        registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
      },
    ),
    sample(
      "ProgramData",
      ProgramData::partial(serde_json::json!({ "stdout": "done\n" }), "server_error"),
    ),
    sample(
      "Event",
      WeavedToSigil::Event(Event {
        id: REQUEST_ID.to_string(),
        stream: "stdout".to_string(),
        seq: 12,
        data: "pnpm build\n".to_string(),
        lost: None,
      }),
    ),
    sample(
      "Notify",
      WeavedToSigil::Notify(Notify {
        kind: NOTIFY_MCP_IDLE_STOPPED.to_string(),
        data: serde_json::json!({
            "workspace": "proj",
            "server": "docs",
            "idle_ms": 900_000,
        }),
      }),
    ),
    sample(
      "Cancel",
      SigilToWeaved::Cancel(Cancel {
        id: REQUEST_ID.to_string(),
        reason: "timeout".to_string(),
      }),
    ),
    sample(
      "ResponseOk",
      WeavedToSigil::Response(Response::ok(REQUEST_ID, serde_json::json!({}))),
    ),
    sample(
      "ResponseErr",
      WeavedToSigil::Response(Response::err(
        REQUEST_ID,
        ProtocolError::upstream(REASON_METHOD_UNKNOWN, "unknown method"),
      )),
    ),
    sample(
      "ProtocolError",
      ProtocolError::new(ErrorCode::Timeout, "deadline exceeded"),
    ),
    sample(
      "NodeMeta",
      NodeMeta {
        node_id: NODE_ID.to_string(),
        name: "win-box".to_string(),
        os: "windows".to_string(),
        arch: "x86_64".to_string(),
        status: NodeStatus::Online,
        capabilities: Vec::new(),
        shells: BTreeMap::new(),
        last_seen: "2026-10-28T09:15:00Z".to_string(),
        description_summary: "Windows build box for the dsh link".to_string(),
        machine: "desk-1".to_string(),
      },
    ),
    sample(
      "FsStatParams",
      FsStatParams {
        path: "/home/dev/proj/src/a.ts".to_string(),
        workspace: Some("proj".to_string()),
      },
    ),
    sample(
      "FsListParams",
      FsListParams {
        path: "src".to_string(),
        workspace: Some("proj".to_string()),
        selector: Some(vec!["1-32".to_string()]),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "FsListEntry",
      FsListEntry {
        name: "a.ts".to_string(),
        kind: ListEntryKind::File,
        size: Some(42),
      },
    ),
    sample(
      "FsListResult",
      FsListResult {
        path: "/home/dev/proj/src".to_string(),
        entries: vec![
          FsListEntry {
            name: "a.ts".to_string(),
            kind: ListEntryKind::File,
            size: Some(42),
          },
          FsListEntry {
            name: "link".to_string(),
            kind: ListEntryKind::Link,
            size: None,
          },
          FsListEntry {
            name: "src".to_string(),
            kind: ListEntryKind::Dir,
            size: None,
          },
        ],
        total: 3,
        page: page("1:| Name | Kind | Size |"),
        program: Some(ProgramData::complete(serde_json::json!({
          "path": "/home/dev/proj/src",
          "entries": [],
          "total": 0,
        }))),
      },
    ),
    sample(
      "FsStatResult",
      FsStatResult {
        path: "/home/dev/proj/src/a.ts".to_string(),
        kind: EntryKind::File,
        size: 42,
        version: "v1".to_string(),
        mtime_ms: Some(1_761_800_000_000),
        workspace: None,
      },
    ),
    sample(
      "FsReadParams",
      FsReadParams {
        path: "/home/dev/proj/src/a.ts".to_string(),
        selector_fallback: Some(":10-20".to_string()),
        selector: Some(vec!["10-20".to_string()]),
        workspace: None,
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "FsReadResult",
      FsReadResult {
        path: "/home/dev/proj/src/a.ts".to_string(),
        text: "10:const answer = 42".to_string(),
        first_line: 1,
        last_line: 10,
        total_lines: 120,
        next_selector: Some(vec!["11-300".to_string()]),
        truncated: true,
        version: "v1".to_string(),
        resolved_as: ReadResolution::Lines,
        workspace: None,
        program: Some(ProgramData::complete(serde_json::json!({
          "path": "/home/dev/proj/src/a.ts",
          "text": "10:const answer = 42",
          "version": "v1",
        }))),
      },
    ),
    sample(
      "FsResourceProject",
      FsResourceProject {
        path: "/home/dev/proj".to_string(),
        version: "v1".to_string(),
      },
    ),
    sample(
      "FsWriteParams",
      FsWriteParams {
        path: "/home/dev/proj/src/a.ts".to_string(),
        content: "hello\n".to_string(),
        precondition: Some(Precondition::Version {
          version: "v1".to_string(),
        }),
        workspace: None,
        format: Some(true),
      },
    ),
    sample(
      "LspSync",
      LspSync {
        server: "rust-analyzer".to_string(),
        version: 2,
      },
    ),
    sample(
      "LspFormat",
      LspFormat {
        server: "rust-analyzer".to_string(),
        status: FormatStatus::Unchanged,
        error: None,
      },
    ),
    sample(
      "FsWriteResult",
      FsWriteResult {
        path: "/home/dev/proj/src/a.ts".to_string(),
        operation: WriteOperation::Updated,
        version: "v2".to_string(),
        before: Some("hi\n".to_string()),
        after: "hello\n".to_string(),
        project_version: None,
        workspace: None,
        lsp: vec![LspSync {
          server: "rust-analyzer".to_string(),
          version: 2,
        }],
        format: Some(LspFormat {
          server: "rust-analyzer".to_string(),
          status: FormatStatus::Formatted,
          error: None,
        }),
      },
    ),
    sample(
      "FsEditParams",
      FsEditParams {
        path: "/home/dev/proj/src/a.ts".to_string(),
        old_string: "42".to_string(),
        new_string: "43".to_string(),
        replace_all: false,
        precondition: None,
        workspace: None,
        format: Some(true),
      },
    ),
    sample(
      "FsEditResult",
      FsEditResult {
        path: "/home/dev/proj/src/a.ts".to_string(),
        version: "v2".to_string(),
        replacements: 1,
        before: "42".to_string(),
        after: "43".to_string(),
        workspace: None,
        lsp: Vec::new(),
        format: Some(LspFormat {
          server: "rust-analyzer".to_string(),
          status: FormatStatus::Failed,
          error: Some(ProtocolError::upstream(
            "lsp_format_failed",
            "formatter exited",
          )),
        }),
      },
    ),
    sample(
      "DeleteGuard",
      DeleteGuard {
        version: None,
        descendants: Some([("tmp/child.txt".into(), "v42".into())].into()),
      },
    ),
    sample(
      "FsDeleteParams",
      FsDeleteParams {
        path: "tmp".to_string(),
        recursive: Some(true),
        workspace: Some("proj".to_string()),
        guard: Some(DeleteGuard {
          version: None,
          descendants: None,
        }),
      },
    ),
    sample(
      "DeletedEntry",
      DeletedEntry {
        path: "/home/dev/proj/tmp/a.txt".to_string(),
        kind: DeletedKind::File,
        bytes: Some(12),
      },
    ),
    sample(
      "DeleteFailure",
      DeleteFailure {
        path: "/home/dev/proj/tmp/locked".to_string(),
        reason: "permission denied".to_string(),
      },
    ),
    sample(
      "FsDeleteResult",
      FsDeleteResult {
        path: "/home/dev/proj/tmp".to_string(),
        deleted: vec![
          DeletedEntry {
            path: "/home/dev/proj/tmp/a.txt".to_string(),
            kind: DeletedKind::File,
            bytes: Some(12),
          },
          DeletedEntry {
            path: "/home/dev/proj/tmp".to_string(),
            kind: DeletedKind::Dir,
            bytes: None,
          },
        ],
        count: 2,
        failed: Vec::new(),
        workspace: Some("proj".to_string()),
      },
    ),
    sample(
      "ShellCommands",
      ShellCommands {
        channel: "channel-1".to_string(),
        names: vec!["lookup".to_string()],
      },
    ),
    sample(
      "CommandRequest",
      CommandRequest {
        channel: "channel-1".to_string(),
        id: "1".to_string(),
        command: "targetcall".to_string(),
        args: vec!["ls".to_string()],
        stdin: Some("{}".to_string()),
      },
    ),
    sample(
      "CommandChannelClosed",
      CommandChannelClosed {
        channel: "channel-1".to_string(),
      },
    ),
    sample(
      "CommandCancelled",
      CommandCancelled {
        channel: "channel-1".to_string(),
        id: "1".to_string(),
      },
    ),
    sample(
      "CommandRevokeParams",
      CommandRevokeParams {
        channel: "channel-1".to_string(),
      },
    ),
    sample(
      "CommandReplyParams",
      CommandReplyParams {
        channel: "channel-1".to_string(),
        id: "1".to_string(),
        stdout: "files\n".to_string(),
        stderr: String::new(),
        exit_code: 0,
      },
    ),
    sample(
      "ShellRunParams",
      ShellRunParams {
        handoff: false,
        description: None,
        // Omitted: the node picks the default for its own OS.
        shell: None,
        command: "pnpm build".to_string(),
        workdir: Some("/home/dev/proj".to_string()),
        timeout_ms: 120_000,
        workspace: None,
        max_bytes: Some(DEFAULT_RESULT_BYTES),
        program_bytes: Some(65_536),
        commands: Some(ShellCommands {
          channel: "channel-1".to_string(),
          names: vec!["lookup".to_string()],
        }),
        fresh: true,
        session: Some("agent-incarnation".to_string()),
        result_submission: Some("0123456789abcdef0123456789abcdef".to_string()),
      },
    ),
    sample(
      "Facts",
      Facts {
        bytes_seen: 70_000_000,
        bytes_kept: 16_777_216,
        total_lines: 24_188,
        head_dropped: true,
        partial_first_line: false,
        source_complete: false,
        incomplete_reason: Some(IncompleteReason::Ceiling),
        exit_code: None,
        signal: Some("SIGTERM".to_string()),
        duration_ms: Some(900),
        created_s: Some(1_762_761_600),
        parts: Vec::new(),
      },
    ),
    sample(
      "FactPart",
      FactPart {
        index: 0,
        kind: FactPartKind::Image,
        mime: Some("image/png".to_string()),
        bytes: 4096,
        stored: false,
      },
    ),
    sample(
      "ShellTail",
      ShellTail {
        stdout: "done\n".to_string(),
        stderr: "warn: deprecated flag\n".to_string(),
      },
    ),
    sample(
      "ShellState",
      ShellState {
        workdir: "/home/dev/proj".to_string(),
        reset: Some("workspace environment changed".to_string()),
      },
    ),
    sample(
      "ShellHandoffParams",
      ShellHandoffParams {
        request: REQUEST_ID.to_owned(),
      },
    ),
    sample(
      "FsPatchParams",
      FsPatchParams {
        input: "*** Begin Patch\n*** Add File: a\n+one\n*** End Patch".into(),
        workspace: Some("ws".into()),
      },
    ),
    sample(
      "PatchTarget",
      PatchTarget {
        operation: PatchOperation::Add,
        path: "a".into(),
        from: None,
      },
    ),
    sample(
      "PatchApplied",
      PatchApplied {
        operation: PatchOperation::Move,
        path: "b".into(),
        from: Some("a".into()),
        version: Some("v".into()),
      },
    ),
    sample(
      "PatchFailure",
      PatchFailure {
        operation: PatchOperation::Delete,
        path: "a".into(),
        from: None,
        error: crate::error::ProtocolError::new(
          crate::error::ErrorCode::PreconditionFailed,
          "changed",
        ),
      },
    ),
    sample(
      "PatchReport",
      PatchReport {
        applied: Vec::new(),
        failed: None,
        unattempted: Vec::new(),
      },
    ),
    sample(
      "TransferChunk",
      TransferChunk {
        offset: 65536,
        base64: "AAH/".to_owned(),
      },
    ),
    sample(
      "TransferSourceParams",
      TransferSourceParams {
        transfer_id: REQUEST_ID.to_owned(),
        action: TransferSourceAction::Next,
      },
    ),
    sample(
      "TransferDestinationParams",
      TransferDestinationParams {
        transfer_id: REQUEST_ID.to_owned(),
        action: TransferDestinationAction::Publish,
      },
    ),
    sample(
      "TransferAbortParams",
      TransferAbortParams {
        transfer_id: REQUEST_ID.to_owned(),
        side: TransferSide::Destination,
      },
    ),
    sample(
      "ShellReleaseParams",
      ShellReleaseParams {
        session: "agent-incarnation".to_string(),
      },
    ),
    sample(
      "ShellRunResult",
      ShellRunResult {
        resolved_as: ShellKind::Bash,
        tail: ShellTail {
          stdout: "done\n".to_string(),
          stderr: String::new(),
        },
        id: None,
        facts: Facts {
          bytes_seen: 5,
          bytes_kept: 5,
          total_lines: 1,
          source_complete: true,
          exit_code: Some(0),
          ..Facts::default()
        },
        program: Some(ProgramData::complete(serde_json::json!({
          "resolved_as": "bash",
          "stdout": "done\n",
          "stderr": "",
        }))),
        session: Some(ShellState {
          workdir: "/home/dev/proj".to_string(),
          reset: None,
        }),
      },
    ),
    sample(
      "ShellStartParams",
      ShellStartParams {
        shell: Some(ShellKind::Bash),
        command: "pnpm dev".to_string(),
        workdir: Some("/home/dev/proj".to_string()),
        workspace: Some("proj".to_string()),
        description: Some("dev server".to_string()),
        max_bytes: None,
        commands: Some(ShellCommands {
          channel: "background".to_string(),
          names: vec!["mcp__account_lookup".to_string()],
        }),
      },
    ),
    sample(
      "ShellStartResult",
      ShellStartResult {
        resolved_as: ShellKind::Bash,
        id: "3-1k".to_string(),
        workdir: "/home/dev/proj".to_string(),
      },
    ),
    sample("JobInfo", job(JobStatus::Failed)),
    sample(
      "JobListParams",
      JobListParams {
        view: Some(JobListView {
          target: "node:dev".to_string(),
          selector: vec!["1".to_string()],
        }),
      },
    ),
    sample(
      "JobListView",
      JobListView {
        target: "node:dev".to_string(),
        selector: vec!["1".to_string()],
      },
    ),
    sample(
      "JobListResult",
      JobListResult {
        jobs: vec![job(JobStatus::Running)],
        total: 1,
        page: Some(page("1:| Target | Job | Status |")),
      },
    ),
    sample(
      "JobGetParams",
      JobGetParams {
        id: "3-1k".to_string(),
      },
    ),
    sample(
      "JobKillParams",
      JobKillParams {
        id: "3-1k".to_string(),
        reason: Some("user asked".to_string()),
      },
    ),
    sample(
      "JobWaitParams",
      JobWaitParams {
        ids: vec!["3-1k".to_string(), "3-2m".to_string()],
        mode: JobWaitMode::Any,
        timeout_ms: 30_000,
      },
    ),
    sample(
      "JobWaitResult",
      JobWaitResult {
        jobs: vec![job(JobStatus::Completed), job(JobStatus::Running)],
        pending: vec!["3-2m".to_string()],
        timed_out: true,
      },
    ),
    sample(
      "ResultReadParams",
      ResultReadParams {
        workspace: Some("proj".into()),
        id: "3-1k".to_string(),
        selector: Some(vec!["100-200".to_string(), "raw".to_string()]),
      },
    ),
    sample(
      "ResultReadResult",
      ResultReadResult {
        text: "12:ready\n".to_string(),
        first_line: 1,
        last_line: 12,
        total_lines: 24_188,
        next_selector: Some(vec!["13-300".to_string()]),
        truncated: true,
        closed: true,
        facts: Facts::default(),
      },
    ),
    sample(
      "ResultInfo",
      ResultInfo {
        id: "3-1k".to_string(),
        bytes: 4096,
        lines: 42,
        created_s: 1_762_761_600,
        last_read_s: 1_762_761_660,
        closed: true,
      },
    ),
    sample(
      "ResultListParams",
      ResultListParams {
        workspace: Some("proj".into()),
        selector: Some(vec!["1-10".into()]),
        submissions: Some(vec!["0123456789abcdef0123456789abcdef".into()]),
      },
    ),
    sample(
      "ResultListResult",
      ResultListResult {
        results: vec![ResultInfo {
          id: "3-1k".to_string(),
          bytes: 4096,
          lines: 42,
          created_s: 1_762_761_600,
          last_read_s: 1_762_761_660,
          closed: true,
        }],
        total: 1,
        page: page("1:| Result | Status | Lines | Bytes |"),
        submissions: Some(BTreeMap::from([(
          "0123456789abcdef0123456789abcdef".into(),
          ResultInfo {
            id: "3-1k".into(),
            bytes: 4096,
            lines: 42,
            created_s: 1_762_761_600,
            last_read_s: 1_762_761_660,
            closed: true,
          },
        )])),
      },
    ),
    sample(
      "ResultReleaseParams",
      ResultReleaseParams {
        workspace: Some("proj".into()),
        id: "3-1k".to_string(),
      },
    ),
    sample(
      "ResultReleaseResult",
      ResultReleaseResult { released: true },
    ),
    sample(
      "JobKillResult",
      JobKillResult {
        outcome: JobKillOutcome::CancellationRequested,
        job: job(JobStatus::Stopping),
      },
    ),
    sample(
      "FsImageParams",
      FsImageParams {
        path: "/home/dev/proj/logo.png".to_string(),
        transform: Some(FsImageTransform::Scale { scale: 0.5 }),
        workspace: Some("proj".to_string()),
      },
    ),
    sample(
      "FsImageResult",
      FsImageResult {
        path: "/home/dev/proj/logo.png".to_string(),
        media_type: ImageMediaType::Png,
        bytes: 5_242_880,
        chunks: 20,
        width: Some(1024),
        height: Some(512),
        version: "v1".to_string(),
        workspace: None,
      },
    ),
    sample(
      "WorkspaceService",
      WorkspaceService {
        server: "rust-analyzer".to_string(),
        status: WorkspaceStatus::Running,
      },
    ),
    sample(
      "WorkspaceEnvironment",
      WorkspaceEnvironment {
        source: crate::rpc::workspace::EnvironmentSource::Direnv,
        direnv: true,
        status: EnvironmentStatus::Resolved,
      },
    ),
    sample("WorkspaceInfo", workspace_info()),
    sample(
      "WorkspaceOpenParams",
      WorkspaceOpenParams {
        path: "/home/dev/proj".to_string(),
        name: Some("proj".to_string()),
        direnv: Some(true),
        timeout_ms: Some(30_000),
      },
    ),
    sample(
      "WorkspaceNameParams",
      WorkspaceNameParams {
        name: "proj".to_string(),
      },
    ),
    sample(
      "WorkspaceIdentityResult",
      WorkspaceIdentityResult {
        directory: "v1-2049-42".to_string(),
        remote: Some("github.com/Acme/Grimoire".to_string()),
        ambiguous: Some(true),
      },
    ),
    sample(
      "WorkspaceStatusParams",
      WorkspaceStatusParams {
        name: "proj".to_string(),
        selector: Some(vec!["1".to_string()]),
        view: Some(WorkspaceStatusView::Lsp),
      },
    ),
    sample(
      "ConfigChange",
      ConfigChange {
        family: ConfigChangeFamily::Mcp,
        kind: ConfigChangeKind::Added,
        server: Some("docs".to_string()),
      },
    ),
    sample(
      "WorkspaceStatusResult",
      WorkspaceStatusResult {
        pending_config: Some(vec![ConfigChange {
          family: ConfigChangeFamily::Lsp,
          kind: ConfigChangeKind::Invalid,
          server: None,
        }]),
        info: workspace_info(),
        page: Some(page("1:| Workspace | Root | Status |")),
      },
    ),
    sample(
      "WorkspaceCloseParams",
      WorkspaceCloseParams {
        name: "proj".to_string(),
        timeout_ms: 30_000,
      },
    ),
    sample(
      "WorkspaceReleaseParams",
      WorkspaceReleaseParams {
        agent: Some("agent-7f3".to_string()),
        timeout_ms: 30_000,
      },
    ),
    sample(
      "WorkspaceReleaseItem",
      WorkspaceReleaseItem {
        name: "proj".to_string(),
        outcome: WorkspaceReleaseOutcome::Closed,
        holder_count: 0,
        registration: Some("6d2c9f7a-0e91-4f77-9a54-6b6f3d3a2c11:1".to_string()),
        reason: None,
      },
    ),
    sample(
      "WorkspaceReleaseResult",
      WorkspaceReleaseResult {
        agent: "agent-7f3".to_string(),
        workspaces: vec![WorkspaceReleaseItem {
          name: "proj".to_string(),
          outcome: WorkspaceReleaseOutcome::Released,
          holder_count: 1,
          registration: None,
          reason: None,
        }],
      },
    ),
    sample(
      "WorkspaceListResult",
      WorkspaceListResult {
        workspaces: vec![workspace_info()],
        held: Some(vec!["proj".to_string()]),
      },
    ),
    sample(
      "SearchGlobParams",
      SearchGlobParams {
        path: Some("/home/dev/proj".to_string()),
        pattern: "src/**/*.ts".to_string(),
        workspace: Some("proj".to_string()),
        max_results: Some(200),
        selector: Some(vec!["1-50".to_string()]),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "SearchPathMatch",
      SearchPathMatch {
        path: "/home/dev/proj/src/a.ts".to_string(),
        kind: EntryKind::File,
      },
    ),
    sample(
      "SearchGlobResult",
      SearchGlobResult {
        path: "/home/dev/proj".to_string(),
        matches: vec![SearchPathMatch {
          path: "/home/dev/proj/src/a.ts".to_string(),
          kind: EntryKind::File,
        }],
        total: 1,
        page: page("1:| Path | Kind |"),
        workspace: Some("proj".to_string()),
        program: Some(ProgramData::complete(serde_json::json!({
          "path": "/home/dev/proj",
          "matches": [{ "path": "/home/dev/proj/src/a.ts", "kind": "file" }],
          "total": 1,
        }))),
      },
    ),
    sample(
      "SearchGrepParams",
      SearchGrepParams {
        path: Some("src".to_string()),
        pattern: "TODO|FIXME".to_string(),
        include: Some("*.[ch]".to_string()),
        workspace: Some("proj".to_string()),
        mode: Some(GrepMode::Count),
        ignore_case: Some(true),
        selector: Some(vec!["1-10".to_string()]),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "SearchLineMatch",
      SearchLineMatch {
        path: "/home/dev/proj/src/a.ts".to_string(),
        line: 7,
        text: "// TODO: drop this".to_string(),
      },
    ),
    sample(
      "SearchFileCount",
      SearchFileCount {
        path: "src/a.ts".to_string(),
        count: 2300,
      },
    ),
    sample(
      "SearchGrepResult",
      SearchGrepResult {
        path: "/home/dev/proj".to_string(),
        rows: SearchGrepRows::Content {
          matches: vec![SearchLineMatch {
            path: "/home/dev/proj/src/a.ts".to_string(),
            line: 7,
            text: "// TODO: drop this".to_string(),
          }],
        },
        total: 1,
        page: page("1:| Path | Line | Match |"),
        workspace: None,
        program: Some(ProgramData::complete(serde_json::json!({
          "path": "/home/dev/proj",
          "rows": { "mode": "content", "matches": [] },
          "total": 1,
        }))),
      },
    ),
    sample(
      "LspDiagnosticsParams",
      LspDiagnosticsParams {
        path: "src/a.rs".to_string(),
        workspace: Some("proj".to_string()),
        server: Some("rust-analyzer".to_string()),
        version: Some(2),
        wait_ms: Some(2_000),
        selector: Some(vec!["1-10".to_string()]),
        facts: Some(true),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "LspDiagnosticFacts",
      LspDiagnosticFacts {
        server: "rust-analyzer".to_string(),
        diagnostics: vec![serde_json::json!({"message": "mismatched types"})],
        error: None,
      },
    ),
    sample(
      "LspDiagnosticsResult",
      LspDiagnosticsResult {
        workspace: "proj".to_string(),
        path: "/home/dev/proj/src/a.rs".to_string(),
        version: 2,
        page: page("1:| rust-analyzer | error | mismatched types |"),
        servers: Some(vec![LspDiagnosticFacts {
          server: "rust-analyzer".to_string(),
          diagnostics: vec![serde_json::json!({"message": "mismatched types"})],
          error: None,
        }]),
        program: Some(ProgramData::complete(serde_json::json!({
          "servers": [{ "server": "rust-analyzer", "diagnostics": [] }],
        }))),
      },
    ),
    sample(
      "McpServersParams",
      McpServersParams {
        workspace: Some("proj".to_string()),
        servers: Some(vec!["git".to_string()]),
      },
    ),
    sample(
      "McpServerState",
      McpServerState {
        server: "codegraph".to_string(),
        status: WorkspaceStatus::Degraded,
        error: Some(ProtocolError::new(
          ErrorCode::UpstreamError,
          "initialize timed out",
        )),
      },
    ),
    sample(
      "McpLifecycleResult",
      McpLifecycleResult {
        workspace: Some("proj".to_string()),
        servers: vec![McpServerState {
          server: "git".to_string(),
          status: WorkspaceStatus::Running,
          error: None,
        }],
      },
    ),
    sample(
      "McpListParams",
      McpListParams {
        workspace: Some("proj".to_string()),
        servers: Some(vec!["git".to_string()]),
        selector: Some(vec!["1-32".to_string()]),
      },
    ),
    sample(
      "McpReloadParams",
      McpReloadParams {
        workspace: Some("proj".to_string()),
        servers: Some(vec!["git".to_string()]),
        timeout_ms: Some(30_000),
      },
    ),
    sample(
      "McpToolSummary",
      McpToolSummary {
        name: "status".to_string(),
        description: Some("Show the working tree status".to_string()),
        required: None,
      },
    ),
    sample(
      "McpServerTools",
      McpServerTools {
        server: "git".to_string(),
        tools: vec![McpToolSummary {
          name: "status".to_string(),
          description: Some("Show the working tree status".to_string()),
          required: None,
        }],
        total: 1,
      },
    ),
    sample(
      "McpListResult",
      McpListResult {
        pending_config: None,
        workspace: Some("proj".to_string()),
        servers: vec![McpServerTools {
          server: "git".to_string(),
          tools: Vec::new(),
          total: 0,
        }],
        page: page("1:| Server | Tool | Description |"),
      },
    ),
    sample(
      "McpToolParams",
      McpToolParams {
        workspace: Some("proj".to_string()),
        server: "git".to_string(),
        tool: "status".to_string(),
        selector: Some(vec!["1-3".to_string()]),
      },
    ),
    sample(
      "McpDescribeResult",
      McpDescribeResult {
        tool: serde_json::json!({
          "name": "status",
          "inputSchema": { "type": "object" }
        }),
        page: page("1:## status"),
      },
    ),
    sample(
      "McpCallParams",
      McpCallParams {
        workspace: Some("proj".to_string()),
        server: "git".to_string(),
        tool: "status".to_string(),
        arguments: serde_json::Map::from_iter([("short".to_string(), serde_json::json!(true))]),
        max_bytes: None,
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "LspPositionParams",
      LspPositionParams {
        workspace: "proj".to_string(),
        path: "src/a.rs".to_string(),
        line: 12,
        column: Some(7),
        symbol: Some("main#2".to_string()),
        server: Some("rust-analyzer".to_string()),
        include_declaration: Some(false),
        selector: Some(vec!["1-20".to_string()]),
        facts: Some(true),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "LspPoint",
      LspPoint {
        line: 12,
        column: 7,
      },
    ),
    sample(
      "LspRange",
      LspRange {
        start: LspPoint {
          line: 12,
          column: 7,
        },
        end: LspPoint {
          line: 12,
          column: 10,
        },
      },
    ),
    sample(
      "LspLocation",
      LspLocation {
        path: "/home/dev/proj/src/lib.rs".to_string(),
        line: 3,
        column: 1,
      },
    ),
    sample(
      "LspLocationsResult",
      LspLocationsResult {
        workspace: "proj".to_string(),
        path: "/home/dev/proj/src/a.rs".to_string(),
        page: page("1:## rust-analyzer"),
        servers: Some(vec![LspServerLocations {
          server: "rust-analyzer".to_string(),
          locations: vec![LspLocation {
            path: "/home/dev/proj/src/lib.rs".to_string(),
            line: 3,
            column: 1,
          }],
          error: None,
        }]),
        program: Some(ProgramData::complete(serde_json::json!({
          "servers": [{ "server": "rust-analyzer", "locations": [] }],
        }))),
      },
    ),
    sample(
      "LspServerLocations",
      LspServerLocations {
        server: "rust-analyzer".to_string(),
        locations: vec![LspLocation {
          path: "/home/dev/proj/src/lib.rs".to_string(),
          line: 3,
          column: 1,
        }],
        error: None,
      },
    ),
    sample("ReadPage", page("1:| Path | Line | Column |")),
    sample(
      "LspHoverResult",
      LspHoverResult {
        workspace: "proj".to_string(),
        path: "/home/dev/proj/src/a.rs".to_string(),
        page: page("1:fn main()"),
        servers: Some(vec![LspServerHover {
          server: "rust-analyzer".to_string(),
          contents: "fn main()".to_string(),
          range: Some(LspRange {
            start: LspPoint {
              line: 12,
              column: 7,
            },
            end: LspPoint {
              line: 12,
              column: 10,
            },
          }),
          error: None,
        }]),
        program: Some(ProgramData::complete(serde_json::json!({
          "servers": [{ "server": "rust-analyzer", "contents": "fn main()" }],
        }))),
      },
    ),
    sample(
      "LspServerHover",
      LspServerHover {
        server: "rust-analyzer".to_string(),
        contents: "fn main()".to_string(),
        range: None,
        error: None,
      },
    ),
    sample(
      "LspSymbolsParams",
      LspSymbolsParams {
        workspace: "proj".to_string(),
        path: "*".to_string(),
        server: Some("rust-analyzer".to_string()),
        query: Some("main".to_string()),
        selector: Some(vec!["1-20".to_string()]),
        facts: Some(true),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "LspSymbol",
      LspSymbol {
        name: "main".to_string(),
        kind: 12,
        container: Some("mod app".to_string()),
        path: "/home/dev/proj/src/main.rs".to_string(),
        line: 1,
        column: 4,
      },
    ),
    sample(
      "LspSymbolsResult",
      LspSymbolsResult {
        workspace: "proj".to_string(),
        path: "*".to_string(),
        page: page("1:| Symbol | Kind | Path |"),
        servers: Some(vec![LspServerSymbols {
          server: "rust-analyzer".to_string(),
          symbols: vec![LspSymbol {
            name: "main".to_string(),
            kind: 12,
            container: Some("mod app".to_string()),
            path: "/home/dev/proj/src/main.rs".to_string(),
            line: 1,
            column: 4,
          }],
          error: None,
        }]),
        program: Some(ProgramData::complete(serde_json::json!({
          "servers": [{ "server": "rust-analyzer", "symbols": [] }],
        }))),
      },
    ),
    sample(
      "LspServerSymbols",
      LspServerSymbols {
        server: "rust-analyzer".to_string(),
        symbols: Vec::new(),
        error: Some(ProtocolError::new(
          ErrorCode::LspUnavailable,
          "server exited",
        )),
      },
    ),
    sample(
      "LspTextEdit",
      LspTextEdit {
        start: LspPoint {
          line: 12,
          column: 7,
        },
        end: LspPoint {
          line: 12,
          column: 11,
        },
        new_text: "run".to_string(),
      },
    ),
    sample(
      "LspFileEdits",
      LspFileEdits {
        path: "/home/dev/proj/src/main.rs".to_string(),
        edits: vec![LspTextEdit {
          start: LspPoint {
            line: 12,
            column: 7,
          },
          end: LspPoint {
            line: 12,
            column: 11,
          },
          new_text: "run".to_string(),
        }],
      },
    ),
    sample(
      "LspFileOperation",
      LspFileOperation {
        kind: LspFileOperationKind::Rename,
        path: "/home/dev/proj/src/a.rs".to_string(),
        to: Some("/home/dev/proj/src/b.rs".to_string()),
        ignore: true,
      },
    ),
    sample(
      "LspCodeActionsParams",
      LspCodeActionsParams {
        workspace: "proj".to_string(),
        path: "src/a.rs".to_string(),
        line: 12,
        column: Some(7),
        symbol: None,
        query: Some("import".to_string()),
        apply: Some(true),
        selector: Some(vec!["1-20".to_string()]),
        program_bytes: Some(4_096),
      },
    ),
    sample(
      "LspAppliedAction",
      LspAppliedAction {
        server: "rust-analyzer".to_string(),
        title: "Import `std::fmt`".to_string(),
        applied: true,
        edits: Vec::new(),
        operations: Vec::new(),
        command: Some("rust-analyzer.applySourceChange".to_string()),
        error: None,
      },
    ),
    sample(
      "LspCodeActionsResult",
      LspCodeActionsResult {
        workspace: "proj".to_string(),
        path: "/home/dev/proj/src/a.rs".to_string(),
        applied: None,
        page: page("1:| Action | Title | Kind |"),
        program: Some(ProgramData::complete(serde_json::json!({
            "workspace": "proj",
            "path": "/home/dev/proj/src/a.rs",
            "actions": [{ "title": "Organize imports", "has_edit": true }],
        }))),
      },
    ),
    sample(
      "LspRenameParams",
      LspRenameParams {
        workspace: "proj".to_string(),
        path: "src/a.rs".to_string(),
        line: 12,
        column: Some(7),
        symbol: Some("main".to_string()),
        new_name: "run".to_string(),
        apply: Some(false),
      },
    ),
    sample(
      "LspRenameResult",
      LspRenameResult {
        workspace: "proj".to_string(),
        path: "/home/dev/proj/src/a.rs".to_string(),
        new_name: "run".to_string(),
        apply: false,
        edits: Vec::new(),
        operations: Vec::new(),
        applied: false,
        error: None,
      },
    ),
    sample(
      "LspRenameFileParams",
      LspRenameFileParams {
        workspace: "proj".to_string(),
        path: "src/a.rs".to_string(),
        new_name: "src/b.rs".to_string(),
        apply: Some(true),
      },
    ),
    sample(
      "LspRenameFileResult",
      LspRenameFileResult {
        workspace: "proj".to_string(),
        from: "/home/dev/proj/src/a.rs".to_string(),
        to: "/home/dev/proj/src/b.rs".to_string(),
        apply: true,
        edits: Vec::new(),
        operations: Vec::new(),
        moved: true,
        error: None,
      },
    ),
    sample(
      "LspRequestParams",
      LspRequestParams {
        workspace: "proj".to_string(),
        method: "rust-analyzer/analyzerStatus".to_string(),
        payload: Some(serde_json::json!({ "textDocument": { "uri": "file:///a.rs" } })),
        path: Some("src/a.rs".to_string()),
        line: Some(12),
        column: Some(7),
        symbol: None,
        server: Some("rust-analyzer".to_string()),
        query: Some("main".to_string()),
      },
    ),
    sample(
      "LspRequestResult",
      LspRequestResult {
        workspace: "proj".to_string(),
        server: "rust-analyzer".to_string(),
        method: "rust-analyzer/analyzerStatus".to_string(),
        result: serde_json::json!({ "crates": [] }),
        page: page("1:```json\n2:{\n3:  \"crates\": []\n4:}\n5:```"),
        result_id: Some("0-1".to_string()),
        result_bytes: Some(31),
        result_lines: Some(5),
        result_created_s: Some(1_762_761_600),
      },
    ),
    sample(
      "LspProgress",
      LspProgress {
        token: serde_json::json!("rustAnalyzer/Indexing"),
        kind: LspProgressKind::Report,
        title: Some("Indexing".to_string()),
        message: Some("128/256".to_string()),
        percentage: Some(50),
      },
    ),
    sample(
      "LspStatusParams",
      LspStatusParams {
        workspace: "proj".to_string(),
        selector: Some(vec!["folded:1-2000".to_string()]),
      },
    ),
    sample(
      "LspServerStatus",
      LspServerStatus {
        server: "rust-analyzer".to_string(),
        status: WorkspaceStatus::Running,
        initialized: true,
        indexing: Vec::new(),
      },
    ),
    sample(
      "LspStatusResult",
      LspStatusResult {
        pending_config: None,
        workspace: "proj".to_string(),
        servers: Vec::new(),
        page: page("1:| Server | Status | Initialized | Indexing |"),
      },
    ),
    sample(
      "LspCapabilitiesParams",
      LspCapabilitiesParams {
        workspace: "proj".to_string(),
        path: Some("src/a.rs".to_string()),
        selector: Some(vec!["folded:1-2000".to_string()]),
      },
    ),
    sample(
      "LspServerCapabilities",
      LspServerCapabilities {
        server: "rust-analyzer".to_string(),
        initialized: true,
        capabilities: serde_json::json!({ "textDocumentSync": 1 }),
      },
    ),
    sample(
      "LspCapabilitiesResult",
      LspCapabilitiesResult {
        workspace: "proj".to_string(),
        servers: Vec::new(),
        page: page("1:## rust-analyzer (initialized)"),
      },
    ),
    sample(
      "LspReloadParams",
      LspReloadParams {
        workspace: "proj".to_string(),
        server: Some("*".to_string()),
        timeout_ms: Some(30_000),
      },
    ),
    sample(
      "LspReloadServer",
      LspReloadServer {
        server: "rust-analyzer".to_string(),
        status: WorkspaceStatus::Running,
        error: None,
      },
    ),
    sample(
      "LspReloadResult",
      LspReloadResult {
        workspace: "proj".to_string(),
        servers: Vec::new(),
      },
    ),
    sample(
      "McpResourcesParams",
      McpResourcesParams {
        workspace: Some("proj".to_string()),
        servers: Some(vec!["docs".to_string()]),
        selector: Some(vec!["1-32".to_string()]),
      },
    ),
    sample(
      "McpServerResources",
      McpServerResources {
        server: "docs".to_string(),
        resources: vec![serde_json::json!({
            "uri": "file:///srv/docs/README.md",
            "name": "README",
            "mimeType": "text/markdown",
        })],
        templates: vec![serde_json::json!({
            "uriTemplate": "file:///srv/docs/{path}",
            "name": "doc",
        })],
        total: 1,
        error: None,
      },
    ),
    sample(
      "McpResourcesResult",
      McpResourcesResult {
        workspace: Some("proj".to_string()),
        servers: vec![McpServerResources {
          server: "docs".to_string(),
          resources: Vec::new(),
          templates: Vec::new(),
          total: 0,
          error: None,
        }],
        page: page("1:| Server | URI | Name |"),
      },
    ),
    sample(
      "McpResourceParams",
      McpResourceParams {
        workspace: Some("proj".to_string()),
        server: "docs".to_string(),
        uri: "file:///srv/docs/README.md".to_string(),
        selector: Some(vec!["1-10".to_string()]),
        program_bytes: Some(65_536),
      },
    ),
    sample(
      "McpResourceContents",
      McpResourceContents {
        uri: "file:///srv/docs/README.md".to_string(),
        mime_type: Some("text/markdown".to_string()),
      },
    ),
    sample(
      "McpResourceResult",
      McpResourceResult {
        server: "docs".to_string(),
        contents: vec![McpResourceContents {
          uri: "file:///srv/docs/README.md".to_string(),
          mime_type: Some("text/markdown".to_string()),
        }],
        page: page("1:# Docs"),
      },
    ),
    sample(
      "McpResult",
      McpResult {
        value: serde_json::json!({
            "content": [{ "type": "text", "text": "ok" }],
        }),
        id: None,
        facts: Facts::default(),
        program: Some(ProgramData::complete(serde_json::json!({
          "content": [{ "type": "text", "text": "ok" }],
        }))),
      },
    ),
    sample(
      "McpSummary",
      McpSummary {
        is_error: Some(false),
        result: "ok\n".to_string(),
        bytes: 2,
        complete: true,
        parts: vec![FactPart {
          index: 0,
          kind: FactPartKind::Text,
          mime: None,
          bytes: 2,
          stored: true,
        }],
      },
    ),
  ]
}
