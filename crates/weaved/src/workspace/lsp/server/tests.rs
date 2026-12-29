use std::time::Instant;

use super::*;
#[cfg(unix)]
use crate::workspace::Environment;
use crate::workspace::lsp::docs::Wait;
use crate::workspace::lsp::test_server::{Hands, Peer};

const URI: &str = "file:///work/proj/src/main.rs";
const DISPLAY: &str = "/work/proj/src/main.rs";

fn config() -> LspServer {
  LspServer {
    name: "rust-analyzer".to_string(),
    command: None,
    args: Vec::new(),
    file_types: vec![".rs".to_string()],
    language_id: None,
    root_markers: Vec::new(),
    init_options: None,
    settings: None,
  }
}

fn attach(root: &Path, hands: Hands) -> (Arc<Docs>, Arc<Server>) {
  let docs = Arc::new(Docs::new());
  let server = Server::attach(
    "rust-analyzer",
    root,
    &config(),
    Arc::clone(&docs),
    hands.reader,
    hands.writer,
    crate::notices::NoticeContext::detached("proj", "rust-analyzer"),
  )
  .expect("attach");
  (docs, server)
}

#[cfg(unix)]
#[test]
fn a_polite_shutdown_lets_the_child_read_exit_before_it_is_reaped() {
  let root = crate::test_support::temp_dir("lsp-graceful-exit");
  let script = root.join("helper.sh");
  let log = root.join("events");
  std::fs::write(
    &script,
    r#"#!/bin/sh
log=$1
cr=$(printf '\r')
send() {
    body=$1
    printf 'Content-Length: %s\r\n\r\n%s' "${#body}" "$body"
}
while IFS= read -r line; do
    line=${line%"$cr"}
    case $line in
        Content-Length:*) length=${line#Content-Length: } ;;
    esac
    if [ -n "$line" ]; then
        continue
    fi
    body=$(dd bs=1 count="$length" 2>/dev/null)
    id=$(printf '%s' "$body" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
    case $body in
        *'"method":"initialize"'*)
            printf 'initialize\n' >> "$log"
            send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"capabilities\":{}}}"
            ;;
        *'"method":"initialized"'*)
            printf 'initialized\n' >> "$log"
            ;;
        *'"method":"shutdown"'*)
            printf 'shutdown\n' >> "$log"
            send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":null}"
            # Make an immediate post-exit kill deterministic: the notification
            # remains unread until after this delay.
            sleep 0.1
            ;;
        *'"method":"exit"'*)
            printf 'exit\n' >> "$log"
            exit 0
            ;;
    esac
done
"#,
  )
  .expect("write helper");
  std::fs::write(&log, "").expect("create event log");
  let mut config = config();
  config.command = Some("/bin/sh".to_string());
  config.args = vec![
    script.to_string_lossy().into_owned(),
    log.to_string_lossy().into_owned(),
  ];
  let docs = Arc::new(Docs::new());
  let server = Server::spawn(
    "rust-analyzer",
    &root,
    &config,
    docs,
    &Environment::skipped(),
    crate::notices::NoticeContext::detached("proj", "rust-analyzer"),
  )
  .expect("spawn helper");
  let initialized = (0..200).any(|_| {
    if std::fs::read_to_string(&log)
      .expect("read event log")
      .lines()
      .any(|event| event == "initialized")
    {
      true
    } else {
      std::thread::sleep(Duration::from_millis(10));
      false
    }
  });
  assert!(initialized, "the real helper completed its handshake");

  server.shutdown();

  let events = std::fs::read_to_string(&log).expect("read final event log");
  assert_eq!(
    events.lines().collect::<Vec<_>>(),
    ["initialize", "initialized", "shutdown", "exit"],
    "exit must be consumed before the child is killed and reaped"
  );
}

#[tokio::test]
async fn a_server_request_is_answered_so_the_session_never_stalls() {
  let root = crate::test_support::temp_dir("lsp-request-answer");
  let (hands, peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    // The document queued while the handshake was running comes first: it
    // was in the gate before any of these questions.
    let open = peer.expect("textDocument/didOpen");
    assert_eq!(open["params"]["textDocument"]["uri"], URI);
    assert_eq!(open["params"]["textDocument"]["version"], 1);
    assert_eq!(open["params"]["textDocument"]["languageId"], "rust");
    assert_eq!(open["params"]["textDocument"]["text"], "fn main() {}\n");
    peer.expect("textDocument/didSave");

    // Every one of these is answered: a request the client ignored would
    // stall the session behind it.
    peer.ask(
      1,
      "client/registerCapability",
      json!({ "registrations": [] }),
    );
    peer.ask(2, "window/workDoneProgress/create", json!({ "token": "x" }));
    peer.ask(3, "workspace/configuration", json!({ "items": [{}, {}] }));
    peer.ask(4, "workspace/applyEdit", json!({ "edit": {} }));
    assert_eq!(peer.expect_response(&json!(1))["result"], Value::Null);
    assert_eq!(peer.expect_response(&json!(2))["result"], Value::Null);
    assert_eq!(
      peer.expect_response(&json!(3))["result"],
      json!([null, null])
    );
    assert_eq!(
      peer.expect_response(&json!(4))["result"],
      json!({ "applied": false })
    );
    peer.publish(URI, Some(1), json!([]));
    peer
  });

  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
    panic!("nothing was published yet");
  };
  let diagnostics = receiver.await.expect("waiter").expect("published");
  assert!(diagnostics.is_empty());
  drop(driven.join().expect("peer"));
  server.shutdown();
  assert!(!server.is_alive());
}

