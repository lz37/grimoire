use std::future::Future;

use serde_json::json;

use super::*;
use crate::exec::{StopSignal, StreamTask, Terminal};
use crate::workspace::lsp::REASON_STALE_LSP_VERSION;
use crate::workspace::lsp::format::REASON_LSP_FORMAT_FAILED;
use crate::workspace::lsp::test_server::{Hands, Peer};

mod code_actions;
mod diagnostics;
mod format;
mod lifecycle;
mod pagination;
mod query;
mod raw;
mod reload;
mod rename;
mod status;
mod streaming;
mod symbols;
mod unicode;
mod versions;
mod workspace_edit;

const SERVER: &str = "rust-analyzer";

const OTHER: &str = "eslint";

/// One call, under a ceiling far above the budget it was given.
async fn answered(future: impl Future<Output = Terminal>) -> Terminal {
  tokio::time::timeout(Duration::from_secs(10), future)
    .await
    .expect("the call answers")
}

/// A registered workspace whose two configured servers both handle `.rs`, each a
/// controlled peer, so a call that must ask every server can be driven end to end.
///
/// The peers are returned by configured name: the workspace's own order is the
/// configuration's, which is keyed by name.
fn served_pair(label: &str) -> (PathBuf, Arc<LspRuntime>, Arc<Registry>, Peer, Peer) {
  let (root, _file) = project(label);
  let other = second();
  std::fs::write(
    root.join(".lsp.json"),
    json!({ "servers": {
        SERVER: {
            "command": "/nonexistent/rust-analyzer",
            "fileTypes": [".rs"],
        },
        OTHER: {
            "command": "/nonexistent/eslint",
            "fileTypes": [".rs"],
        },
    } })
    .to_string(),
  )
  .expect("write the workspace configuration");
  let registry = Registry::new();
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: path::display(&root),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open the workspace");
  let services = Arc::new(LspRuntime::new());
  let (hands, peer) = Peer::pair();
  services
    .workspace("proj", &root, &environment())
    .attach(&config(), hands.reader, hands.writer)
    .expect("attach the peer");
  let (other_hands, other_peer) = Peer::pair();
  services
    .workspace("proj", &root, &environment())
    .attach(&other, other_hands.reader, other_hands.writer)
    .expect("attach the second peer");
  (root, services, Arc::new(registry), peer, other_peer)
}

fn environment() -> Environment {
  Environment::skipped()
}

/// One configured entry. Attached peers never run this program; the restart test
/// does, and a path that cannot exist keeps that test the same on a machine
/// where rust-analyzer is installed.
fn config() -> LspServer {
  LspServer {
    name: SERVER.to_string(),
    command: Some("/nonexistent/rust-analyzer".to_string()),
    args: Vec::new(),
    file_types: vec![".rs".to_string()],
    language_id: None,
    root_markers: Vec::new(),
    init_options: None,
    settings: None,
  }
}

fn second() -> LspServer {
  LspServer {
    name: OTHER.to_string(),
    command: Some("/nonexistent/eslint".to_string()),
    args: Vec::new(),
    file_types: vec![".rs".to_string()],
    language_id: None,
    root_markers: Vec::new(),
    init_options: None,
    settings: None,
  }
}

/// A result store for one test: a reply long enough to be sealed lands here, and a
/// short one never touches the directory.
fn streams(label: &str) -> Arc<crate::stream::StreamStore> {
  crate::stream::open_store(
    crate::test_support::temp_dir(label),
    result_core::Limits::default(),
  )
  .expect("open the result store")
}

/// A workspace with one file the configured server handles.
fn project(label: &str) -> (PathBuf, PathBuf) {
  let root = crate::test_support::temp_dir(label);
  std::fs::create_dir_all(root.join("src")).expect("create");
  let file = root.join("src").join("main.rs");
  std::fs::write(&file, "fn main() {}\n").expect("write");
  (root, file)
}

/// Write `text` to the workspace's `src/main.rs`, and return the canonical path and
/// the display a result names for it.
fn document(root: &Path, text: &str) -> (PathBuf, String) {
  let file = root.join("src").join("main.rs");
  std::fs::write(&file, text).expect("write the document");
  let canonical = std::fs::canonicalize(&file).expect("canonical document");
  let display = path::display(&canonical);
  (canonical, display)
}

/// One `changes` object, because a JSON object key cannot be an expression.
fn changes(uri: &str, edits: serde_json::Value) -> serde_json::Value {
  let mut map = serde_json::Map::new();
  map.insert(uri.to_string(), edits);
  serde_json::Value::Object(map)
}

/// One whole `WorkspaceEdit` around those changes, which is what a server answers.
fn edit(changes: serde_json::Value) -> serde_json::Value {
  serde_json::json!({ "changes": changes })
}

/// Install a controlled peer as one server's process.
fn attach(
  services: &LspRuntime,
  root: &Path,
  config: &LspServer,
  hands: Hands,
) -> Arc<WorkspaceLsp> {
  let service = services.workspace("proj", root, &environment());
  service
    .attach(config, hands.reader, hands.writer)
    .expect("attach the peer");
  service
}

