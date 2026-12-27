use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::net::{TcpListener, TcpStream};

use super::*;

struct Request {
  method: String,
  target: String,
  headers: BTreeMap<String, String>,
  body: Vec<u8>,
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
  haystack
    .windows(needle.len())
    .position(|window| window == needle)
}

async fn read_request(stream: &mut TcpStream) -> Option<Request> {
  let mut buffer = Vec::new();
  let mut temp = [0u8; 4096];
  let header_end;
  loop {
    let read = stream.read(&mut temp).await.ok()?;
    if read == 0 {
      return None;
    }
    buffer.extend_from_slice(&temp[..read]);
    if let Some(position) = find_bytes(&buffer, b"\r\n\r\n") {
      header_end = position + 4;
      break;
    }
    if buffer.len() > 64 * 1024 {
      return None;
    }
  }
  let head = String::from_utf8_lossy(&buffer[..header_end - 4]);
  let mut lines = head.split("\r\n");
  let request_line = lines.next()?;
  let mut parts = request_line.split_whitespace();
  let method = parts.next()?.to_string();
  let target = parts.next()?.to_string();
  let mut headers = BTreeMap::new();
  for line in lines {
    if let Some((name, value)) = line.split_once(':') {
      headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
    }
  }
  let content_length: usize = headers
    .get("content-length")
    .and_then(|value| value.parse().ok())
    .unwrap_or(0);
  let mut body = buffer[header_end..].to_vec();
  while body.len() < content_length {
    let read = stream.read(&mut temp).await.ok()?;
    if read == 0 {
      break;
    }
    body.extend_from_slice(&temp[..read]);
  }
  body.truncate(content_length);
  Some(Request {
    method,
    target,
    headers,
    body,
  })
}

async fn respond_json(
  stream: &mut TcpStream,
  status: &str,
  extra_headers: &[(&str, &str)],
  body: &str,
) {
  let mut response = format!(
    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
    body.len()
  );
  for (name, value) in extra_headers {
    response.push_str(&format!("{name}: {value}\r\n"));
  }
  response.push_str("\r\n");
  response.push_str(body);
  let _ = stream.write_all(response.as_bytes()).await;
  let _ = stream.shutdown().await;
}

async fn respond_status(stream: &mut TcpStream, status: &str) {
  let response = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  let _ = stream.write_all(response.as_bytes()).await;
  let _ = stream.shutdown().await;
}

async fn respond_redirect(stream: &mut TcpStream, location: &str) {
  let response = format!(
    "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
  );
  let _ = stream.write_all(response.as_bytes()).await;
  let _ = stream.shutdown().await;
}

async fn spawn_server<F, Fut>(handler: F) -> (u16, tokio::task::JoinHandle<()>)
where
  F: Fn(Request, TcpStream) -> Fut + Send + Sync + 'static,
  Fut: Future<Output = ()> + Send + 'static,
{
  let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
  let port = listener.local_addr().expect("address").port();
  let handler = Arc::new(handler);
  let handle = tokio::spawn(async move {
    loop {
      let Ok((mut stream, _)) = listener.accept().await else {
        break;
      };
      let handler = Arc::clone(&handler);
      tokio::spawn(async move {
        if let Some(request) = read_request(&mut stream).await {
          handler(request, stream).await;
        }
      });
    }
  });
  (port, handle)
}

fn endpoint(port: u16, legacy_sse: bool) -> Endpoint {
  Endpoint {
    url: Url::parse(&format!("http://127.0.0.1:{port}/mcp")).expect("local URL"),
    headers: BTreeMap::new(),
    legacy_sse,
    allow_insecure_http: false,
  }
}

