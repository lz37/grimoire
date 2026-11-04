//! The one authorization decision a request goes through before it is dispatched.
//!
//! Every request is decided in two stages with the same shape:
//!
//! ```text
//! dsh stage (declared strings): capability -> grant spelling -> Allow | Deny
//! weaved stage (canonical):     deny_roots -> workspace policy -> protection
//! ```
//!
//! This module owns the first stage and is its only entry: [`POLICIES`] registers
//! every protocol method with the capability it needs and the paths its params can
//! reach, and [`authorize`] refuses a method that is not registered instead of
//! letting it fall through to a handler. The capability comes first — a shell the
//! call may not start is answered `process_not_granted` before a single path is
//! extracted from its params — and then every path the request spells is checked
//! against the roots it declared.
//!
//! [`Authorized`] carries the node's deny roots narrowed to exactly the roots this
//! request declared, so a handler runs under the decision that admitted it instead
//! of recomputing it. The canonical stage stays in the handlers: a target that only
//! lies inside a grant after symlinks are resolved is admitted here and re-checked
//! there by `fs::ensure_allowed`, which applies the same grant list first and the
//! node's own deny roots second.
//!
//! A path the params spell relative to a workspace ([`PathRef::workspace`]) is not
//! checked here: only the registry can resolve it, so the handler re-checks the
//! resolved target under the same policy after routing it through that root. A
//! bare relative spelling is deferred for the same reason: it is invalid at the
//! canonical stage (`path_invalid`), so it never reaches a file.

use std::path::Path;

use serde::Deserialize;
use serde_json::json;
use sigil_protocol::{
    ErrorCode, METHOD_FS_DELETE, METHOD_FS_EDIT, METHOD_FS_IMAGE, METHOD_FS_READ, METHOD_FS_STAT,
    METHOD_FS_WRITE, METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST, METHOD_JOB_OUTPUT,
    METHOD_LSP_DIAGNOSTICS, METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST,
    METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP, METHOD_NODE_PING, METHOD_SEARCH_GLOB,
    METHOD_SEARCH_GREP, METHOD_SHELL_RUN, METHOD_SHELL_START, METHOD_WORKSPACE_CLOSE,
    METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN, METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS,
    ProcessCapability, ProtocolError, REASON_METHOD_UNKNOWN, Request,
};

use crate::fs::DenyRoots;

/// One path a request can reach, spelled as its params carried it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathRef {
    /// The path exactly as the request spelled it.
    pub raw: String,
    /// The workspace the spelling is relative to, when the params named one.
    pub workspace: Option<String>,
}

/// What one method may reach, and what it needs to be allowed to.
pub struct MethodPolicy {
    /// The process-start capability the call must have been granted, if any. A
    /// path grant never implies one: starting a shell, language server or MCP
    /// server is a separate permission.
    pub capability: Option<ProcessCapability>,
    /// Every path the params can reach. A method addressed by name alone reaches
    /// none.
    pub paths: fn(&Request) -> Result<Vec<PathRef>, ProtocolError>,
    /// The method addresses a registered workspace rather than a bare node path.
    pub workspace: bool,
    /// The method mutates its target, so it is serialized and enters the
    /// protection decision.
    pub mutation: bool,
    /// The method streams events and owns its own deadline and cleanup.
    pub streaming: bool,
}

/// One admitted request: the policy every handler runs under.
#[derive(Debug)]
pub struct Authorized {
    /// The node's deny roots, narrowed to exactly the roots this request declared.
    pub policy: DenyRoots,
}

