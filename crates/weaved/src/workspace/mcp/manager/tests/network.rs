use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use super::*;
use crate::workspace::mcp::REASON_MCP_LIST_FAILED;

// Use the production connector and an ephemeral loopback listener. The test
// peer owns one HTTP exchange per socket, independent of the SDK's framing.
async fn request(listener: &TcpListener) -> (TcpStream, Value) {
  let (stream, body) = exchange(listener).await;
  if let Some(body) = body {
    return (stream, body);
  }
  // A session client can open an optional server-to-client event stream
  // alongside its first POST. This peer only supports the request channel.
  respond(stream, "405 Method Not Allowed", Value::Null).await;
  let (stream, body) = exchange(listener).await;
  (stream, body.expect("expected a POST after declining GET"))
}

async fn exchange(listener: &TcpListener) -> (TcpStream, Option<Value>) {
  let (stream, _) = listener.accept().await.unwrap();
  let mut reader = BufReader::new(stream);
  let mut line = String::new();
  reader.read_line(&mut line).await.unwrap();
  let get = line.starts_with("GET /private-path ");
  assert!(get || line.starts_with("POST /private-path "));
  let mut size = None;
  let mut authorized = false;
  loop {
    line.clear();
    assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
    if line == "\r\n" {
      break;
    }
    let (name, value) = line.split_once(':').unwrap();
    if name.eq_ignore_ascii_case("content-length") {
      size = Some(value.trim().parse::<usize>().unwrap());
    } else if name.eq_ignore_ascii_case("authorization") {
      authorized = value.trim() == "Bearer test-value";
    }
  }
  assert!(authorized);
  if get {
    return (reader.into_inner(), None);
  }
  let mut body = vec![0; size.unwrap()];
  reader.read_exact(&mut body).await.unwrap();
  (
    reader.into_inner(),
    Some(serde_json::from_slice(&body).unwrap()),
  )
}

async fn respond(mut stream: TcpStream, status: &str, body: Value) {
  let body = body.to_string();
  let response = format!(
    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
    body.len()
  );
  stream.write_all(response.as_bytes()).await.unwrap();
}

async fn remote() -> (McpRuntime, McpWorkspace, TcpListener) {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let url = format!("http://{}/private-path", listener.local_addr().unwrap());
  let (_, workspace) = project_with(
    "mcp-remote",
    json!({
      "remote": {"type":"http", "url":url, "headers":{"Authorization":"Bearer ${TOKEN}"}}
    }),
  );
  let runtime = McpRuntime::with_parts(
    McpRuntime::process_connect(),
    Arc::new(|name| (name == "TOKEN").then(|| "test-value".to_string())),
  );
  (runtime, workspace, listener)
}

#[tokio::test]
async fn stale_stdio_snapshot_cannot_expose_network_errors() {
  let (runtime, current, listener) = remote().await;
  let server = &current.servers[0];
  // The selection predates the reload; the same name now routes to HTTP.
  let mut stale = server.clone();
  stale.transport = crate::workspace::McpTransport::Stdio;
  let peer = tokio::spawn(async move {
    for method in [
      "server/discover",
      "tools/list",
      "tools/call",
      "resources/list",
      "resources/read",
    ] {
      let (stream, request) = request(&listener).await;
      assert_eq!(request["method"], method);
      let mut reply = json!({"jsonrpc":"2.0", "id":request["id"]});
      if method == "server/discover" {
        reply["result"] = json!({
          "resultType":"complete", "supportedVersions":["2026-07-28"],
          "capabilities":{"tools":{},"resources":{}}, "ttlMs":0, "cacheScope":"private"
        });
      } else {
        reply["error"] =
          json!({"code":-32602, "message":"Bearer test-value", "data":"private-path"});
      }
      respond(stream, "200 OK", reply).await;
    }
  });
  let sanitized = |error: ProtocolError| {
    let wire = serde_json::to_string(&error).unwrap();
    assert!(wire.contains("-32602"));
    assert!(!wire.contains("test-value") && !wire.contains("private-path"));
  };
  tokio::time::timeout(Duration::from_secs(5), async {
    let states = runtime.start(&current, &[server]).await.unwrap();
    assert_eq!(states, vec![state("remote", WorkspaceStatus::Running)]);
    sanitized(runtime.list(&current, &[&stale], None).await.unwrap_err());
    sanitized(
      runtime
        .call(&current, &stale, "refuse", arguments(&[]))
        .await
        .unwrap_err(),
    );
    let (mut listed, page) = runtime.resources(&current, &[&stale], None).await.unwrap();
    sanitized(listed.remove(0).error.unwrap());
    assert!(!page.text.contains("test-value"));
    sanitized(
      runtime
        .resource(&current, &stale, "demo://text", None, false)
        .await
        .unwrap_err(),
    );
    runtime.stop(&current, &[server]).await.unwrap();
    peer.await.unwrap();
  })
  .await
  .expect("network rejection exchange timed out");
}