#[test]
fn validation_rejects_unsafe_endpoints_and_redacts_debug() {
  let url = Url::parse("https://example.com/mcp?token=secret-query").expect("URL");
  let mut headers = BTreeMap::new();
  headers.insert(
    "Authorization".to_string(),
    "Bearer secret-token".to_string(),
  );
  let endpoint = Endpoint {
    url: url.clone(),
    headers: headers.clone(),
    legacy_sse: false,
    allow_insecure_http: false,
  };
  assert!(endpoint.validate().is_ok());
  let debug = format!("{endpoint:?}");
  assert!(!debug.contains("secret-token"));
  assert!(!debug.contains("secret-query"));
  assert!(!debug.contains("example.com/mcp"));

  let with_user = Url::parse("https://user:pass@example.com/mcp").expect("URL");
  assert!(
    Endpoint {
      url: with_user,
      headers: BTreeMap::new(),
      legacy_sse: false,
      allow_insecure_http: false,
    }
    .validate()
    .is_err()
  );

  let public = Url::parse("http://8.8.8.8/mcp").expect("URL");
  assert!(
    Endpoint {
      url: public,
      headers: BTreeMap::new(),
      legacy_sse: false,
      allow_insecure_http: true,
    }
    .validate()
    .is_err()
  );

  let private = Url::parse("http://10.0.0.5/mcp").expect("URL");
  assert!(
    Endpoint {
      url: private.clone(),
      headers: BTreeMap::new(),
      legacy_sse: false,
      allow_insecure_http: true,
    }
    .validate()
    .is_ok()
  );
  assert!(
    Endpoint {
      url: private,
      headers,
      legacy_sse: false,
      allow_insecure_http: true,
    }
    .validate()
    .is_err()
  );

  let loopback = Url::parse("http://127.0.0.1:9/mcp").expect("URL");
  let mut loopback_headers = BTreeMap::new();
  loopback_headers.insert("Authorization".to_string(), "Bearer x".to_string());
  assert!(
    Endpoint {
      url: loopback,
      headers: loopback_headers,
      legacy_sse: false,
      allow_insecure_http: false,
    }
    .validate()
    .is_ok()
  );

  let mut reserved = BTreeMap::new();
  reserved.insert("Content-Type".to_string(), "text/plain".to_string());
  assert!(
    Endpoint {
      url: url.clone(),
      headers: reserved,
      legacy_sse: false,
      allow_insecure_http: false,
    }
    .validate()
    .is_err()
  );

  let mut crlf = BTreeMap::new();
  crlf.insert("X-Test".to_string(), "a\r\nb".to_string());
  assert!(
    Endpoint {
      url: url.clone(),
      headers: crlf,
      legacy_sse: false,
      allow_insecure_http: false,
    }
    .validate()
    .is_err()
  );

  let mut intranet = endpoint;
  intranet.url = Url::parse("http://192.168.1.1/mcp").expect("URL");
  intranet.allow_insecure_http = true;
  intranet
    .headers
    .insert("X-Extra".into(), "${MCP_TOKEN}".into());
  assert!(intranet.validate().is_err());
}

#[test]
fn legacy_endpoint_resolution_requires_same_origin() {
  let base = Url::parse("http://127.0.0.1:1234/sse").expect("URL");
  let resolved = resolve_legacy_endpoint(&base, b"/messages?session=abc").expect("relative");
  assert_eq!(
    resolved.as_str(),
    "http://127.0.0.1:1234/messages?session=abc"
  );
  assert!(resolve_legacy_endpoint(&base, b"http://127.0.0.1:9999/messages").is_err());
  assert!(resolve_legacy_endpoint(&base, b"https://127.0.0.1:1234/messages").is_err());
  assert!(resolve_legacy_endpoint(&base, b"http://user:pass@127.0.0.1:1234/messages").is_err());
}

