use super::*;

#[test]
fn an_unknown_workspace_has_no_live_state() {
    let runtime = McpRuntime::new();
    assert_eq!(
        runtime.status("nope", 1, "alpha"),
        WorkspaceStatus::Stopped,
        "a name nobody opened cannot report a running server"
    );
}

#[test]
fn a_status_is_asked_of_one_registration_only() {
    let fixtures = Arc::new(Fixtures::new());
    fixtures.server("alpha", Fixture::default());
    let runtime = fixtures.runtime();
    let (_registry, workspace) = project("mcp-status-generation", &["alpha"]);
    assert_eq!(
        runtime.status(&workspace.name, workspace.registration + 1, "alpha"),
        WorkspaceStatus::Stopped,
        "a later generation has no state of its own yet"
    );
}

#[test]
fn a_selected_servers_are_named_in_configuration_order() {
    let (_registry, workspace) = project("mcp-order", &["beta", "alpha"]);
    let names: Vec<&str> = workspace
        .servers
        .iter()
        .map(|server| server.name.as_str())
        .collect();
    assert_eq!(names, ["alpha", "beta"]);
    let by_name: BTreeMap<&str, &McpServer> = workspace
        .servers
        .iter()
        .map(|server| (server.name.as_str(), server))
        .collect();
    assert_eq!(by_name["alpha"].command, "alpha");
}