#[tokio::test]
async fn a_publish_for_a_document_this_node_never_opened_is_ignored() {
  let root = crate::test_support::temp_dir("lsp-unknown-publish");
  let (hands, peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.expect("textDocument/didOpen");
    peer.expect("textDocument/didSave");
    peer.publish(
      "file:///work/proj/src/other.rs",
      Some(7),
      json!([{ "message": "x" }]),
    );
    peer.publish(URI, None, json!([]));
    peer
  });

  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
    panic!("nothing was published yet");
  };
  // A versionless publish settles as the newest queued version once the
  // server goes quiet.
  assert!(
    receiver
      .await
      .expect("waiter")
      .expect("published")
      .is_empty()
  );
  assert!(matches!(
    docs.wait("file:///work/proj/src/other.rs", "rust-analyzer", 1),
    Wait::Unknown
  ));
  drop(driven.join().expect("peer"));
  server.shutdown();
}

/// A document version above `i32::MAX` reaches [`Docs`] as exactly the number the
/// server named.
///
/// The publish payload is decoded here, not by `lsp-types`, whose own
/// `PublishDiagnosticsParams` types `version` as `Option<i32>`. A version that
/// were decoded through that — or refused, or truncated to a signed number —
/// would arrive as "no version", be held as a guess and then settle against the
/// version that is current, *answering* the waiter below instead of superseding
/// it. The superseding number in the error is the proof: it is the server's u64.
#[tokio::test]
async fn a_publish_version_above_i32_max_reaches_the_documents_as_the_same_u64() {
  // `i32::MAX + 1`: the first version that cannot be a `i32`, and one whose
  // bit pattern would read back as a negative number if it were narrowed.
  const ABOVE: u64 = 2_147_483_648;

  let root = crate::test_support::temp_dir("lsp-u64-version");
  let (hands, peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  // The publish must arrive while the waiter below exists: a versioned publish
  // that finds nobody is filed and answers no one.
  let (release, go) = std::sync::mpsc::channel::<()>();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.expect("textDocument/didOpen");
    peer.expect("textDocument/didSave");
    go.recv().expect("the test releases the publish");
    peer.publish(URI, Some(ABOVE), json!([{ "message": "boom" }]));
    peer
  });

  let version = docs.begin(URI, DISPLAY);
  assert_eq!(version, 1);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
    panic!("nothing was published yet");
  };
  release.send(()).expect("the peer is still reading");

  let error = receiver.await.expect("waiter").expect_err("superseded");
  assert_eq!(error.code, ErrorCode::Gone);
  let data = error.data.expect("data");
  assert_eq!(
    data["reason"],
    crate::workspace::lsp::REASON_STALE_LSP_VERSION
  );
  assert_eq!(data["version"], version, "the waiter asked for version 1");
  assert_eq!(
    data["current"], ABOVE,
    "the exact u64 the server named is what reached the documents"
  );
  // Filed under that number, not a narrowed one: this node never queued it, so
  // it cannot be waited for.
  assert!(matches!(
    docs.wait(URI, "rust-analyzer", ABOVE),
    Wait::Unknown
  ));

  drop(driven.join().expect("peer"));
  server.shutdown();
}