#[tokio::test]
async fn stateless_http_mirrors_request_metadata_without_altering_the_body() {
  let (tx, mut recorded) = mpsc::channel(2);
  let (port, server) = spawn_server(move |request, mut stream| {
    let tx = tx.clone();
    async move {
      tx.send(request).await.expect("capture");
      respond_json(
        &mut stream,
        "200 OK",
        &[],
        r#"{"jsonrpc":"2.0","id":9,"result":{"extension":true}}"#,
      )
      .await;
    }
  })
  .await;
  let (pipe, stopped) = connect(&endpoint(port, false)).await.expect("connect");
  let mut pipe = BufReader::new(pipe);
  let body = r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"a b","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}"#;
  pipe
    .write_all(format!("{body}\n").as_bytes())
    .await
    .expect("request");
  let mut answer = String::new();
  tokio::time::timeout(Duration::from_secs(5), pipe.read_line(&mut answer))
    .await
    .expect("deadline")
    .expect("answer");
  assert!(answer.contains(r#""extension":true"#));
  let req = recorded.recv().await.expect("POST");
  assert_eq!(req.body, body.as_bytes());
  assert_eq!(req.headers["mcp-method"], "tools/call");
  assert_eq!(req.headers["mcp-name"], "a b");
  assert_eq!(req.headers[VERSION], "2026-07-28");
  assert!(!req.headers.contains_key(SESSION));
  drop(pipe);
  stopped.into_task().await.expect("stateless shutdown");
  assert!(recorded.try_recv().is_err(), "no session to delete");
  server.abort();
}

#[tokio::test]
async fn discovery_auth_refusal_does_not_expose_the_body_or_allow_fallback() {
  let (port, server) = spawn_server(|_, mut stream| async move {
    respond_json(&mut stream, "401 Unauthorized", &[], "sensitive response").await;
  })
  .await;
  let (mut pipe, _stopped) = connect(&endpoint(port, false)).await.expect("connect");
  pipe
    .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"server/discover\"}\n")
    .await
    .expect("probe");
  let mut answer = String::new();
  tokio::time::timeout(Duration::from_secs(5), pipe.read_to_string(&mut answer))
    .await
    .expect("closed transport")
    .expect("answer");
  let frame: Value = serde_json::from_str(&answer).expect("error response");
  assert_eq!(frame["error"]["data"]["http_status"], 401);
  assert!(!answer.contains("sensitive"));
  server.abort();
}

#[tokio::test]
async fn shutdown_releases_only_a_negotiated_session_with_its_own_credentials() {
  let (tx, mut requests) = mpsc::channel(4);
  let (port, server) = spawn_server(move |request, mut stream| {
    let tx = tx.clone();
    async move {
      let post = request.method == "POST";
      tx.send(request).await.expect("capture request");
      if post {
        respond_json(
          &mut stream,
          "200 OK",
          &[(SESSION, "scoped-session")],
          r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25"}}"#,
        )
        .await;
      } else {
        respond_status(&mut stream, "204 No Content").await;
      }
    }
  })
  .await;
  let mut endpoint = endpoint(port, false);
  endpoint
    .headers
    .insert("Authorization".into(), "Bearer local-test".into());
  let (pipe, stopped) = connect(&endpoint).await.expect("connect");
  let mut pipe = BufReader::new(pipe);
  pipe
    .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n")
    .await
    .expect("initialize");
  let mut answer = String::new();
  tokio::time::timeout(Duration::from_secs(5), pipe.read_line(&mut answer))
    .await
    .expect("deadline")
    .expect("answer");
  drop(pipe);
  tokio::time::timeout(Duration::from_secs(3), stopped.into_task())
    .await
    .expect("bounded shutdown")
    .expect("bridge");
  assert_eq!(requests.try_recv().expect("initialize").method, "POST");
  let release = requests
    .try_recv()
    .expect("DELETE completed before bridge exit");
  assert_eq!(release.method, "DELETE");
  assert_eq!(release.target, "/mcp");
  assert_eq!(release.headers[SESSION], "scoped-session");
  assert_eq!(release.headers[VERSION], "2025-11-25");
  assert_eq!(release.headers["authorization"], "Bearer local-test");
  assert!(!release.headers.contains_key("mcp-method"));
  assert!(!release.headers.contains_key("mcp-name"));
  assert!(release.body.is_empty());
  assert!(
    requests.try_recv().is_err(),
    "no replay or duplicate release"
  );
  server.abort();
}

#[tokio::test]
async fn initialized_http_delivers_json_and_sse_with_session_headers() {
  let received = Arc::new(Mutex::new(Vec::<Request>::new()));
  let server_received = Arc::clone(&received);
  let (port, server) = spawn_server(move |request, mut stream| {
    let server_received = Arc::clone(&server_received);
    async move {
      if request.method == "GET" {
        respond_status(&mut stream, "405 Method Not Allowed").await;
        return;
      }
      let body_text = String::from_utf8_lossy(&request.body).to_string();
      server_received
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(request);
      if body_text.contains("\"method\":\"initialize\"") {
        respond_json(
          &mut stream,
          "200 OK",
          &[("Mcp-Session-Id", "session-1")],
          r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"test","version":"1"},"raw":{"keep":true}}}"#,
        )
        .await;
      } else if body_text.contains("\"method\":\"tools/list\"") {
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n: keepalive\r\n\r\nid: 1\ndata:\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\ndata: \"result\":{\"tools\":[{\"name\":\"x\"}]}}\n\n").await;
      } else {
        respond_status(&mut stream, "202 Accepted").await;
      }
    }
  })
  .await;

  let (pipe, _stopped) = connect(&endpoint(port, false)).await.expect("connect");
  let (reader, mut writer) = tokio::io::split(pipe);
  let mut reader = BufReader::new(reader);
  let initialize =
    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#;
  writer
    .write_all(format!("{initialize}\n").as_bytes())
    .await
    .expect("write initialize");
  writer.flush().await.expect("flush");
  let mut first = String::new();
  tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut first))
    .await
    .expect("initialize timeout")
    .expect("read initialize");
  assert_eq!(
    first,
    "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"test\",\"version\":\"1\"},\"raw\":{\"keep\":true}}}\n"
  );

  writer
    .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
    .await
    .expect("initialized");
  let list = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#;
  writer
    .write_all(format!("{list}\n").as_bytes())
    .await
    .expect("write list");
  writer.flush().await.expect("flush");
  let mut second = String::new();
  tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut second))
    .await
    .expect("list timeout")
    .expect("read list");
  assert_eq!(
    second,
    "{\"jsonrpc\":\"2.0\",\"id\":2, \"result\":{\"tools\":[{\"name\":\"x\"}]}}\n"
  );

  let recorded = received
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner());
  let list_request = recorded
    .iter()
    .find(|request| String::from_utf8_lossy(&request.body).contains("\"method\":\"tools/list\""))
    .expect("list request recorded");
  assert_eq!(
    list_request
      .headers
      .get("mcp-session-id")
      .map(String::as_str),
    Some("session-1")
  );
  assert_eq!(
    list_request
      .headers
      .get("mcp-protocol-version")
      .map(String::as_str),
    Some("2025-06-18")
  );
  server.abort();
}

