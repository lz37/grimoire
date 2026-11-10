use std::collections::BTreeMap;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::*;
use crate::error::{ErrorCode, ProtocolError};
use crate::frame::{
    Auth, Cancel, Challenge, Event, Heartbeat, Hello, Notify, Request, Response, ShellInfo,
    SigilToWeaved, WeavedToSigil, Welcome,
};
use crate::keys::ED25519_KEY_BYTES;
use crate::node::{NodeMeta, NodeStatus};
use crate::nonce::{AuthSignature, NONCE_BYTES, Nonce, SIGNATURE_BYTES};
use crate::rpc::{
    DeleteFailure, DeletedEntry, DeletedKind, EntryKind, FactPart, FactPartKind, Facts,
    FormatStatus, FsDeleteParams, FsDeleteResult, FsEditParams, FsEditResult, FsImageParams,
    FsImageResult, FsReadParams, FsReadResult, FsStatParams, FsStatResult, FsWriteParams,
    FsWriteResult, ImageMediaType, IncompleteReason, JobGetParams, JobInfo, JobKillOutcome,
    JobKillParams, JobKillResult, JobListResult, JobStatus, LspDiagnosticsParams,
    LspDiagnosticsResult, LspFormat, LspServerDiagnostics, LspSync, McpCallParams,
    McpLifecycleResult, McpListResult, McpServerState, McpServerTools, McpServersParams,
    McpToolParams, Precondition, ReadResolution, ResultInfo, ResultListResult, ResultReadParams,
    ResultReadResult, ResultReleaseParams, ResultReleaseResult, SearchGlobParams, SearchGlobResult,
    SearchGrepParams, SearchGrepResult, SearchLineMatch, SearchPathMatch, ShellKind,
    ShellRunParams, ShellRunResult, ShellStartParams, ShellStartResult, ShellTail, WorkspaceInfo,
    WorkspaceListResult, WorkspaceNameParams, WorkspaceOpenParams, WorkspaceService,
    WorkspaceStatus, WriteOperation,
};
use crate::test_fixtures::public_key;
use crate::version::{
    CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_OVERLOADED, CLOSE_REPLACED, CLOSE_SHUTDOWN,
    CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS,
    HEARTBEAT_PONG_TIMEOUT_MS, PROTOCOL_VERSION, close_reason,
};

const NODE_ID: &str = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";
const REQUEST_ID: &str = "01JBQ6Z3K8V7Q2N4M5X6P7R8S9";

fn to_json<T: Serialize>(value: T) -> Value {
    serde_json::to_value(value).expect("sample serialises")
}

fn accepts<T: DeserializeOwned>(value: &Value) -> bool {
    serde_json::from_value::<T>(value.clone()).is_ok()
}

fn hello() -> Hello {
    let mut shells = BTreeMap::new();
    shells.insert(
        "pwsh".to_string(),
        ShellInfo {
            available: true,
            path: Some("pwsh.exe".to_string()),
        },
    );
    shells.insert(
        "bash".to_string(),
        ShellInfo {
            available: false,
            path: None,
        },
    );
    Hello {
        protocol_version: PROTOCOL_VERSION.to_string(),
        node_id: NODE_ID.to_string(),
        name: "win-box".to_string(),
        description: "Windows build box for the dsh link".to_string(),
        machine: "desk-1".to_string(),
        agents_root: Some("C:\\Users\\dev\\.agents".to_string()),
        pubkey: public_key(),
        os: "windows".to_string(),
        arch: "x86_64".to_string(),
        shells,
        capabilities: Vec::new(),
    }
}

fn workspace_info() -> WorkspaceInfo {
    WorkspaceInfo {
        name: "proj".to_string(),
        path: "/home/dev/proj".to_string(),
        status: WorkspaceStatus::Degraded,
        lsp: vec![WorkspaceService {
            server: "rust-analyzer".to_string(),
            status: WorkspaceStatus::Running,
        }],
        mcp: vec![WorkspaceService {
            server: "codegraph".to_string(),
            status: WorkspaceStatus::Stopped,
        }],
        environment: Some(WorkspaceEnvironment {
            direnv: true,
            status: EnvironmentStatus::Resolved,
        }),
    }
}

fn job(status: JobStatus) -> JobInfo {
    JobInfo {
        id: "3-1k".to_string(),
        kind: ShellKind::Bash,
        label: "pnpm dev".to_string(),
        status,
        detail: None,
        started_at: 1_761_800_000_000,
        finished_at: None,
        bytes: 4096,
        lines: 42,
        exit_code: Some(0),
    }
}

/// One serialised Rust value per generated object, with the deserialiser for
/// that same Rust type so the declaration can be checked against serde in
/// both directions.
struct Sample {
    name: &'static str,
    json: Value,
    accepts: fn(&Value) -> bool,
}

fn sample<T: Serialize + DeserializeOwned + 'static>(name: &'static str, value: T) -> Sample {
    Sample {
        name,
        json: to_json(value),
        accepts: accepts::<T>,
    }
}