#[tokio::test]
async fn a_stream_that_ends_answers_waiters_and_marks_the_server_dead() {
  let root = crate::test_support::temp_dir("lsp-stream-end");
  let (hands, peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
    panic!("nothing was published yet");
  };
  // The server dies before it ever answers the handshake.
  drop(peer);
  // A peer that closed its stream will never answer, so the session must end
  // at once instead of sitting out the rest of the handshake timeout.
  let started = Instant::now();
  let error = tokio::time::timeout(Duration::from_secs(2), receiver)
    .await
    .expect("a closed peer must not wait out the handshake")
    .expect("waiter")
    .expect_err("no server");
  assert!(started.elapsed() < Duration::from_secs(2));
  assert_eq!(error.code, ErrorCode::LspUnavailable);
  assert_eq!(error.data.expect("data")["reason"], REASON_LSP_EXITED);

  let ended = Instant::now();
  while server.is_alive() {
    assert!(
      ended.elapsed() < Duration::from_secs(5),
      "the session ends with its stream"
    );
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  server.shutdown();
}

/// A handshake the server never answers must not hold up the close or the
/// reload that asked this session to stop.
#[tokio::test]
async fn a_stop_during_the_handshake_ends_the_session_without_waiting_for_it() {
  let root = crate::test_support::temp_dir("lsp-handshake-stop");
  let (hands, mut peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  // The peer accepts the request and never answers it.
  peer.expect("initialize");
  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
    panic!("nothing was published yet");
  };

  let started = Instant::now();
  server.shutdown();
  assert!(
    started.elapsed() < Duration::from_secs(2),
    "a stop must not sit out the handshake of a server that never answered"
  );
  assert!(!server.is_alive());
  // The waiter of a stopped server is answered, never left hanging.
  let error = receiver.await.expect("waiter").expect_err("no server");
  assert_eq!(error.code, ErrorCode::LspUnavailable);
}

/// The same for a handle that is dropped: a close that lost its server must not
/// block for the rest of the handshake timeout.
#[tokio::test]
async fn a_dropped_handle_ends_a_handshaking_session_without_waiting_for_it() {
  let root = crate::test_support::temp_dir("lsp-handshake-drop");
  let (hands, mut peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  peer.expect("initialize");
  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
    panic!("nothing was published yet");
  };

  let started = Instant::now();
  drop(server);
  assert!(
    started.elapsed() < Duration::from_secs(2),
    "a dropped handle must not sit out the handshake it started"
  );
  let error = receiver.await.expect("waiter").expect_err("no server");
  assert_eq!(error.code, ErrorCode::LspUnavailable);
  assert_eq!(error.data.expect("data")["reason"], REASON_LSP_EXITED);
  drop(peer);
}

/// A declared body this node will not buffer is refused before it is allocated:
/// the peer sends the header block and never the body, and the session still
/// ends without waiting for it.
#[tokio::test]
async fn an_oversized_content_length_ends_the_session_before_the_body() {
  let root = crate::test_support::temp_dir("lsp-oversized");
  let (hands, mut peer) = Peer::pair();
  let (_docs, server) = attach(&root, hands);
  peer.expect("initialize");
  peer.write_raw(b"Content-Length: 33554433\r\n\r\n");

  let started = Instant::now();
  while server.is_alive() {
    assert!(
      started.elapsed() < Duration::from_secs(5),
      "the guard refuses the frame instead of buffering its body"
    );
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  server.shutdown();
}

/// One workspace declaration reaches the server on every channel it may use.
#[tokio::test]
async fn settings_and_initialization_options_reach_the_server_that_asked() {
  let root = crate::test_support::temp_dir("lsp-settings");
  let (hands, mut peer) = Peer::pair();
  let docs = Arc::new(Docs::new());
  let settings = json!({ "format": { "enable": true }, "lint": { "quiet": false } });
  let init_options = json!({ "preferences": { "quotePreference": "single" } });
  let config = LspServer {
    init_options: Some(init_options.clone()),
    settings: Some(settings.clone()),
    ..config()
  };
  let server = Server::attach(
    "rust-analyzer",
    &root,
    &config,
    Arc::clone(&docs),
    hands.reader,
    hands.writer,
    crate::notices::NoticeContext::detached("proj", "rust-analyzer"),
  )
  .expect("attach");

  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));

  let request = peer.expect("initialize");
  assert_eq!(
    request["params"]["initializationOptions"], init_options,
    "the declared initializationOptions are the handshake's own"
  );
  let id = request["id"].clone();
  let capabilities = json!({ "documentFormattingProvider": true });
  peer.send(json!({
      "jsonrpc": "2.0",
      "id": id,
      "result": { "capabilities": capabilities },
  }));
  peer.expect("initialized");
  assert_eq!(
    peer.expect("workspace/didChangeConfiguration")["params"]["settings"],
    settings,
    "a server that waits to be pushed receives the same object"
  );
  peer.expect("textDocument/didOpen");
  peer.expect("textDocument/didSave");

  // A server that pulls per section is answered from the same declaration.
  peer.ask(
    7,
    "workspace/configuration",
    json!({ "items": [{ "section": "format" }, { "section": "lint" }] }),
  );
  let answer = peer.expect_response(&json!(7));
  assert_eq!(answer["result"], json!([settings, settings]));

  // `format` is answered only by a server that advertised the capability, so
  // this one qualifies and the request carries no version: LSP formatting
  // always addresses the open document.
  let edits = json!([{
      "range": { "start": { "line": 0, "character": 0 },
                 "end": { "line": 0, "character": 0 } },
      "newText": "x"
  }]);
  let format_thread = std::thread::spawn({
    let uri = URI.to_string();
    let options = json!({ "tabSize": 2, "insertSpaces": true });
    let server = Arc::clone(&server);
    move || {
      server
        .format(uri, options, Duration::from_secs(5))
        .map(|answer| match answer {
          FormatAnswer::Edits(value) => value,
          FormatAnswer::Unsupported => panic!("the server advertised formatting"),
        })
    }
  });
  let request = peer.expect("textDocument/formatting");
  assert_eq!(request["params"]["textDocument"]["uri"], json!(URI));
  let id = request["id"].clone();
  peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": edits }));
  assert_eq!(
    format_thread.join().expect("format thread").expect("edits"),
    edits
  );

  drop(peer);
  drop(server);
}