#[tokio::test]
async fn cancellation_at_capacity_preserves_other_exchanges_and_reuses_the_slot() {
  let (tx, mut incoming) = mpsc::channel(MAX_EXCHANGES + 1);
  let (port, server) = spawn_server(move |request, stream| {
    let tx = tx.clone();
    async move {
      let rpc: Value = serde_json::from_slice(&request.body).unwrap();
      let _ = tx.send((rpc["id"].as_u64().unwrap(), stream)).await;
    }
  })
  .await;
  tokio::time::timeout(Duration::from_secs(5), async {
    let (pipe, bridge) = connect(&endpoint(port, false)).await.unwrap();
    let mut pipe = BufReader::new(pipe);
    let call = |id| format!("{}\n", json!({"jsonrpc":"2.0", "id":id, "method":"tools/list"}));
    for id in 1..=MAX_EXCHANGES {
      pipe.write_all(call(id).as_bytes()).await.unwrap();
    }
    let mut open = HashMap::new();
    for _ in 0..MAX_EXCHANGES {
      let (id, stream) = incoming.recv().await.unwrap();
      open.insert(id, stream);
    }
    pipe.write_all(call(MAX_EXCHANGES + 1).as_bytes()).await.unwrap();
    let mut line = String::new();
    pipe.read_line(&mut line).await.unwrap();
    let refused: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(refused["id"], MAX_EXCHANGES + 1);
    assert!(refused["error"].is_object());
    pipe.write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":1}}\n").await.unwrap();
    let next = MAX_EXCHANGES + 2;
    pipe.write_all(call(next).as_bytes()).await.unwrap();
    let (id, stream) = incoming.recv().await.unwrap();
    assert_eq!(id, next as u64);
    open.insert(id, stream);
    for id in [2, id] {
      let reply = json!({"jsonrpc":"2.0", "id":id, "result":{"tools":[]}});
      respond_json(open.get_mut(&id).unwrap(), "200 OK", &[], &reply.to_string()).await;
      line.clear();
      pipe.read_line(&mut line).await.unwrap();
      assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), reply);
    }
    let mut byte = [0];
    assert_eq!(open.get_mut(&1).unwrap().read(&mut byte).await.unwrap(), 0);
    drop(pipe);
    bridge.into_task().await.unwrap();
  }).await.expect("saturated bridge stopped making progress");
  server.abort();
}