/// Every method this node dispatches, with its policy.
///
/// This table is the only entry into dispatch: a method that is missing here is
/// answered `method_unknown`, and [`sigil_protocol::METHODS`] lists exactly the
/// same names — the drift test below keeps the two from separating.
pub static POLICIES: &[(&str, MethodPolicy)] = &[
    (
        METHOD_NODE_PING,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_FS_STAT,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_FS_READ,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_FS_WRITE,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: true,
            streaming: false,
        },
    ),
    (
        METHOD_FS_EDIT,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: true,
            streaming: false,
        },
    ),
    (
        METHOD_FS_DELETE,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: true,
            streaming: false,
        },
    ),
    (
        METHOD_FS_IMAGE,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_SHELL_RUN,
        MethodPolicy {
            capability: Some(ProcessCapability::Shell),
            paths: one_workdir,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_SHELL_START,
        MethodPolicy {
            capability: Some(ProcessCapability::Shell),
            paths: one_workdir,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_JOB_LIST,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_JOB_GET,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_JOB_OUTPUT,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_JOB_KILL,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_WORKSPACE_OPEN,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: true,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_WORKSPACE_CLOSE,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_WORKSPACE_RELOAD,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_WORKSPACE_STATUS,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_WORKSPACE_LIST,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: false,
            mutation: false,
            streaming: false,
        },
    ),
    (
        METHOD_SEARCH_GLOB,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_SEARCH_GREP,
        MethodPolicy {
            capability: None,
            paths: one_path,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_LSP_DIAGNOSTICS,
        MethodPolicy {
            capability: Some(ProcessCapability::Lsp),
            paths: one_path,
            workspace: false,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_MCP_START,
        MethodPolicy {
            capability: Some(ProcessCapability::Mcp),
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_MCP_STOP,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_MCP_RESTART,
        MethodPolicy {
            capability: Some(ProcessCapability::Mcp),
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_MCP_LIST,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_MCP_DESCRIBE,
        MethodPolicy {
            capability: None,
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: true,
        },
    ),
    (
        METHOD_MCP_CALL,
        MethodPolicy {
            capability: Some(ProcessCapability::Mcp),
            paths: no_paths,
            workspace: true,
            mutation: false,
            streaming: true,
        },
    ),
];

/// The policy registered for `method`, if this node dispatches it at all.
pub fn policy_for(method: &str) -> Option<&'static MethodPolicy> {
    POLICIES
        .iter()
        .find_map(|(name, policy)| (*name == method).then_some(policy))
}

/// Decide one request: the capability gate, then the declared grant.
///
/// The order is part of the contract. The capability is checked before any params
/// are decoded, so a call that may not start a process is answered
/// `process_not_granted` even when its params are malformed or its path is out of
/// grant. Then every path the request spells is checked against the roots it
/// declared: an absent `grant_roots` is an empty grant and admits no path, and an
/// explicit empty list means the same thing.
pub fn authorize(request: &Request, deny: &DenyRoots) -> Result<Authorized, ProtocolError> {
    let method = policy_for(&request.method).ok_or_else(|| unknown_method(&request.method))?;
    if let Some(capability) = method.capability {
        require_capability(request, capability)?;
    }
    let scoped = deny.scoped(request.grant_roots.clone().unwrap_or_default());
    // Two table invariants the dispatcher relies on. A mutating method never
    // streams, because a stream cannot own the ordering a mutation needs; and a
    // method that addresses a registered workspace by name carries no
    // workspace-relative path, because that workspace is its context and the
    // path it does carry is node-absolute.
    debug_assert!(
        !(method.mutation && method.streaming),
        "{} mutates and cannot stream",
        request.method
    );
    for path in (method.paths)(request)? {
        debug_assert!(
            !method.workspace || path.workspace.is_none(),
            "{} names its workspace, so its paths are node-absolute",
            request.method
        );
        // A workspace-relative spelling can only be resolved against the
        // registered root, and a bare relative one is invalid at the canonical
        // stage: neither can be compared with a root here. An absolute spelling
        // is checked as written; the handler re-checks the resolved target.
        let raw = Path::new(&path.raw);
        if path.workspace.is_some() || !raw.is_absolute() {
            continue;
        }
        if let Some(roots) = scoped.ungranted(raw) {
            return Err(ungranted(&path.raw, roots));
        }
    }
    Ok(Authorized { policy: scoped })
}

/// Refuse a call that asks this node to start a process it was not granted.
///
/// Path roots describe what a call may touch; they never imply permission to
/// start a shell, language server, or MCP server. The absence of the whole field
/// is an empty capability set, not an unrestricted one.
pub(crate) fn require_capability(
    request: &Request,
    capability: ProcessCapability,
) -> Result<(), ProtocolError> {
    let granted = request.grant_capabilities.as_deref().unwrap_or(&[]);
    if granted.contains(&capability) {
        return Ok(());
    }
    Err(ProtocolError::new(
        ErrorCode::GrantDenied,
        format!(
            "this call was not granted the {} process capability",
            capability.as_str()
        ),
    )
    .with_data(json!({
        "reason": "process_not_granted",
        "capability": capability.as_str(),
        "granted": granted.iter().map(|value| value.as_str()).collect::<Vec<_>>(),
    })))
}

/// `method_unknown` for a request naming a method this node does not dispatch.
pub(crate) fn unknown_method(method: &str) -> ProtocolError {
    ProtocolError::upstream(REASON_METHOD_UNKNOWN, format!("unknown method: {method}"))
}

/// A path spelled outside every granted root, in the same shape the canonical
/// stage reports.
fn ungranted(raw: &str, roots: &[std::path::PathBuf]) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::GrantDenied,
        format!("{raw} is outside every granted root"),
    )
    .with_data(json!({
        "reason": "grant_root",
        "path": raw,
        "roots": roots.iter().map(|root| crate::fs::path::display(root)).collect::<Vec<_>>(),
    }))
}

/// Methods addressed by name alone reach no path through their params.
fn no_paths(_: &Request) -> Result<Vec<PathRef>, ProtocolError> {
    Ok(Vec::new())
}

/// `path` plus the optional workspace it is relative to, shared by every
/// path-addressed method (`fs.*`, `workspace.open`, `search.*`, `lsp.diagnostics`).
#[derive(Deserialize)]
struct PathParams {
    path: String,
    #[serde(default)]
    workspace: Option<String>,
}

fn one_path(request: &Request) -> Result<Vec<PathRef>, ProtocolError> {
    let params: PathParams = crate::exec::decode(request)?;
    Ok(vec![PathRef {
        raw: params.path,
        workspace: params.workspace,
    }])
}

/// `workdir` plus the optional workspace it is relative to, shared by `shell.*`.
#[derive(Deserialize)]
struct WorkdirParams {
    workdir: String,
    #[serde(default)]
    workspace: Option<String>,
}

fn one_workdir(request: &Request) -> Result<Vec<PathRef>, ProtocolError> {
    let params: WorkdirParams = crate::exec::decode(request)?;
    Ok(vec![PathRef {
        raw: params.workdir,
        workspace: params.workspace,
    }])
}

/// One request per method, with params its own payload type accepts, so the
/// table's path extractor can be exercised without a live filesystem.
#[cfg(test)]
pub(crate) fn representative(method: &str) -> Request {
    let params = match method {
        METHOD_NODE_PING | METHOD_WORKSPACE_LIST => json!({}),
        METHOD_FS_STAT | METHOD_FS_READ | METHOD_FS_IMAGE => {
            json!({ "path": "/srv/work/a.ts" })
        }
        METHOD_FS_WRITE | METHOD_FS_EDIT => json!({ "path": "/srv/work/a.ts", "content": "x" }),
        METHOD_FS_DELETE => json!({ "path": "/srv/work/a.ts" }),
        METHOD_SHELL_RUN => json!({
            "shell": "bash",
            "command": "true",
            "workdir": "/srv/work",
            "timeout_ms": 1_000,
        }),
        METHOD_SHELL_START => json!({ "command": "true", "workdir": "/srv/work" }),
        METHOD_JOB_LIST => json!({}),
        METHOD_JOB_GET | METHOD_JOB_KILL => json!({ "job_id": "j1" }),
        METHOD_JOB_OUTPUT => json!({ "job_id": "j1" }),
        METHOD_WORKSPACE_OPEN => json!({ "path": "/srv/work", "name": "proj" }),
        METHOD_WORKSPACE_CLOSE | METHOD_WORKSPACE_RELOAD | METHOD_WORKSPACE_STATUS => {
            json!({ "name": "proj" })
        }
        METHOD_SEARCH_GLOB => {
            json!({ "path": "/srv/work", "pattern": "*.rs", "max_results": 10 })
        }
        METHOD_SEARCH_GREP => {
            json!({ "path": "/srv/work", "pattern": "fn", "max_results": 10 })
        }
        METHOD_LSP_DIAGNOSTICS => json!({ "path": "/srv/work/a.rs" }),
        METHOD_MCP_START | METHOD_MCP_STOP | METHOD_MCP_RESTART | METHOD_MCP_LIST => {
            json!({ "workspace": "proj" })
        }
        METHOD_MCP_DESCRIBE => json!({ "workspace": "proj", "server": "srv", "tool": "t" }),
        METHOD_MCP_CALL => json!({
            "workspace": "proj",
            "server": "srv",
            "tool": "t",
            "arguments": {},
        }),
        other => panic!("no representative request for {other}"),
    };
    Request {
        id: "t".to_string(),
        method: method.to_string(),
        params,
        agent: None,
        session: None,
        grant_roots: Some(vec!["/srv/work".to_string()]),
        grant_capabilities: Some(ProcessCapability::ALL.to_vec()),
        deadline_ms: 5_000,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::{METHODS, REASON_METHOD_UNKNOWN};

    use crate::test_support::temp_dir;

    /// Every method whose params carry a path this stage can check.
    const PATH_BEARING: &[&str] = &[
        METHOD_FS_STAT,
        METHOD_FS_READ,
        METHOD_FS_WRITE,
        METHOD_FS_EDIT,
        METHOD_FS_DELETE,
        METHOD_FS_IMAGE,
        METHOD_SHELL_RUN,
        METHOD_SHELL_START,
        METHOD_WORKSPACE_OPEN,
        METHOD_SEARCH_GLOB,
        METHOD_SEARCH_GREP,
        METHOD_LSP_DIAGNOSTICS,
    ];

    fn path(value: &std::path::Path) -> String {
        value.to_string_lossy().into_owned()
    }

    #[test]
    fn the_policy_table_covers_exactly_the_protocol_methods() {
        let mut policies: Vec<&str> = POLICIES.iter().map(|(method, _)| *method).collect();
        let mut methods: Vec<&str> = METHODS.to_vec();
        policies.sort_unstable();
        methods.sort_unstable();
        assert_eq!(
            policies, methods,
            "POLICIES and METHODS must name the same methods"
        );
        let mut unique = policies.clone();
        unique.dedup();
        assert_eq!(unique, policies, "the policy table names a method once");
    }

    #[test]
    fn every_policy_extracts_paths_for_exactly_the_path_bearing_methods() {
        for (method, policy) in POLICIES {
            let request = representative(method);
            let paths =
                (policy.paths)(&request).unwrap_or_else(|error| panic!("{method}: {error:?}"));
            assert_eq!(
                !paths.is_empty(),
                PATH_BEARING.contains(method),
                "{method} path extraction disagrees with its policy"
            );
        }
    }

    #[test]
    fn an_unregistered_method_is_refused_before_anything_else() {
        let request = Request {
            id: "1".to_string(),
            method: "fs.list".to_string(),
            params: json!({}),
            agent: None,
            session: None,
            grant_roots: None,
            grant_capabilities: None,
            deadline_ms: 5_000,
        };
        let error = authorize(&request, &DenyRoots::default()).expect_err("must be refused");
        assert_eq!(error.code, ErrorCode::UpstreamError);
        assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
    }

    #[test]
    fn the_capability_is_decided_before_any_path() {
        // A shell with no capability and a workdir outside every grant: the
        // capability is the reason, because it is decided first.
        let mut request = representative(METHOD_SHELL_RUN);
        request.grant_capabilities = None;
        request.grant_roots = Some(vec!["/elsewhere".to_string()]);
        let error = authorize(&request, &DenyRoots::default()).expect_err("must be refused");
        assert_eq!(error.code, ErrorCode::GrantDenied);
        assert_eq!(error.reason(), Some("process_not_granted"));

        // The same request with its capability granted fails on the path instead.
        request.grant_capabilities = Some(ProcessCapability::ALL.to_vec());
        let error = authorize(&request, &DenyRoots::default()).expect_err("must be refused");
        assert_eq!(error.code, ErrorCode::GrantDenied);
        assert_eq!(error.reason(), Some("grant_root"));
    }

    #[test]
    fn an_absent_grant_list_is_an_empty_grant() {
        let dir = temp_dir("authorize-empty-grant");
        let file = dir.join("a.ts");
        std::fs::write(&file, "one\n").expect("write");
        let mut request = representative(METHOD_FS_STAT);
        request.params = json!({ "path": path(&file) });

        for grants in [None, Some(Vec::new())] {
            request.grant_roots = grants;
            let error = authorize(&request, &DenyRoots::default()).expect_err("no root granted");
            assert_eq!(error.code, ErrorCode::GrantDenied);
            assert_eq!(error.reason(), Some("grant_root"));
        }

        // A declared root admits its own subtree and nothing beside it.
        request.grant_roots = Some(vec![path(&dir)]);
        let authorized = authorize(&request, &DenyRoots::default()).expect("admitted");
        assert!(authorized.policy.ungranted(&file).is_none());
        assert!(
            authorized
                .policy
                .ungranted(&std::env::temp_dir().join("elsewhere"))
                .is_some()
        );
    }

    #[test]
    fn a_relative_spelling_is_left_to_the_canonical_stage() {
        // Without a workspace a relative path is invalid at the canonical stage
        // (`path_invalid`/`illegal_on_target`), so there is no absolute spelling
        // here to compare with a root: the refusal that follows keeps its code.
        let mut request = representative(METHOD_SHELL_RUN);
        request.params = json!({
            "shell": "bash",
            "command": "true",
            "workdir": "relative/dir",
            "timeout_ms": 1_000,
        });
        authorize(&request, &DenyRoots::default()).expect("left to the canonical stage");
    }

    #[test]
    fn a_workspace_relative_path_is_left_to_the_canonical_stage() {
        // The spelling only means something inside the workspace, which this
        // stage cannot resolve: it is admitted here and re-checked by the handler
        // under the same policy after routing through the workspace root.
        let mut request = representative(METHOD_FS_READ);
        request.params = json!({ "path": "src/a.ts", "workspace": "proj" });
        request.grant_roots = Some(vec!["/srv/work".to_string()]);
        let authorized = authorize(&request, &DenyRoots::default()).expect("admitted");
        assert!(
            authorized
                .policy
                .ungranted(Path::new("/srv/work/src/a.ts"))
                .is_none()
        );
    }

    #[test]
    fn an_absolute_path_outside_the_grant_is_refused_with_the_canonical_shape() {
        let mut request = representative(METHOD_LSP_DIAGNOSTICS);
        request.grant_roots = None;
        let error = authorize(&request, &DenyRoots::default()).expect_err("no root granted");
        assert_eq!(error.code, ErrorCode::GrantDenied);
        let data = error.data.expect("structured data");
        assert_eq!(data["reason"], json!("grant_root"));
        assert_eq!(data["path"], json!("/srv/work/a.rs"));
        assert_eq!(data["roots"], json!(Vec::<String>::new()));

        request.grant_roots = Some(vec!["/srv/work".to_string()]);
        authorize(&request, &DenyRoots::default()).expect("inside the grant");
    }

    #[test]
    fn the_workspace_and_mutation_flags_match_the_contract() {
        for (method, policy) in POLICIES {
            assert_eq!(
                policy.mutation,
                matches!(*method, METHOD_FS_WRITE | METHOD_FS_EDIT | METHOD_FS_DELETE),
                "{method} mutation flag"
            );
            assert_eq!(
                policy.workspace,
                matches!(
                    *method,
                    METHOD_WORKSPACE_OPEN
                        | METHOD_WORKSPACE_CLOSE
                        | METHOD_WORKSPACE_RELOAD
                        | METHOD_WORKSPACE_STATUS
                        | METHOD_MCP_START
                        | METHOD_MCP_STOP
                        | METHOD_MCP_RESTART
                        | METHOD_MCP_LIST
                        | METHOD_MCP_DESCRIBE
                        | METHOD_MCP_CALL
                ),
                "{method} workspace flag"
            );
        }
    }

    #[test]
    fn deny_roots_still_apply_beside_the_grant() {
        let dir = temp_dir("authorize-deny-root");
        let file = dir.join("a.ts");
        std::fs::write(&file, "one\n").expect("write");
        let mut request = representative(METHOD_FS_STAT);
        request.params = json!({ "path": path(&file) });
        request.grant_roots = Some(vec![path(&dir)]);
        let deny = DenyRoots::new([path(&dir)]);
        let authorized = authorize(&request, &deny).expect("admitted by the grant");
        // The grant admits it; the node's own policy is what the handler then
        // applies to the canonical target.
        let root = std::fs::canonicalize(&dir).expect("canonical root");
        assert_eq!(authorized.policy.denied(&file), Some(root));
    }
}