#[tokio::test]
async fn modern_http_keeps_native_frames_and_invalidates_the_catalog_on_stop() {
  let (runtime, workspace, listener) = remote().await;
  let server = &workspace.servers[0];
  let peer = tokio::spawn(async move {
    let mut refuse_first_list = true;
    for method in [
      "server/discover",
      "tools/list",
      "tools/list",
      "tools/call",
      "resources/list",
      "resources/templates/list",
      "resources/read",
      "tools/call",
    ] {
      let (stream, request) = request(&listener).await;
      assert_eq!(request["method"], method);
      assert!(request["params"]["_meta"].is_object());
      let mut reply = json!({"jsonrpc":"2.0", "id":request["id"]});
      if (method == "tools/list" && std::mem::take(&mut refuse_first_list))
        || request["params"]["name"] == "refuse"
      {
        reply["error"] =
          json!({"code":-32602, "message":"Bearer test-value", "data":"private-path"});
      } else {
        reply["result"] = match method {
          "server/discover" => json!({
            "resultType":"complete", "supportedVersions":["2026-07-28"],
            "capabilities":{"tools":{},"resources":{}}, "ttlMs":0, "cacheScope":"private"
          }),
          "tools/list" => {
            json!({"tools":[{"name":"echo", "inputSchema":{"type":"object"}, "x-native":{"keep":true}}]})
          }
          "tools/call" => json!({"content":[], "structuredContent":{"ok":true}, "x-native":17}),
          "resources/list" => json!({"resources":[{"name":"text", "uri":"demo://text"}]}),
          "resources/templates/list" => json!({"resourceTemplates":[]}),
          "resources/read" => json!({"contents":[{"uri":"demo://text", "text":"first\nsecond"}]}),
          _ => unreachable!(),
        };
      }
      respond(stream, "200 OK", reply).await;
    }
  });
  tokio::time::timeout(Duration::from_secs(5), async {
    for _ in 0..2 {
      let states = runtime.start(&workspace, &[server]).await.unwrap();
      assert_eq!(states, vec![state("remote", WorkspaceStatus::Running)]);
    }
    let error = runtime
      .describe(&workspace, server, "echo", None)
      .await
      .expect_err("the upstream refused the cold catalog walk");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    assert_eq!(error.reason(), Some(REASON_MCP_LIST_FAILED));
    assert_eq!(
      error.data.as_ref().unwrap()["upstream"],
      json!({"code": -32602})
    );
    let wire = serde_json::to_string(&error).unwrap();
    assert!(!wire.contains("test-value") && !wire.contains("private-path"));

    let description = runtime
      .describe(&workspace, server, "echo", None)
      .await
      .expect("a second describe can enumerate after the failed walk");
    assert_eq!(description.tool["x-native"]["keep"], true);
    let answer = runtime
      .call(&workspace, server, "echo", arguments(&[]))
      .await
      .unwrap();
    assert_eq!(answer.result["x-native"], 17);
    assert_eq!(answer.result["structuredContent"]["ok"], true);
    let (listed, _) = runtime
      .resources(&workspace, &[server], None)
      .await
      .unwrap();
    assert_eq!(listed[0].resources[0]["uri"], "demo://text");
    let answer = runtime
      .resource(
        &workspace,
        server,
        "demo://text",
        Some(&["2-2".to_string()]),
        false,
      )
      .await
      .unwrap();
    assert!(answer.result.page.text.contains("second"));
    assert!(!answer.result.page.text.contains("first"));
    let Err(error) = runtime
      .call(&workspace, server, "refuse", arguments(&[]))
      .await
    else {
      panic!("expected rejection")
    };
    let wire = serde_json::to_string(&error).unwrap();
    assert!(wire.contains("-32602"));
    assert!(!wire.contains("test-value") && !wire.contains("private-path"));
    let states = runtime.stop(&workspace, &[server]).await.unwrap();
    assert_eq!(states, vec![state("remote", WorkspaceStatus::Stopped)]);
    let error = runtime
      .describe(&workspace, server, "echo", None)
      .await
      .expect_err("a stopped server cannot describe a tool");
    assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));
    peer.await.unwrap();
  })
  .await
  .expect("network exchange timed out");
}