#[tokio::test]
async fn modern_sse_streams_raw_frames_and_disconnects() {
  let (eof_tx, eof_rx) = oneshot::channel();
  let eof_tx = Arc::new(Mutex::new(Some(eof_tx)));
  let (port, server) = spawn_server(move |request, mut stream| {
    let eof_tx = Arc::clone(&eof_tx);
    async move {
      if request.method == "GET" {
        respond_status(&mut stream, "405 Method Not Allowed").await;
        return;
      }
      if stream
        .write_all(
          b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        )
        .await
        .is_err()
      {
        return;
      }
      let first = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}\n\n";
      let _ = stream.write_all(first.as_bytes()).await;
      let _ = stream.flush().await;
      let mut buffer = [0u8; 32];
      loop {
        match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buffer)).await {
          Ok(Ok(0)) | Ok(Err(_)) => {
            if let Some(tx) = eof_tx
              .lock()
              .unwrap_or_else(|poisoned| poisoned.into_inner())
              .take()
            {
              let _ = tx.send(());
            }
            break;
          }
          Ok(Ok(_)) => {}
          Err(_) => break,
        }
      }
    }
  })
  .await;

  let (pipe, _stopped) = connect(&endpoint(port, false)).await.expect("connect");
  let (reader, mut writer) = tokio::io::split(pipe);
  let mut reader = BufReader::new(reader);
  let initialize =
    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#;
  writer
    .write_all(format!("{initialize}\n").as_bytes())
    .await
    .expect("write initialize");
  writer.flush().await.expect("flush");
  let mut first = String::new();
  tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut first))
    .await
    .expect("first frame timeout")
    .expect("read first frame");
  assert_eq!(
    first,
    "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}\n"
  );
  // No final response: dropping the pipe must abort a still-pending POST.
  drop(writer);
  drop(reader);
  tokio::time::timeout(Duration::from_secs(5), eof_rx)
    .await
    .expect("disconnect timeout")
    .expect("server observed disconnect");
  server.abort();
}

