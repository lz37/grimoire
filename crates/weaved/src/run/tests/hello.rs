use sigil_protocol::frame::ResultRetention;

use super::*;

/// `hello` must describe what this node really answers.
#[tokio::test]
async fn hello_advertises_the_shells_and_capabilities_that_exist() {
  let (listener, address) = bind().await;

  let server = tokio::spawn(async move {
    let (stream, _) = listener.accept().await.expect("connection");
    let mut socket = accept_async(stream).await.expect("websocket handshake");
    let WeavedToSigil::Hello(hello) = next_frame(&mut socket).await else {
      panic!("hello must be the first frame");
    };
    for capability in [
      "fs",
      "image",
      "job",
      "lsp",
      "search",
      "shell",
      sigil_protocol::rpc::reload::CAPABILITY_SCOPED_RELOAD,
      sigil_protocol::rpc::shell::CAPABILITY_SHELL_RESULT_RECOVERY,
      "workspace",
    ] {
      assert!(
        hello
          .capabilities
          .iter()
          .any(|candidate| candidate == capability),
        "{capability} must be advertised: {:?}",
        hello.capabilities
      );
    }
    assert!(
      !hello
        .capabilities
        .iter()
        .any(|capability| capability == "node.ping"),
      "node.ping is baseline behavior, not a capability"
    );
    assert_eq!(
      hello.shells.keys().collect::<Vec<_>>(),
      ["bash", "cmd", "fish", "pwsh", "sh", "zsh"],
      "every shell family is always described"
    );
    #[cfg(unix)]
    {
      assert!(hello.shells["bash"].available);
      assert!(hello.shells["bash"].path.is_some());
      assert!(!hello.shells["pwsh"].available);
      assert!(hello.shells["pwsh"].path.is_none());
    }
    socket
      .close(Some(CloseFrame {
        code: CloseCode::from(CLOSE_REPLACED),
        reason: "done".into(),
      }))
      .await
      .expect("close sent");
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// The existing result-store retention settings travel in `hello`, so sigil
/// mirrors the node's own policy without an operator setting of its own.
#[tokio::test]
async fn hello_advertises_the_configured_result_retention() {
  let (listener, address) = bind().await;
  let mut config = config_for(address);
  let workdir =
    std::fs::canonicalize(crate::test_support::temp_dir("hello-default-workdir")).unwrap();
  let workdir = crate::fs::path::display(&workdir);
  config.shells.default_workdir = Some(workdir.clone());
  config.global_shell = false;
  let limits = config.streams.limits();
  config.streams.idle_ttl_ms = Some(7_000);
  config.streams.max_lifetime_ms = Some(90_000);

  let server = tokio::spawn(async move {
    let (stream, _) = listener.accept().await.expect("connection");
    let mut socket = accept_async(stream).await.expect("websocket handshake");
    let WeavedToSigil::Hello(hello) = next_frame(&mut socket).await else {
      panic!("hello must be the first frame");
    };
    assert_eq!(hello.default_workdir.as_deref(), Some(workdir.as_str()));
    let shell = hello
      .shell_limits
      .expect("the node reports its actual Shell policy");
    assert!(!shell.node_scope_enabled);
    assert_eq!(shell.default_shell, crate::shell::platform_default());
    assert_eq!(shell.max_output_bytes, limits.retain - 1);
    assert_eq!(shell.output_ceiling_bytes, limits.discard);
    assert_eq!(
      hello.result_retention,
      Some(ResultRetention {
        store_id: None,
        idle_ttl_ms: 7_000,
        max_lifetime_ms: 90_000,
      })
    );
    socket
      .close(Some(CloseFrame {
        code: CloseCode::from(CLOSE_REPLACED),
        reason: "done".into(),
      }))
      .await
      .expect("close sent");
  });

  let end = drive(&config).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