#[tokio::test]
async fn node_http_negotiates_initialize_and_a_bad_config_does_not_replace_it() {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let path = crate::test_support::temp_dir("mcp-node-legacy").join("weaved.toml");
  let url = format!("http://{}/private-path", listener.local_addr().unwrap());
  let config = format!(
    r#"[mcp.servers.remote]
type = "http"
url = "{url}"
[mcp.servers.remote.headers]
Authorization = "Bearer ${{TOKEN}}"
"#
  );
  std::fs::write(&path, &config).unwrap();
  let servers = crate::config::Config::node_mcp_from_file(&path).unwrap();
  let registry = crate::workspace::Registry::with_node_mcp(
    crate::config::EnvironmentConfig::default(),
    Some(path.clone()),
    servers,
  );
  let scope = registry.node_mcp();
  let runtime = McpRuntime::with_parts(
    McpRuntime::process_connect(),
    Arc::new(|name| (name == "TOKEN").then(|| "test-value".to_string())),
  );
  let peer = tokio::spawn(async move {
    for method in [
      "server/discover",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ] {
      let (stream, message) = request(&listener).await;
      assert_eq!(message["method"], method);
      let mut reply = json!({"jsonrpc":"2.0", "id":message["id"]});
      match method {
        "server/discover" => reply["error"] = json!({"code":-32601, "message":"method not found"}),
        "initialize" => {
          assert_eq!(message["params"]["protocolVersion"], "2025-11-25");
          reply["result"] = json!({"protocolVersion":"2025-11-25", "capabilities":{"tools":{}}, "serverInfo":{"name":"fixture","version":"1"}});
        }
        "notifications/initialized" => {
          respond(stream, "202 Accepted", Value::Null).await;
          continue;
        }
        "tools/list" => {
          reply["result"] = json!({"tools":[{"name":"echo", "inputSchema":{"type":"object"}}]})
        }
        _ => unreachable!(),
      }
      respond(stream, "200 OK", reply).await;
    }
  });
  let server = &scope.servers[0];
  let states = runtime.start(&scope, &[server]).await.unwrap();
  assert_eq!(states, vec![state("remote", WorkspaceStatus::Running)]);
  std::fs::write(&path, config.replace(&url, "invalid")).unwrap();
  assert!(registry.prepare_node_mcp_reload().is_err());
  assert_eq!(registry.node_mcp().servers, scope.servers);
  let (tools, _) = runtime.list(&scope, &[server], None).await.unwrap();
  assert_eq!(tools[0].tools[0].name, "echo");
  runtime.stop(&scope, &[server]).await.unwrap();
  peer.await.unwrap();
}

#[tokio::test]
async fn initialized_must_be_accepted_before_reporting_running() {
  for (legacy, rejection) in [
    (false, Some("401 Unauthorized")),
    (true, Some("403 Forbidden")),
    (false, None),
  ] {
    let (runtime, mut workspace, listener) = remote().await;
    let crate::workspace::McpTransport::Network(endpoint) = &mut workspace.servers[0].transport
    else {
      unreachable!()
    };
    Arc::make_mut(endpoint).legacy_sse = legacy;
    let servers = [&workspace.servers[0]];
    let start = runtime.start(&workspace, &servers);
    tokio::pin!(start);
    let handshake = async {
      let mut events = if legacy {
        let (mut stream, body) = exchange(&listener).await;
        assert!(body.is_none());
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /private-path\n\n").await.unwrap();
        Some(stream)
      } else {
        let (stream, probe) = request(&listener).await;
        assert_eq!(probe["method"], "server/discover");
        respond(stream, "200 OK", json!({"jsonrpc":"2.0", "id":probe["id"], "error":{"code":-32601,"message":"method not found"}})).await;
        None
      };
      let (stream, init) = request(&listener).await;
      assert_eq!(init["method"], "initialize");
      let reply = json!({"jsonrpc":"2.0", "id":init["id"], "result":{
        "protocolVersion":init["params"]["protocolVersion"], "capabilities":{}, "serverInfo":{"name":"test","version":"1"}
      }});
      if let Some(events) = &mut events {
        respond(stream, "202 Accepted", Value::Null).await;
        events
          .write_all(format!("event: message\ndata: {reply}\n\n").as_bytes())
          .await
          .unwrap();
      } else {
        respond(stream, "200 OK", reply).await;
      }
      let (notification, message) = request(&listener).await;
      assert_eq!(message["method"], "notifications/initialized");
      (notification, events)
    };
    let (notification, _events) = tokio::select! {
      result = &mut start => panic!("premature startup: {result:?}"),
      ready = tokio::time::timeout(Duration::from_secs(4), handshake) => ready.expect("initialized POST"),
    };
    if let Some(status) = rejection {
      respond(notification, status, json!({"message":"Bearer test-value"})).await;
    } else {
      // Advance only after the request is parked at the peer; no real wait.
      tokio::time::pause();
      tokio::time::advance(Duration::from_secs(10)).await;
    }
    let states = start.await.unwrap();
    assert_eq!(states[0].status, WorkspaceStatus::Degraded);
    let error = states[0].error.as_ref().unwrap();
    if let Some(status) = rejection {
      assert!(error.message.contains(&status[..3]), "{error:?}");
    } else {
      assert_eq!(error.code.as_str(), "timeout");
    }
    let wire = serde_json::to_string(&states).unwrap();
    assert!(!wire.contains("test-value") && !wire.contains("private-path"));
  }
}

#[tokio::test]
async fn authentication_failures_are_degraded_and_never_echo_endpoint_or_body() {
  let (runtime, workspace, listener) = remote().await;
  let peer = tokio::spawn(async move {
    let (stream, request) = request(&listener).await;
    assert_eq!(request["method"], "server/discover");
    respond(
      stream,
      "401 Unauthorized",
      json!({"message":"Bearer test-value"}),
    )
    .await;
  });
  let states = runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .unwrap();
  peer.await.unwrap();
  assert_eq!(states[0].status, WorkspaceStatus::Degraded);
  let error = states[0].error.as_ref().unwrap();
  assert!(error.message.contains("401"));
  let wire = serde_json::to_string(&states).unwrap();
  assert!(!wire.contains("test-value") && !wire.contains("private-path"));
}