/// A formatter that never answers must cost its session, and only its session.
///
/// The main loop holds every request it sent until the response arrives, so an
/// abandoned request is only released when the loop itself is. The timeout ends
/// the session it timed out on — the child with it — instead of leaving the
/// request behind in a session that keeps serving; the next call starts a fresh
/// server. The caller still sees the same `timeout`, never a failed write.
#[tokio::test]
async fn a_formatting_timeout_ends_the_session_that_holds_the_request() {
  let root = crate::test_support::temp_dir("lsp-format-timeout");
  let (hands, mut peer) = Peer::pair();
  let (docs, server) = attach(&root, hands);
  let version = docs.begin(URI, DISPLAY);
  assert!(server.enqueue(
    URI.to_string(),
    Arc::from("fn main() {}\n"),
    version,
    "rust".to_string()
  ));
  // The handshake completes first: a server that may not be asked yet is a
  // different timeout, with nothing sent.
  peer.expect_initialize_with(json!({ "documentFormattingProvider": true }));
  peer.expect("initialized");
  peer.expect("textDocument/didOpen");
  peer.expect("textDocument/didSave");

  // Short enough to keep the test quick, long enough that the request reaches
  // the wire before the budget it is given runs out.
  let timed = Duration::from_secs(1);
  let formatting = std::thread::spawn({
    let server = Arc::clone(&server);
    move || server.format(URI.to_string(), json!({}), timed)
  });
  // The request reaches the wire; the peer takes it and never answers.
  peer.expect("textDocument/formatting");
  let error = formatting
    .join()
    .expect("format thread")
    .err()
    .expect("the formatter never answered");
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::format::REASON_LSP_FORMAT_FAILED)
  );

  // Session termination is the observable that matters: once the loop is gone,
  // so is the outgoing map that would otherwise hold this request for the whole
  // life of the session.
  assert!(
    server.ended(Instant::now() + Duration::from_secs(5)),
    "a timed-out formatting request must end its session"
  );
  assert!(!server.is_alive());
  server.join();
}

#[tokio::test]
async fn navigation_refuses_a_document_the_server_does_not_hold() {
  let root = crate::test_support::temp_dir("lsp-navigation-not-opened");
  let (hands, mut peer) = Peer::pair();
  let (_docs, server) = attach(&root, hands);
  peer.expect_initialize();
  peer.expect("initialized");

  let error = server
    .navigate(
      Navigation::Definition,
      URI,
      json!({ "line": 0, "character": 0 }),
      json!({}),
      Duration::from_secs(1),
    )
    .expect_err("an unopened document is not a navigation request");
  assert_eq!(
    error,
    ProtocolError::new(
      ErrorCode::LspUnavailable,
      "language server rust-analyzer does not hold this document"
    )
    .with_data(json!({
      "reason": REASON_LSP_NOT_TRACKING,
      "server": "rust-analyzer",
      "uri": URI,
    }))
  );
  drop(peer);
  server.shutdown();
}

#[tokio::test]
async fn formatting_refuses_a_document_the_server_was_not_given() {
  let root = crate::test_support::temp_dir("lsp-format-not-opened");
  let (hands, mut peer) = Peer::pair();
  let (_docs, server) = attach(&root, hands);
  peer.expect_initialize_with(json!({ "documentFormattingProvider": true }));
  peer.expect("initialized");

  let Err(error) = server.format(URI.to_string(), json!({}), Duration::from_secs(1)) else {
    panic!("an unopened document is not a formatting request");
  };
  assert_eq!(
    error,
    ProtocolError::new(
      ErrorCode::LspUnavailable,
      "language server rust-analyzer has not been given this document"
    )
    .with_data(json!({
      "reason": REASON_LSP_EXITED,
      "server": "rust-analyzer",
      "uri": URI,
    }))
  );
  drop(peer);
  server.shutdown();
}
