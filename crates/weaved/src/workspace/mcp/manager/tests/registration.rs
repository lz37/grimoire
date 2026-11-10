use super::*;

#[tokio::test]
async fn a_close_ends_the_registration_it_was_about() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (registry, workspace) = project("mcp-close", &["alpha"]);
    harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);

    let closed = registry
        .close(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("close");
    assert_eq!(closed.id, workspace.registration);
    harness.runtime.closed(&workspace.name, closed.id);

    eventually("the closed registration to end its server", || {
        handle.open() == 0
    })
    .await;
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped
    );
}

#[tokio::test]
async fn a_stale_close_leaves_a_newer_registration_running() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (registry, workspace) = project("mcp-stale-close", &["alpha"]);
    harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start the first generation");
    let closed = registry
        .close(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("close");

    let reopened = registry
        .open(&WorkspaceOpenParams {
            path: workspace.root.to_string_lossy().into_owned(),
            name: Some(workspace.name.clone()),
            direnv: None,
            timeout_ms: None,
        })
        .expect("reopen the same root under the same name");
    let current = registry.mcp(&reopened.name).expect("mcp selection");
    assert_ne!(current.registration, workspace.registration);
    harness
        .runtime
        .start(&current, &[&current.servers[0]])
        .await
        .expect("start the new generation");
    assert_eq!(handle.initializes(), 2);
    eventually("the replaced generation to end", || handle.open() == 1).await;

    // The close of the first generation reaches the runtime only now, after the
    // same name was reopened and restarted.
    harness.runtime.closed(&workspace.name, closed.id);
    assert_eq!(
        harness
            .runtime
            .status(&current.name, current.registration, "alpha"),
        WorkspaceStatus::Running,
        "a stale close must not end the newer registration's server"
    );
    assert_eq!(handle.open(), 1, "the newer server is still connected");
}

#[tokio::test]
async fn a_reload_ends_the_servers_of_the_generation_it_replaced() {
    let harness = Harness::new();
    let handle = harness.server("alpha", Fixture::default());
    let (registry, workspace) = project("mcp-reload-generation", &["alpha"]);
    harness
        .runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);

    let reloaded = registry
        .reload(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("reload");
    assert_ne!(reloaded.id, workspace.registration);

    harness.runtime.reloaded(&workspace.name, reloaded.id);
    eventually("the replaced generation to end", || handle.open() == 0).await;
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, reloaded.id, "alpha"),
        WorkspaceStatus::Stopped
    );
    assert_eq!(
        harness
            .runtime
            .status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped,
        "the old generation no longer describes the workspace"
    );

    let current = registry.mcp(&workspace.name).expect("mcp selection");
    harness
        .runtime
        .start(&current, &[&current.servers[0]])
        .await
        .expect("start after the reload");
    assert_eq!(handle.initializes(), 2);
}

#[tokio::test]
async fn a_start_in_flight_when_the_workspace_closes_is_abandoned() {
    let harness = Harness::new();
    let handle = harness.server(
        "alpha",
        Fixture::default().slow_initialize(Duration::from_millis(300)),
    );
    let (registry, workspace) = project("mcp-close-race", &["alpha"]);
    let runtime = Arc::clone(&harness.runtime);
    let server = workspace.servers[0].clone();

    let starting = {
        let runtime = Arc::clone(&runtime);
        let workspace = workspace.clone();
        let server = server.clone();
        tokio::spawn(async move { runtime.start(&workspace, &[&server]).await })
    };
    eventually("the handshake to begin", || handle.initializes() == 1).await;

    let closed = registry
        .close(&WorkspaceNameParams {
            name: workspace.name.clone(),
        })
        .expect("close");
    runtime.closed(&workspace.name, closed.id);

    let error = starting
        .await
        .expect("the start task")
        .expect_err("a start that outlived its workspace must not answer running");
    assert_eq!(error.code.as_str(), "ws_unknown");
    assert_eq!(error.reason(), Some(REASON_STALE_REGISTRATION));
    assert_eq!(
        runtime.status(&workspace.name, workspace.registration, "alpha"),
        WorkspaceStatus::Stopped,
        "an abandoned start installs nothing"
    );
    eventually("the abandoned handshake to end", || handle.open() == 0).await;

    // The same snapshot cannot bring the generation back afterwards either.
    let error = runtime
        .start(&workspace, &[&server])
        .await
        .expect_err("an ended generation stays ended");
    assert_eq!(error.reason(), Some(REASON_STALE_REGISTRATION));
    assert_eq!(
        handle.initializes(),
        1,
        "no second process may start for an ended generation"
    );
}

#[tokio::test]
async fn dropping_the_runtime_closes_every_running_server() {
    let fixtures = Arc::new(Fixtures::new());
    let handle = fixtures.server("alpha", Fixture::default());
    let runtime = fixtures.runtime();
    let (_registry, workspace) = project("mcp-drop", &["alpha"]);
    runtime
        .start(&workspace, &[&workspace.servers[0]])
        .await
        .expect("start");
    assert_eq!(handle.open(), 1);

    drop(runtime);
    eventually("the dropped runtime to end its child", || {
        handle.open() == 0
    })
    .await;
}
