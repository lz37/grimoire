use super::*;

/// The registry lives in the backend, not in a link: a second request on the
/// same backend still sees a workspace opened by the first (that is what a
/// reconnect is), and a rebuilt backend starts empty (that is a restart).
#[test]
fn a_workspace_outlives_the_link_but_not_the_backend() {
    let dir = temp_dir("exec-workspaces");
    let canonical = std::fs::canonicalize(&dir).expect("canonical temp dir");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));

    let opened = backend.execute(
        &request(
            "o1",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "path": dir.to_string_lossy() }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    );
    let Terminal::Ok(result) = opened else {
        panic!("opening the temp directory must succeed: {opened:?}");
    };
    let info: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
    assert_eq!(info.path, canonical.to_string_lossy().into_owned());

    let Terminal::Ok(result) = backend.execute(
        &request("l1", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
        &crate::observe::Watch::default(),
    ) else {
        panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert_eq!(listed.workspaces, vec![info]);

    let rebuilt = NodeBackend::new(Arc::new(Shells::detect()));
    let Terminal::Ok(result) = rebuilt.execute(
        &request("l2", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
        &crate::observe::Watch::default(),
    ) else {
        panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert!(
        listed.workspaces.is_empty(),
        "a new backend is a new process and knows no workspace"
    );
}