fn samples() -> Vec<Sample> {
    let request = Request {
        id: REQUEST_ID.to_string(),
        method: METHOD_NODE_PING.to_string(),
        params: serde_json::json!({}),
        agent: None,
        session: None,
        deadline_ms: 5_000,
    };
    let heartbeat = Heartbeat {
        ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
        pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
    };
    let diagnostics = || {
        serde_json::json!({
            "range": {
                "start": { "line": 4, "character": 8 },
                "end": { "line": 4, "character": 12 },
            },
            "severity": 1,
            "source": "rust-analyzer",
            "message": "mismatched types",
        })
    };
    vec![
        sample(
            "ShellInfo",
            ShellInfo {
                available: true,
                path: Some("/bin/bash".to_string()),
            },
        ),
        sample("Heartbeat", heartbeat),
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
            "NodeDescribeParams",
            NodeDescribeParams {
                name: "win-box".to_string(),
            },
        ),
        sample(
            "NodeDescribeResult",
            NodeDescribeResult {
                name: "win-box".to_string(),
                description: "Windows build box for the dsh link".to_string(),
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
                truncated: false,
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
                max_bytes: Some(65_536),
                workspace: None,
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
            "FsDeleteParams",
            FsDeleteParams {
                path: "tmp".to_string(),
                recursive: Some(true),
                workspace: Some("proj".to_string()),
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
            "ShellRunParams",
            ShellRunParams {
                // Omitted: the node picks the default for its own OS.
                shell: None,
                command: "pnpm build".to_string(),
                workdir: "/home/dev/proj".to_string(),
                timeout_ms: 120_000,
                workspace: None,
                max_bytes: Some(DEFAULT_RESULT_BYTES),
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
            },
        ),
        sample(
            "ShellStartParams",
            ShellStartParams {
                shell: Some(ShellKind::Bash),
                command: "pnpm dev".to_string(),
                workdir: "/home/dev/proj".to_string(),
                workspace: Some("proj".to_string()),
                max_bytes: None,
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
            "JobListResult",
            JobListResult {
                jobs: vec![job(JobStatus::Running)],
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
            "ResultReadParams",
            ResultReadParams {
                id: "3-1k".to_string(),
                selector: Some(vec!["100-200".to_string(), "raw".to_string()]),
                max_bytes: Some(65_536),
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
            },
        ),
        sample(
            "ResultReleaseParams",
            ResultReleaseParams {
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
            "WorkspaceListResult",
            WorkspaceListResult {
                workspaces: vec![workspace_info()],
            },
        ),
        sample(
            "SearchGlobParams",
            SearchGlobParams {
                path: "/home/dev/proj".to_string(),
                pattern: "src/**/*.ts".to_string(),
                workspace: Some("proj".to_string()),
                max_results: 200,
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
                truncated: false,
                workspace: Some("proj".to_string()),
            },
        ),
        sample(
            "SearchGrepParams",
            SearchGrepParams {
                path: "src".to_string(),
                pattern: "TODO|FIXME".to_string(),
                include: Some("*.[ch]".to_string()),
                workspace: Some("proj".to_string()),
                max_results: 50,
                ignore_case: Some(true),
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
            "SearchGrepResult",
            SearchGrepResult {
                path: "/home/dev/proj".to_string(),
                matches: vec![SearchLineMatch {
                    path: "/home/dev/proj/src/a.ts".to_string(),
                    line: 7,
                    text: "// TODO: drop this".to_string(),
                }],
                truncated: true,
                workspace: None,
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
            },
        ),
        sample(
            "LspServerDiagnostics",
            LspServerDiagnostics {
                server: "rust-analyzer".to_string(),
                diagnostics: vec![diagnostics()],
                error: None,
            },
        ),
        sample(
            "LspDiagnosticsResult",
            LspDiagnosticsResult {
                workspace: "proj".to_string(),
                path: "/home/dev/proj/src/a.rs".to_string(),
                version: 2,
                servers: vec![
                    LspServerDiagnostics {
                        server: "rust-analyzer".to_string(),
                        diagnostics: vec![diagnostics()],
                        error: None,
                    },
                    LspServerDiagnostics {
                        server: "typescript-language-server".to_string(),
                        diagnostics: Vec::new(),
                        error: Some(ProtocolError::new(
                            ErrorCode::LspUnavailable,
                            "server exited",
                        )),
                    },
                ],
            },
        ),
        sample(
            "McpServersParams",
            McpServersParams {
                workspace: "proj".to_string(),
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
                workspace: "proj".to_string(),
                servers: vec![McpServerState {
                    server: "git".to_string(),
                    status: WorkspaceStatus::Running,
                    error: None,
                }],
            },
        ),
        sample(
            "McpServerTools",
            McpServerTools {
                server: "git".to_string(),
                tools: vec![serde_json::json!({
                    "name": "status",
                    "description": "Show the working tree status",
                    "inputSchema": { "type": "object" },
                })],
            },
        ),
        sample(
            "McpListResult",
            McpListResult {
                workspace: "proj".to_string(),
                servers: vec![McpServerTools {
                    server: "git".to_string(),
                    tools: Vec::new(),
                }],
            },
        ),
        sample(
            "McpToolParams",
            McpToolParams {
                workspace: "proj".to_string(),
                server: "git".to_string(),
                tool: "status".to_string(),
            },
        ),
        sample(
            "McpCallParams",
            McpCallParams {
                workspace: "proj".to_string(),
                server: "git".to_string(),
                tool: "status".to_string(),
                arguments: serde_json::Map::from_iter([(
                    "short".to_string(),
                    serde_json::json!(true),
                )]),
                max_bytes: None,
            },
        ),
        sample(
            "LspPositionParams",
            LspPositionParams {
                workspace: "proj".to_string(),
                path: "src/a.rs".to_string(),
                line: 12,
                column: 7,
                include_declaration: Some(false),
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
            "LspLocationsServer",
            LspLocationsServer {
                server: "rust-analyzer".to_string(),
                locations: vec![LspLocation {
                    path: "/home/dev/proj/src/lib.rs".to_string(),
                    line: 3,
                    column: 1,
                }],
                error: None,
            },
        ),
        sample(
            "LspLocationsResult",
            LspLocationsResult {
                workspace: "proj".to_string(),
                path: "/home/dev/proj/src/a.rs".to_string(),
                servers: vec![LspLocationsServer {
                    server: "rust-analyzer".to_string(),
                    locations: Vec::new(),
                    error: None,
                }],
            },
        ),
        sample(
            "LspHoverServer",
            LspHoverServer {
                server: "rust-analyzer".to_string(),
                contents: "fn main()".to_string(),
                range: Some(LspRange {
                    start: LspPoint {
                        line: 12,
                        column: 7,
                    },
                    end: LspPoint {
                        line: 12,
                        column: 11,
                    },
                }),
                error: None,
            },
        ),
        sample(
            "LspHoverResult",
            LspHoverResult {
                workspace: "proj".to_string(),
                path: "/home/dev/proj/src/a.rs".to_string(),
                servers: vec![LspHoverServer {
                    server: "rust-analyzer".to_string(),
                    contents: "fn main()".to_string(),
                    range: None,
                    error: None,
                }],
            },
        ),
        sample(
            "McpResourcesParams",
            McpResourcesParams {
                workspace: "proj".to_string(),
                servers: Some(vec!["docs".to_string()]),
                cursor: Some("page-2".to_string()),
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
                next_cursor: Some("page-3".to_string()),
                error: None,
            },
        ),
        sample(
            "McpResourcesResult",
            McpResourcesResult {
                workspace: "proj".to_string(),
                servers: vec![McpServerResources {
                    server: "docs".to_string(),
                    resources: Vec::new(),
                    templates: Vec::new(),
                    next_cursor: None,
                    error: None,
                }],
            },
        ),
        sample(
            "McpResourceParams",
            McpResourceParams {
                workspace: "proj".to_string(),
                server: "docs".to_string(),
                uri: "file:///srv/docs/README.md".to_string(),
                max_bytes: None,
            },
        ),
        sample(
            "McpResourceContents",
            McpResourceContents {
                uri: "file:///srv/docs/README.md".to_string(),
                mime_type: Some("text/markdown".to_string()),
                text: Some("# Docs".to_string()),
            },
        ),
        sample(
            "McpResourceResult",
            McpResourceResult {
                server: "docs".to_string(),
                contents: vec![McpResourceContents {
                    uri: "file:///srv/docs/README.md".to_string(),
                    mime_type: Some("text/markdown".to_string()),
                    text: Some("# Docs".to_string()),
                }],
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
            },
        ),
        sample(
            "McpSummary",
            McpSummary {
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

/// Declarations the sample table does not cover: string aliases, literal
/// unions, the tagged-variant aliases, and the unions built from the objects
/// above. Each is asserted by its own test.
const DEDICATED_TEST_DECLARATIONS: &[&str] = &[
    "PublicKey",
    "PrivateKey",
    "Nonce",
    "AuthSignature",
    "ErrorCode",
    "NodeStatus",
    "EntryKind",
    "ListEntryKind",
    "ReadResolution",
    "WriteOperation",
    "DeletedKind",
    "FormatStatus",
    "ShellKind",
    "EnvironmentStatus",
    "WorkspaceStatus",
    "JobStatus",
    "JobKillOutcome",
    "IncompleteReason",
    "FactPartKind",
    "ImageMediaType",
    "PreconditionAbsent",
    "PreconditionVersion",
    "PreconditionObserved",
    "Precondition",
    "Response",
    "SigilToWeaved",
    "WeavedToSigil",
    "Frame",
];

/// The declaration of `name` in `module`, without `export` or its trailing `;`.
fn declaration<'a>(module: &'a str, name: &str) -> &'a str {
    let needle = format!("export type {name} = ");
    let start = module
        .find(&needle)
        .unwrap_or_else(|| panic!("no declaration for {name}"));
    let rest = &module[start + "export ".len()..];
    // Declarations are separated by a blank line, and neither a ts-rs doc
    // comment nor a field list can contain one.
    let end = rest.find("\n\n").unwrap_or(rest.len());
    let body = rest[..end].trim();
    body.strip_suffix(';').unwrap_or(body).trim()
}

/// The declared type of one field, e.g. `string | null`.
fn field_type(decl: &str, field: &str) -> String {
    let text: Vec<char> = strip_comments(decl).chars().collect();
    let needle: Vec<char> = field.chars().collect();
    let mut start = 0;
    while start + needle.len() <= text.len() {
        if text[start..start + needle.len()] == needle[..] {
            let mut before = start;
            while before > 0 && text[before - 1].is_whitespace() {
                before -= 1;
            }
            let at_field_start = before == 0 || matches!(text[before - 1], '{' | ',');
            let mut after = start + needle.len();
            while after < text.len() && text[after].is_whitespace() {
                after += 1;
            }
            if after < text.len() && text[after] == '?' {
                after += 1;
                while after < text.len() && text[after].is_whitespace() {
                    after += 1;
                }
            }
            if at_field_start && after < text.len() && text[after] == ':' {
                after += 1;
                while after < text.len() && text[after].is_whitespace() {
                    after += 1;
                }
                let mut depth = 0usize;
                let mut end = after;
                while end < text.len() {
                    match text[end] {
                        '<' | '(' | '[' | '{' => depth += 1,
                        '>' | ')' | ']' => depth = depth.saturating_sub(1),
                        '}' if depth == 0 => break,
                        '}' => depth -= 1,
                        ',' if depth == 0 => break,
                        _ => {}
                    }
                    end += 1;
                }
                return text[after..end]
                    .iter()
                    .collect::<String>()
                    .trim()
                    .to_string();
            }
        }
        start += 1;
    }
    panic!("no field {field} in {decl}")
}

/// Every `export type Name = ...` name in the module, in emitted order.
fn declared_names(module: &str) -> Vec<String> {
    let needle = "export type ";
    let mut names = Vec::new();
    let mut rest = module;
    while let Some(start) = rest.find(needle) {
        rest = &rest[start + needle.len()..];
        let end = rest
            .find(|ch: char| !(ch.is_alphanumeric() || ch == '_'))
            .unwrap_or(rest.len());
        names.push(rest[..end].to_string());
    }
    names
}

fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("/**") {
        out.push_str(&rest[..start]);
        match rest[start..].find("*/") {
            Some(end) => rest = &rest[start + end + 2..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

/// The fields `ts-rs` declared inside a top-level object literal, and
/// whether each was marked optional.
fn declared_fields(decl: &str) -> Vec<(String, bool)> {
    let text: Vec<char> = strip_comments(decl).chars().collect();
    let mut fields = Vec::new();
    let mut depth = 0usize;
    let mut at_field_start = false;
    let mut index = 0usize;
    while index < text.len() {
        let ch = text[index];
        match ch {
            '{' => {
                depth += 1;
                at_field_start = depth == 1;
                index += 1;
            }
            '}' => {
                depth = depth.saturating_sub(1);
                at_field_start = false;
                index += 1;
            }
            ',' if depth == 1 => {
                at_field_start = true;
                index += 1;
            }
            '|' if depth == 0 => {
                at_field_start = false;
                index += 1;
            }
            ch if ch.is_whitespace() => index += 1,
            _ if at_field_start && (ch.is_alphanumeric() || ch == '_' || ch == '"') => {
                let (name, mut next) = read_field_name(&text, index);
                while next < text.len() && text[next].is_whitespace() {
                    next += 1;
                }
                if next < text.len() && text[next] == ':' {
                    let optional = name.ends_with('?');
                    fields.push((name.trim_end_matches('?').to_string(), optional));
                    index = next + 1;
                } else {
                    index += 1;
                }
                at_field_start = false;
            }
            _ => {
                at_field_start = false;
                index += 1;
            }
        }
    }
    fields
}

/// Read a field name (bare or quoted) starting at `start`, returning it with
/// a trailing `?` when the field is optional.
fn read_field_name(text: &[char], start: usize) -> (String, usize) {
    let mut index = start;
    let mut name = String::new();
    if text[index] == '"' {
        index += 1;
        while index < text.len() && text[index] != '"' {
            name.push(text[index]);
            index += 1;
        }
        index += 1;
    } else {
        while index < text.len()
            && (text[index].is_alphanumeric() || text[index] == '_' || text[index] == '$')
        {
            name.push(text[index]);
            index += 1;
        }
    }
    while index < text.len() && text[index].is_whitespace() {
        index += 1;
    }
    if index < text.len() && text[index] == '?' {
        name.push('?');
        index += 1;
    }
    (name, index)
}

#[test]
fn generated_declarations_match_rust_serialisation() {
    let module = protocol_ts();
    for sample in samples() {
        let decl = declaration(&module, sample.name);
        let fields = declared_fields(decl);
        assert!(
            !fields.is_empty(),
            "{} declares no fields: {decl}",
            sample.name
        );
        let object = sample
            .json
            .as_object()
            .unwrap_or_else(|| panic!("sample for {} is not a JSON object", sample.name));
        for key in object.keys() {
            assert!(
                fields.iter().any(|(field, _)| field == key),
                "{}.{key} is emitted by Rust but missing from the generated type: {decl}",
                sample.name
            );
        }
        for (field, optional) in &fields {
            if object.contains_key(field) {
                continue;
            }
            assert!(
                optional,
                "{}.{field} is absent from the serialised sample but not declared optional: \
                 {decl}",
                sample.name
            );
        }
        for (field, optional) in &fields {
            if !optional {
                continue;
            }
            let mut sparse = object.clone();
            sparse.remove(field);
            assert!(
                (sample.accepts)(&Value::Object(sparse)),
                "{}.{field} is declared optional but serde rejects the value without it",
                sample.name
            );
        }
    }
}

#[test]
fn every_emitted_declaration_is_covered_by_a_test() {
    let module = protocol_ts();
    let names = declared_names(&module);
    assert!(!names.is_empty(), "the module declares no types");
    for name in &names {
        let sampled = samples().iter().any(|sample| sample.name == name.as_str());
        let checked = DEDICATED_TEST_DECLARATIONS.contains(&name.as_str());
        assert!(sampled || checked, "no test covers the {name} declaration");
    }
    for sample in samples() {
        assert!(
            names.iter().any(|name| name.as_str() == sample.name),
            "{} is sampled but not declared",
            sample.name
        );
    }
    for name in DEDICATED_TEST_DECLARATIONS {
        assert!(
            names.iter().any(|declared| declared == name),
            "{name} is asserted by a test but not declared"
        );
    }
}

#[test]
fn frame_discriminants_match_serde_and_their_declarations() {
    let module = protocol_ts();
    let heartbeat = Heartbeat {
        ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
        pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
    };
    let cases: [(&str, Value, &str); 9] = [
        (
            "Hello",
            to_json(WeavedToSigil::Hello(hello())),
            FRAME_TYPE_HELLO,
        ),
        (
            "Challenge",
            to_json(SigilToWeaved::Challenge(Challenge {
                nonce: Nonce::from_bytes([9u8; NONCE_BYTES]),
            })),
            FRAME_TYPE_CHALLENGE,
        ),
        (
            "Auth",
            to_json(WeavedToSigil::Auth(Auth {
                signature: AuthSignature::from_bytes([4u8; SIGNATURE_BYTES]),
            })),
            FRAME_TYPE_AUTH,
        ),
        (
            "Welcome",
            to_json(SigilToWeaved::Welcome(Welcome {
                node_id: NODE_ID.to_string(),
                protocol_version: PROTOCOL_VERSION.to_string(),
                heartbeat,
            })),
            FRAME_TYPE_WELCOME,
        ),
        (
            "Request",
            to_json(SigilToWeaved::Request(Request {
                id: REQUEST_ID.to_string(),
                method: METHOD_NODE_PING.to_string(),
                params: serde_json::json!({}),
                agent: None,
                session: None,
                deadline_ms: 5_000,
            })),
            FRAME_TYPE_REQUEST,
        ),
        (
            "ResponseOk",
            to_json(WeavedToSigil::Response(Response::ok(
                REQUEST_ID,
                serde_json::json!({}),
            ))),
            FRAME_TYPE_RESPONSE,
        ),
        (
            "ResponseErr",
            to_json(WeavedToSigil::Response(Response::err(
                REQUEST_ID,
                ProtocolError::new(ErrorCode::Timeout, "deadline exceeded"),
            ))),
            FRAME_TYPE_RESPONSE,
        ),
        (
            "Event",
            to_json(WeavedToSigil::Event(Event {
                id: REQUEST_ID.to_string(),
                stream: "stdout".to_string(),
                seq: 12,
                data: "pnpm build\n".to_string(),
                lost: None,
            })),
            FRAME_TYPE_EVENT,
        ),
        (
            "Notify",
            to_json(WeavedToSigil::Notify(Notify {
                kind: NOTIFY_MCP_IDLE_STOPPED.to_string(),
                data: serde_json::json!({ "server": "docs" }),
            })),
            FRAME_TYPE_NOTIFY,
        ),
    ];
    for (name, json, frame_type) in cases {
        assert_eq!(
            json.get("type").and_then(Value::as_str),
            Some(frame_type),
            "{name} serialises with the wrong discriminant"
        );
        let decl = declaration(&module, name);
        assert!(
            decl.contains(&format!("\"type\": {}", ts_string_literal(frame_type))),
            "{name} does not declare its `type` discriminant: {decl}"
        );
    }
    assert_eq!(
        to_json(SigilToWeaved::Cancel(Cancel {
            id: REQUEST_ID.to_string(),
            reason: "timeout".to_string(),
        }))["type"],
        Value::String(FRAME_TYPE_CANCEL.to_string())
    );

    let weaved = declaration(&module, "WeavedToSigil");
    for member in ["Hello", "Auth", "Response", "Event", "Notify"] {
        assert!(
            weaved.contains(member),
            "WeavedToSigil does not name {member}: {weaved}"
        );
    }
    let sigil = declaration(&module, "SigilToWeaved");
    for member in ["Challenge", "Welcome", "Request", "Cancel"] {
        assert!(
            sigil.contains(member),
            "SigilToWeaved does not name {member}: {sigil}"
        );
    }
    assert_eq!(
        declaration(&module, "Frame"),
        "type Frame = WeavedToSigil | SigilToWeaved"
    );
    assert_eq!(
        declaration(&module, "Response"),
        "type Response = ResponseOk | ResponseErr"
    );
}

#[test]
fn encoded_values_are_declared_as_strings() {
    let module = protocol_ts();
    for name in ["PublicKey", "PrivateKey", "Nonce", "AuthSignature"] {
        assert_eq!(
            declaration(&module, name),
            format!("type {name} = string"),
            "{name} is a string on the wire"
        );
    }
    assert!(to_json(public_key()).is_string());
    assert!(
        to_json(PrivateKey::from_bytes([1u8; ED25519_KEY_BYTES])).is_string(),
        "a private key serialises as its encoded string"
    );
    assert!(to_json(Nonce::from_bytes([1u8; NONCE_BYTES])).is_string());
    assert!(to_json(AuthSignature::from_bytes([1u8; SIGNATURE_BYTES])).is_string());
    assert!(
        to_json(SigilToWeaved::Challenge(Challenge {
            nonce: Nonce::from_bytes([1u8; NONCE_BYTES]),
        }))
        .get("nonce")
        .is_some_and(Value::is_string)
    );
}

#[test]
fn wire_enums_declare_exactly_the_values_serde_emits() {
    let module = protocol_ts();
    fn literals<T: Serialize>(name: &str, decl: &str, values: &[T]) {
        for value in values {
            let json = serde_json::to_value(value).expect("variant serialises");
            let literal = json
                .as_str()
                .unwrap_or_else(|| panic!("{name} variant is not a string"));
            assert!(
                decl.contains(&ts_string_literal(literal)),
                "{name} does not declare the {literal} literal: {decl}"
            );
        }
    }
    let decl = declaration(&module, "ErrorCode");
    literals("ErrorCode", decl, &ErrorCode::ALL);
    let decl = declaration(&module, "NodeStatus");
    literals("NodeStatus", decl, &NodeStatus::ALL);
    let decl = declaration(&module, "EntryKind");
    literals("EntryKind", decl, &EntryKind::ALL);
    let decl = declaration(&module, "ListEntryKind");
    literals("ListEntryKind", decl, &ListEntryKind::ALL);
    let decl = declaration(&module, "ReadResolution");
    literals("ReadResolution", decl, &ReadResolution::ALL);
    let decl = declaration(&module, "WriteOperation");
    literals("WriteOperation", decl, &WriteOperation::ALL);
    let decl = declaration(&module, "DeletedKind");
    literals("DeletedKind", decl, &DeletedKind::ALL);
    let decl = declaration(&module, "FormatStatus");
    literals("FormatStatus", decl, &FormatStatus::ALL);
    let decl = declaration(&module, "ShellKind");
    literals("ShellKind", decl, &ShellKind::ALL);
    let decl = declaration(&module, "EnvironmentStatus");
    literals("EnvironmentStatus", decl, &EnvironmentStatus::ALL);
    let decl = declaration(&module, "WorkspaceStatus");
    literals("WorkspaceStatus", decl, &WorkspaceStatus::ALL);
    let decl = declaration(&module, "JobStatus");
    literals("JobStatus", decl, &JobStatus::ALL);
    let decl = declaration(&module, "JobKillOutcome");
    literals("JobKillOutcome", decl, &JobKillOutcome::ALL);
    let decl = declaration(&module, "IncompleteReason");
    literals("IncompleteReason", decl, &IncompleteReason::ALL);
    let decl = declaration(&module, "FactPartKind");
    literals("FactPartKind", decl, &FactPartKind::ALL);
    let decl = declaration(&module, "ImageMediaType");
    literals("ImageMediaType", decl, &ImageMediaType::ALL);
}

#[test]
fn precondition_variants_keep_their_wire_tag_fields_and_names() {
    let module = protocol_ts();
    let cfg = ts_config();
    let derived = tagged_variants::<Precondition>(&cfg, "Precondition", "kind");
    let cases = [
        (
            "PreconditionAbsent",
            to_json(Precondition::Absent),
            vec!["kind"],
        ),
        (
            "PreconditionObserved",
            to_json(Precondition::Observed),
            vec!["kind"],
        ),
        (
            "PreconditionVersion",
            to_json(Precondition::Version {
                version: "v1".to_string(),
            }),
            vec!["kind", "version"],
        ),
    ];
    for (alias, json, expected_fields) in cases {
        let tag = json["kind"]
            .as_str()
            .unwrap_or_else(|| panic!("{alias} sample has no `kind`"));
        let decl = declaration(&module, alias);
        assert!(
            decl.contains(&format!("\"kind\": {}", ts_string_literal(tag))),
            "{alias} does not declare its `{tag}` tag: {decl}"
        );
        let fields: Vec<String> = declared_fields(decl)
            .into_iter()
            .map(|(field, _)| field)
            .collect();
        let expected: Vec<String> = expected_fields
            .iter()
            .map(|field| (*field).to_string())
            .collect();
        assert_eq!(fields, expected, "{alias} field list");
        // The body is the one `ts-rs` derived for that variant, not a copy.
        let variant = derived
            .iter()
            .find(|variant| variant.alias == alias)
            .unwrap_or_else(|| panic!("no derived variant named {alias}"));
        assert_eq!(variant.discriminator, tag);
        assert_eq!(
            decl,
            format!(
                "type {alias} = {}",
                escape_comment_terminators(&variant.body)
            )
        );
    }
    assert_eq!(
        declaration(&module, "Precondition"),
        "type Precondition = PreconditionAbsent | PreconditionVersion | PreconditionObserved"
    );
    // The declared shapes are what serde accepts, tag included.
    for value in [
        serde_json::json!({ "kind": "absent" }),
        serde_json::json!({ "kind": "version", "version": "v1" }),
    ] {
        assert!(accepts::<Precondition>(&value), "{value} must deserialise");
    }
    assert!(
        !accepts::<Precondition>(&serde_json::json!({ "kind": "stale" })),
        "an unknown tag must not deserialise"
    );
}

#[test]
fn shell_requests_may_omit_the_shell_and_results_name_the_resolution() {
    let module = protocol_ts();
    for object in ["ShellRunParams", "ShellStartParams"] {
        let decl = declaration(&module, object);
        let (_, optional) = declared_fields(decl)
            .into_iter()
            .find(|(name, _)| name == "shell")
            .unwrap_or_else(|| panic!("{object} has no shell field"));
        assert!(optional, "{object}.shell is the node's choice when omitted");
    }
    for object in ["ShellRunResult", "ShellStartResult"] {
        let decl = declaration(&module, object);
        let (_, optional) = declared_fields(decl)
            .into_iter()
            .find(|(name, _)| name == "resolved_as")
            .unwrap_or_else(|| panic!("{object} has no resolved_as field"));
        assert!(
            !optional,
            "{object}.resolved_as is what actually ran; it is never omitted"
        );
        assert_eq!(field_type(decl, "resolved_as"), "ShellKind");
    }
}

#[test]
fn nullable_fields_are_not_optional() {
    let module = protocol_ts();
    let decl = declaration(&module, "FsWriteResult");
    let declared = declared_fields(decl)
        .into_iter()
        .find(|(name, _)| name == "before")
        .unwrap_or_else(|| panic!("FsWriteResult has no field before"));
    assert!(
        !declared.1,
        "FsWriteResult.before is sent as null, not omitted"
    );
    assert_eq!(
        field_type(decl, "before"),
        "string | null",
        "FsWriteResult.before must carry JSON null"
    );
    let before = to_json(FsWriteResult {
        path: "/home/dev/proj/src/a.ts".to_string(),
        operation: WriteOperation::Created,
        version: "v1".to_string(),
        before: None,
        after: "hello\n".to_string(),
        workspace: None,
        lsp: Vec::new(),
        format: None,
    });
    assert_eq!(before["before"], Value::Null);

    // An exit code is not nullable: a process that ended on a signal has no
    // code at all, so the field is absent rather than `null`.
    let exited = to_json(Facts {
        exit_code: Some(0),
        ..Facts::default()
    });
    assert_eq!(exited["exit_code"], Value::from(0));
    let signalled = to_json(Facts {
        signal: Some("SIGTERM".to_string()),
        ..Facts::default()
    });
    assert!(
        signalled.get("exit_code").is_none(),
        "a signal-ended command omits the code: {signalled}"
    );
    assert_eq!(signalled["signal"], "SIGTERM");
}

#[test]
fn json_passthrough_fields_stay_untyped() {
    let module = protocol_ts();
    let type_of = |object: &str, field: &str| field_type(declaration(&module, object), field);
    assert_eq!(type_of("Request", "params"), "unknown");
    assert_eq!(type_of("ProtocolError", "data"), "unknown");
    assert_eq!(
        type_of("LspServerDiagnostics", "diagnostics"),
        "Array<unknown>"
    );
    assert_eq!(type_of("McpServerTools", "tools"), "Array<unknown>");
    assert_eq!(type_of("McpServerResources", "resources"), "Array<unknown>");
    assert_eq!(type_of("McpServerResources", "templates"), "Array<unknown>");
    assert_eq!(
        type_of("McpCallParams", "arguments"),
        "Record<string, unknown>"
    );
    // The passthrough really is the caller's JSON, not a re-serialised shape.
    let error = ProtocolError::new(ErrorCode::Timeout, "deadline exceeded")
        .with_data(serde_json::json!({ "any": ["shape", 1, null] }));
    assert_eq!(
        to_json(&error)["data"],
        serde_json::json!({ "any": ["shape", 1, null] })
    );
    let call = McpCallParams {
        workspace: "proj".to_string(),
        server: "git".to_string(),
        tool: "status".to_string(),
        arguments: serde_json::Map::new(),
        max_bytes: None,
    };
    assert_eq!(to_json(&call)["arguments"], serde_json::json!({}));
    let tools = McpServerTools {
        server: "git".to_string(),
        tools: vec![serde_json::json!({ "name": "status" })],
    };
    assert_eq!(to_json(&tools)["tools"][0]["name"], "status");
}

#[test]
fn large_integers_are_typescript_numbers() {
    let module = protocol_ts();
    assert!(
        !module.contains("bigint"),
        "u64/i64 wire values are JSON numbers, not bigint"
    );
    for (object, field) in [
        ("Request", "deadline_ms"),
        ("FsStatResult", "size"),
        ("JobInfo", "started_at"),
        ("LspDiagnosticsResult", "version"),
    ] {
        assert_eq!(
            field_type(declaration(&module, object), field),
            "number",
            "{object}.{field} must be a number"
        );
    }
    let event = to_json(WeavedToSigil::Event(Event {
        id: REQUEST_ID.to_string(),
        stream: "stdout".to_string(),
        seq: u64::MAX,
        data: String::new(),
        lost: None,
    }));
    assert!(event["seq"].is_number(), "u64 travels as a JSON number");
}

#[test]
fn close_reason_function_is_generated_from_rust() {
    let text = protocol_ts();
    for code in [
        CLOSE_UNAUTHORIZED,
        CLOSE_VERSION_MISMATCH,
        CLOSE_REPLACED,
        CLOSE_OVERLOADED,
        CLOSE_SHUTDOWN,
        CLOSE_BAD_FRAME,
        CLOSE_NAME_CONFLICT,
    ] {
        assert!(CONSTANTS.iter().any(|constant| {
            constant.name.starts_with("CLOSE_")
                && matches!(constant.value, ConstantValue::Number(value) if value == u64::from(code))
        }));
        assert!(
            text.contains(&format!(
                "    case {code}:\n      return {};",
                ts_string_literal(close_reason(code))
            )),
            "close reason for {code} is not generated"
        );
    }
    assert!(text.contains("    default:\n      return \"closed\";"));
}

#[test]
fn constants_carry_the_values_the_rust_side_sends() {
    let text = protocol_ts();
    assert!(text.contains(&format!(
        "export const PROTOCOL_VERSION = {} as const;",
        ts_string_literal(PROTOCOL_VERSION)
    )));
    assert!(text.contains(&format!(
        "export const MAX_FRAME_BYTES = {MAX_FRAME_BYTES};"
    )));
    assert!(text.contains(&format!(
        "export const REASON_METHOD_UNKNOWN = {} as const;",
        ts_string_literal(REASON_METHOD_UNKNOWN)
    )));
    for constant in CONSTANTS {
        let prefix = format!("export const {} = ", constant.name);
        assert!(text.contains(&prefix), "missing constant {}", constant.name);
    }
}

#[test]
fn output_is_deterministic_and_node_next_safe() {
    let first = protocol_ts();
    assert_eq!(first, protocol_ts());
    assert!(!first.contains('\r'), "must use LF endings");
    assert!(first.ends_with('\n'));
    assert!(!first.ends_with("\n\n"), "exactly one trailing newline");
    assert!(
        !first.contains("import "),
        "generated module must be self-contained"
    );
    assert!(!first.contains("require("), "generated module must be ESM");
    assert!(!first.contains("TODO"));
    assert!(
        !first.contains("JsonValue"),
        "serde_json values are declared as `unknown`, never as an undeclared alias"
    );
    // A `*/` anywhere but the end of a doc line ends that comment early and
    // leaves the rest of the line as code.
    for line in first.lines() {
        assert_eq!(line, line.trim_end(), "trailing whitespace: {line}");
        if let Some(position) = line.find("*/") {
            assert_eq!(
                position + 2,
                line.len(),
                "`*/` inside a doc comment would end it early: {line}"
            );
        }
    }
    assert!(
        first.contains("src/**\\/*.ts"),
        "a glob in a doc comment must be escaped, not left to close the comment"
    );
}