#[tokio::test]
async fn legacy_sse_delivers_frames_and_disconnects() {
  let requests = Arc::new(Mutex::new(Vec::<Request>::new()));
  let sse_sender = Arc::new(Mutex::new(None::<mpsc::UnboundedSender<Vec<u8>>>));
  let (eof_tx, eof_rx) = oneshot::channel();
  let eof_tx = Arc::new(Mutex::new(Some(eof_tx)));
  let server_requests = Arc::clone(&requests);
  let server_sender = Arc::clone(&sse_sender);
  let server_eof = Arc::clone(&eof_tx);
  let (port, server) = spawn_server(move |request, mut stream| {
    let server_requests = Arc::clone(&server_requests);
    let server_sender = Arc::clone(&server_sender);
    let server_eof = Arc::clone(&server_eof);
    async move {
      if request.method == "GET" && request.target == "/mcp" {
        let (mut reader, mut writer) = stream.into_split();
        let (frames_tx, mut frames_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        *server_sender
          .lock()
          .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(frames_tx);
        if writer
          .write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
          )
          .await
          .is_err()
        {
          return;
        }
        let endpoint_event = b"event: endpoint\ndata: /messages?session=abc\n\n";
        if writer.write_all(endpoint_event).await.is_err() {
          return;
        }
        let _ = writer.flush().await;
        let mut buffer = [0u8; 32];
        loop {
          tokio::select! {
            frame = frames_rx.recv() => {
              let Some(frame) = frame else { break; };
              if writer.write_all(&frame).await.is_err() {
                break;
              }
              let _ = writer.flush().await;
            }
            read = reader.read(&mut buffer) => {
              match read {
                Ok(0) | Err(_) => {
                  if let Some(tx) = server_eof
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take()
                  {
                    let _ = tx.send(());
                  }
                  break;
                }
                Ok(_) => {}
              }
            }
          }
        }
      } else {
        server_requests
          .lock()
          .unwrap_or_else(|poisoned| poisoned.into_inner())
          .push(request);
        let frame =
          b"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n\n";
        if let Some(tx) = server_sender
          .lock()
          .unwrap_or_else(|poisoned| poisoned.into_inner())
          .as_ref()
        {
          let _ = tx.send(frame.to_vec());
        }
        respond_status(&mut stream, "202 Accepted").await;
      }
    }
  })
  .await;

  let mut headers = BTreeMap::new();
  headers.insert(
    "Authorization".to_string(),
    "Bearer legacy-secret".to_string(),
  );
  let endpoint = Endpoint {
    url: Url::parse(&format!("http://127.0.0.1:{port}/mcp")).expect("URL"),
    headers,
    legacy_sse: true,
    allow_insecure_http: false,
  };
  let (pipe, stopped) = connect(&endpoint).await.expect("connect legacy");
  let (reader, mut writer) = tokio::io::split(pipe);
  let mut reader = BufReader::new(reader);
  let initialize =
    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#;
  writer
    .write_all(format!("{initialize}\n").as_bytes())
    .await
    .expect("write initialize");
  writer.flush().await.expect("flush");
  let mut line = String::new();
  tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
    .await
    .expect("legacy frame timeout")
    .expect("read legacy frame");
  assert_eq!(
    line,
    "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n"
  );

  {
    let recorded = requests.lock().expect("recorded requests");
    let posted = recorded.first().expect("message POST recorded");
    assert_eq!(posted.method, "POST");
    assert_eq!(posted.target, "/messages?session=abc");
    assert_eq!(posted.headers["authorization"], "Bearer legacy-secret");
    assert_eq!(posted.headers["content-type"], "application/json");
  }
  drop(writer);
  drop(reader);
  tokio::time::timeout(Duration::from_secs(5), eof_rx)
    .await
    .expect("legacy disconnect timeout")
    .expect("server observed legacy disconnect");
  stopped.into_task().await.expect("legacy shutdown");
  assert_eq!(requests.lock().expect("requests").len(), 1, "only the POST");
  server.abort();
}

#[tokio::test]
async fn cross_origin_redirects_are_rejected_before_contacting_the_target() {
  let contacted = Arc::new(AtomicUsize::new(0));
  let target_contacted = Arc::clone(&contacted);
  let (target_port, target_server) = spawn_server(move |_request, mut stream| {
    let target_contacted = Arc::clone(&target_contacted);
    async move {
      target_contacted.fetch_add(1, Ordering::SeqCst);
      respond_status(&mut stream, "200 OK").await;
    }
  })
  .await;
  let (source_port, source_server) = spawn_server(move |_request, mut stream| async move {
    respond_redirect(
      &mut stream,
      &format!("http://127.0.0.1:{target_port}/steal"),
    )
    .await;
  })
  .await;

  let client = build_client(HeaderMap::new()).expect("client");
  let result = client
    .get(format!("http://127.0.0.1:{source_port}/start"))
    .send()
    .await;
  assert_eq!(
    result.expect("redirect response").status(),
    StatusCode::FOUND
  );
  assert_eq!(contacted.load(Ordering::SeqCst), 0);
  source_server.abort();
  target_server.abort();
}