/// Write through the same path the backend uses: one mutation slot, one receipt.
fn synced(services: &LspRuntime, root: &Path, file: &Path) -> Vec<LspSync> {
  services.synced(
    "proj",
    root,
    &[config()],
    &environment(),
    file,
    "fn main() {}\n",
    &crate::fs::mutate::exclusive(),
  )
}

/// Answer the handshake, then expect one document sync; returns its version.
fn expect_sync(peer: &mut Peer, method: &str) -> u64 {
  let message = peer.expect(method);
  let version = message["params"]["textDocument"]["version"]
    .as_u64()
    .expect("a version");
  if method == "textDocument/didOpen" {
    assert_eq!(message["params"]["textDocument"]["text"], "fn main() {}\n");
    assert_eq!(message["params"]["textDocument"]["languageId"], "rust");
  } else {
    assert_eq!(
      message["params"]["contentChanges"][0]["text"], "fn main() {}\n",
      "full sync carries the whole document"
    );
  }
  peer.expect("textDocument/didSave");
  version
}

/// The server's own capabilities as a formatter.
fn formats() -> serde_json::Value {
  json!({ "documentFormattingProvider": true })
}

/// One `lsp.diagnostics` request as the dispatcher hands it to the streaming
/// half: a relative deadline and a stop latch, and no events.
fn diagnostics_task(
  id: &str,
  params: serde_json::Value,
  deadline_ms: u64,
  stop: StopSignal,
) -> StreamTask {
  let (out, _events) = tokio::sync::mpsc::channel(8);
  StreamTask {
    request: sigil_protocol::frame::Request {
      id: id.to_string(),
      method: sigil_protocol::rpc::methods::METHOD_LSP_DIAGNOSTICS.to_string(),
      params,
      agent: None,
      session: None,
      binding: None,
      deadline_ms,
    },
    out,
    stop,
    watch: crate::observe::Watch::new(),
  }
}

/// The `.lsp.json` that names one server this node cannot start.
///
/// Attached peers never run this program, and a test that does want a start
/// attempt gets the failure this path guarantees — identically on a machine where
/// rust-analyzer is installed.
fn config_json() -> String {
  json!({ "servers": { SERVER: {
          "command": "/nonexistent/rust-analyzer",
          "fileTypes": [".rs"],
      } } })
  .to_string()
}

/// A registered workspace whose configured server is a controlled peer, so the
/// streaming entry can be driven end to end through the registry.
fn served(label: &str) -> (PathBuf, Arc<LspRuntime>, Arc<Registry>, Peer) {
  let (root, _file) = project(label);
  // A registry canonicalizes a root at open, so the root a test reasons about is
  // the same one the node projects its answers against.
  let root = std::fs::canonicalize(&root).expect("canonical root");
  std::fs::write(root.join(".lsp.json"), config_json()).expect("write the workspace configuration");
  let registry = Registry::new();
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: path::display(&root),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open the workspace");
  let services = Arc::new(LspRuntime::new());
  let (hands, peer) = Peer::pair();
  services
    .workspace("proj", &root, &environment())
    .attach(&config(), hands.reader, hands.writer)
    .expect("attach the peer");
  (root, services, Arc::new(registry), peer)
}

/// Make `path` a FIFO, so reading it blocks until the test opens the other end.
#[cfg(unix)]
fn fifo(path: &Path) {
  let name = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
    .expect("a temporary path has no NUL");
  // SAFETY: `mkfifo` reads only the NUL-terminated path this call owns.
  let created = unsafe { libc::mkfifo(name.as_ptr(), 0o644) };
  assert_eq!(
    created,
    0,
    "create the fifo: {}",
    std::io::Error::last_os_error()
  );
}

/// One request as the dispatcher hands it to the streaming half.
fn navigation_task(
  id: &str,
  method: &str,
  params: serde_json::Value,
  deadline_ms: u64,
) -> StreamTask {
  stoppable_task(id, method, params, deadline_ms, StopSignal::new())
}

/// One request whose stop latch the test keeps, so it can withdraw the call.
fn stoppable_task(
  id: &str,
  method: &str,
  params: serde_json::Value,
  deadline_ms: u64,
  stop: StopSignal,
) -> StreamTask {
  let (out, _events) = tokio::sync::mpsc::channel(8);
  StreamTask {
    request: sigil_protocol::frame::Request {
      id: id.to_string(),
      method: method.to_string(),
      params,
      agent: None,
      session: None,
      binding: None,
      deadline_ms,
    },
    out,
    stop,
    watch: crate::observe::Watch::new(),
  }
}

/// Expect the first sync of one document, assert its text, and consume the
/// `didSave` that follows it. Returns the version the client queued.
fn expect_open(peer: &mut Peer, text: &str) -> u64 {
  let message = peer.expect("textDocument/didOpen");
  assert_eq!(message["params"]["textDocument"]["text"], text);
  let version = message["params"]["textDocument"]["version"]
    .as_u64()
    .expect("a version");
  peer.expect("textDocument/didSave");
  version
}

/// Wait until the peer has taken the document sync, which is only sent once the
/// session is ready: the point where a query may find it tracking the document.
fn wait_opened(sync: &std::sync::mpsc::Receiver<()>) {
  sync
    .recv_timeout(Duration::from_secs(5))
    .expect("the client synchronized the document");
}
