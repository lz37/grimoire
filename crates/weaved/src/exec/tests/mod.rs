use std::path::{Path, PathBuf};

use sigil_protocol::frame::REASON_METHOD_UNKNOWN;
use sigil_protocol::rpc::fs::{
  FsDeleteResult, FsEditResult, FsListResult, FsReadResult, FsStatResult, FsWriteResult,
};
use sigil_protocol::rpc::methods::*;
use sigil_protocol::rpc::workspace::{
  RequestBinding, WorkspaceIdentityResult, WorkspaceInfo, WorkspaceListResult,
};
use tokio::time::timeout;

use super::*;
use crate::test_support::{request, response, temp_dir};

mod config_watch;
mod dispatch;
mod lifecycle;
#[cfg(unix)]
mod lsp;
mod mcp;
mod observe;
#[cfg(unix)]
mod results;
mod workspace;
mod writes;

fn sample_file() -> PathBuf {
  let dir = temp_dir("exec-read");
  let path = dir.join("a.ts");
  std::fs::write(&path, "one\ntwo\nthree\n").expect("write sample");
  path
}

/// A backend that answers with a fixed outcome after a delay, so cancel and
/// deadline behaviour is tested without a slow filesystem.
struct Slow {
  delay: Duration,
  terminal: Terminal,
}

impl Backend for Slow {
  fn execute(&self, _request: &Request, _watch: &Watch) -> Terminal {
    if !self.delay.is_zero() {
      std::thread::sleep(self.delay);
    }
    self.terminal.clone()
  }
}

/// A write and an edit through the real dispatcher: both are handed to the
/// blocking pool, answer once, and the second one presents the version the
/// first one returned.
/// Answer one request through a dispatcher and hand back the single frame it
/// wrote, so a test drives the real per-connection path.
async fn dispatched(
  dispatcher: &mut Dispatcher,
  answers: &mut mpsc::Receiver<WeavedToSigil>,
  request: Request,
) -> Response {
  dispatcher.spawn(request);
  let frame = timeout(Duration::from_secs(5), answers.recv())
    .await
    .expect("an answer")
    .expect("a frame");
  response(frame)
}

/// The dispatcher a test drives by hand: one connection, one watch.
fn linked(backend: Arc<dyn Backend>) -> (Dispatcher, mpsc::Receiver<WeavedToSigil>) {
  let (out, answers) = mpsc::channel(8);
  (
    Dispatcher::new(out, backend, crate::observe::Watch::new()),
    answers,
  )
}

/// A project directory whose `.lsp.json` declares the given server entries.
///
/// The node has no built-in server table, so a fixture that expects a file to be
/// queued must declare `fileTypes` on the entry it writes; nothing supplies them.
fn lsp_project(label: &str, servers: serde_json::Value) -> PathBuf {
  let dir = temp_dir(label);
  std::fs::create_dir_all(dir.join("src")).expect("create");
  std::fs::write(
    dir.join(".lsp.json"),
    serde_json::json!({ "servers": servers }).to_string(),
  )
  .expect("write lsp config");
  dir
}

fn opened(backend: &NodeBackend, dir: &Path) -> WorkspaceInfo {
  let Terminal::Ok(result) = backend.execute(
    &request(
      "o",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": dir.to_string_lossy() }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("open must succeed");
  };
  serde_json::from_value(result).expect("workspace shape")
}

/// Run one streaming request to its terminal frame; `lsp.diagnostics` sends no
/// events, so only the answer matters.
async fn streamed(backend: &NodeBackend, request: Request) -> Terminal {
  let (out, _events) = mpsc::channel(8);
  backend
    .stream(
      StreamTask {
        request,
        out,
        stop: StopSignal::new(),
        watch: crate::observe::Watch::new(),
      },
      shell::LinkContext::default(),
    )
    .expect("a streaming method")
    .await
}

/// A server that never answers its handshake, so a query for its document can
/// only end on the controls the request itself carries.
#[cfg(unix)]
fn silent_lsp_project(label: &str) -> PathBuf {
  let dir = lsp_project(
    label,
    serde_json::json!({ "rust-analyzer": {
            "command": "sleep",
            "args": ["30"],
            "fileTypes": [".rs"],
        } }),
  );
  std::fs::write(dir.join("src").join("a.rs"), "fn main() {}\n").expect("write a.rs");
  dir
}
