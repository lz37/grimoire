use super::*;

use std::time::Instant;

use serde_json::json;

use crate::exec::StopSignal;

use crate::workspace::lsp::REASON_STALE_LSP_VERSION;

use crate::workspace::lsp::format::REASON_LSP_FORMAT_FAILED;

use crate::workspace::lsp::test_server::{Hands, Peer};

mod format;
mod lifecycle;
mod query;
mod streaming;
mod versions;

const SERVER: &str = "rust-analyzer";

const OTHER: &str = "eslint";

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

/// A workspace with one file the configured server handles.
fn project(label: &str) -> (PathBuf, PathBuf) {
    let root = crate::test_support::temp_dir(label);
    std::fs::create_dir_all(root.join("src")).expect("create");
    let file = root.join("src").join("main.rs");
    std::fs::write(&file, "fn main() {}\n").expect("write");
    (root, file)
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
        request: sigil_protocol::Request {
            id: id.to_string(),
            method: sigil_protocol::METHOD_LSP_DIAGNOSTICS.to_string(),
            params,
            agent: None,
            session: None,
            deadline_ms,
        },
        out,
        stop,
        watch: crate::observe::Watch::new(),
    }
}

/// A registered workspace whose configured server is a controlled peer, so the
/// streaming entry can be driven end to end through the registry.
fn served(label: &str) -> (PathBuf, Arc<LspRuntime>, Arc<Registry>, Peer) {
    let (root, _file) = project(label);
    std::fs::write(
        root.join(".lsp.json"),
        json!({ "servers": { SERVER: {
            "command": "/nonexistent/rust-analyzer",
            "fileTypes": [".rs"],
        } } })
        .to_string(),
    )
    .expect("write the workspace configuration");
    let registry = Registry::new();
    registry
        .open(&sigil_protocol::WorkspaceOpenParams {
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

/// One navigation request as the dispatcher hands it to the streaming half.
fn navigation_task(
    id: &str,
    method: &str,
    params: serde_json::Value,
    deadline_ms: u64,
) -> StreamTask {
    let (out, _events) = tokio::sync::mpsc::channel(8);
    StreamTask {
        request: sigil_protocol::Request {
            id: id.to_string(),
            method: method.to_string(),
            params,
            agent: None,
            session: None,
            deadline_ms,
        },
        out,
        stop: crate::exec::StopSignal::new(),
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
    sync.recv_timeout(Duration::from_secs(5))
        .expect("the client synchronized the document");
}
