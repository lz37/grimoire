//! Helpers shared by unit tests.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use sigil_protocol::{Request, Response, WeavedToSigil};

use crate::stream::read;
use crate::stream::store::{Limits, StreamStore};
use crate::stream::writer::Stream;

/// A unique, empty directory under the system temp dir. Left behind on purpose:
/// tests run in parallel and never reuse a directory.
pub fn temp_dir(label: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "weaved-test-{}-{label}-{unique}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).expect("create temp dir");
    path
}

/// A stream store of this test's own, with the directory it writes into.
pub fn store(label: &str) -> (Arc<StreamStore>, PathBuf) {
    let dir = temp_dir(label);
    let store = StreamStore::open(dir.clone(), Limits::default()).expect("open store");
    (store, dir)
}

/// One page of a written result, as `result.read` would answer it.
pub fn page(stream: &Stream, selector: &[&str]) -> read::Page {
    let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
    stream
        .page(&tokens, 0)
        .expect("a written result has a page")
}

/// A request as a test writes it: no agent, no session.
///
/// A test that needs an agent adds it to the value it built; carrying the label
/// in the shared helper would make every other test claim one.
pub fn request(id: &str, method: &str, params: serde_json::Value, deadline_ms: u64) -> Request {
    Request {
        id: id.to_string(),
        method: method.to_string(),
        params,
        agent: None,
        session: None,
        deadline_ms,
    }
}

/// The response one frame carries, or a panic naming the frame that arrived.
pub fn response(frame: WeavedToSigil) -> Response {
    match frame {
        WeavedToSigil::Response(response) => response,
        other => panic!("expected a response, got {other:?}"),
    }
}

/// Whether a pid of this user's still exists. Signal 0 checks without touching
/// the process, which is the only portable question here.
#[cfg(unix)]
pub fn alive(pid: i32) -> bool {
    // SAFETY: kill(2) with signal 0 delivers nothing and touches no memory.
    unsafe { libc::kill(pid, 0) == 0 }
}
