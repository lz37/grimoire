//! Document versions and the diagnostics published for them.
//!
//! One document version is shared by every server that tracks the document: a
//! write queues *version* for all of them, and each server answers about that same
//! version in its own time. Publishes are therefore kept per server as well —
//! `typescript` saying "nothing" must not answer a waiter that asked `eslint`.
//!
//! Keying is by document URI, which is exactly what a server echoes in
//! `textDocument/publishDiagnostics`; keying by a local path would ask two spellings
//! of the same file to agree. The version counter is per `(workspace, path)` because
//! this whole structure belongs to one workspace.
//!
//! # A publish that names its version, and one that does not
//!
//! The handshake asks every server for versions (`versionSupport`). A server that
//! names one is exact: the payload is filed under that version, answers the waiter
//! for exactly that version, and a payload naming a version the document has already
//! moved past is dropped because it describes replaced bytes.
//!
//! Several widely used servers never put `version` into `publishDiagnostics` (the
//! typescript server among them). Such a payload says "this is what I think about
//! the document" and nothing about *which* bytes it was computed from: it may
//! describe the version this node queued last, or the one before it, because it can
//! be computed before our `didChange` is read and arrive after it. Filing it under
//! the newest version is exactly how a stale payload impersonates the answer to a
//! fresh write.
//!
//! So an unversioned payload is **held, not filed**:
//!
//! * it never enters the exact snapshots, so it can neither overwrite a payload that
//!   named a version nor be served as one;
//! * it carries a *ceiling* — the newest version queued when it arrived — and is only
//!   ever considered for that version, never a later one; queueing a newer version
//!   drops it outright, since those bytes had not been sent yet when it arrived;
//! * it answers nobody until it has been the newest thing that server said about the
//!   document for one settle window ([`SETTLE`]), so the real answer from the same
//!   computation — the publish that names its version — always lands first;
//! * when it does answer, it answers as [`Wait::Settled`], never [`Wait::Ready`].
//!
//! What remains unprovable, and no client can prove: a payload that settled after the
//! window may still describe the previous version rather than the current one. The
//! settle window is the only defence, so for a server that neither names versions nor
//! keeps quiet this is right-by-quiet, not right-by-proof; exactness is only available
//! from servers that name versions.
//!
//! Memory stays bounded: per server, the newest [`KEEP_PUBLISHED`] exact snapshots
//! plus at most one held payload, and the settlement tasks a window can leave alive
//! are bounded by the window itself.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use sigil_protocol::{ErrorCode, ProtocolError};
use tokio::sync::oneshot;

use super::REASON_STALE_LSP_VERSION;

/// How many published snapshots one document keeps, per server.
///
/// A write's receipt names its version and a caller may query it immediately
/// afterwards, so the newest snapshots must be remembered rather than only
/// delivered to a waiter that happened to be registered first. Four is more than
/// one turn's worth of writes and still bounded.
const KEEP_PUBLISHED: usize = 4;

/// How long a publish that names no version must stay the newest thing one server
/// said about one document before it counts as that document's answer.
///
/// This is the client-side answer to a gap in the protocol, not a latency budget: it
/// is long enough that the publish for the version just queued — the one that names
/// its version — gets there first, and short enough that the inline diagnostics a
/// write fetches inside its 500 ms budget can still be answered. Same value, same
/// reason, as OMP's `DIAGNOSTICS_SETTLE_MS`.
pub(crate) const SETTLE: Duration = Duration::from_millis(250);

/// The versions and diagnostics this node holds for one workspace's documents.
#[derive(Debug)]
pub(crate) struct Docs {
    /// How long a held payload has to stay quiet before it counts as an answer.
    /// Fixed for the life of the structure; tests shorten it.
    settle: Duration,
    /// Shared with the settlement tasks, so one of them can act on the same state
    /// after [`Docs`] itself is gone.
    state: Arc<Mutex<State>>,
}

impl Default for Docs {
    fn default() -> Self {
        Self::new()
    }
}

/// What waiting for one version means right now.
#[derive(Debug)]
pub(crate) enum Wait {
    /// The server published exactly this version.
    Ready { diagnostics: Arc<Vec<Value>> },
    /// The server does not name versions. This is the last thing it said, held
    /// unchanged for the settle window: the best answer available, and not proof
    /// that these diagnostics describe this version rather than the previous one.
    Settled { diagnostics: Arc<Vec<Value>> },
    /// A publish may still arrive.
    Pending {
        receiver: oneshot::Receiver<Result<Arc<Vec<Value>>, ProtocolError>>,
    },
    /// A newer version was queued after this one, so its publish will never come.
    Stale { current: u64 },
    /// Nothing was ever queued for this document at this version.
    Unknown,
}

/// Where one document's version stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VersionState {
    /// This is the newest version queued for the document.
    Current,
    /// A newer version was queued.
    Superseded { current: u64 },
    /// Nothing was ever queued for this document at this version.
    Unknown,
}

#[derive(Debug, Default)]
struct State {
    documents: BTreeMap<String, Document>,
}

#[derive(Debug)]
struct Document {
    /// Path spelling this document was last queued under, for error bodies.
    display: String,
    /// Last version this node queued for every server. Monotonic per document,
    /// across server restarts, so a receipt stays comparable.
    version: u64,
    /// One entry per server that has said anything about this document.
    servers: BTreeMap<String, Published>,
    waiters: Vec<Waiter>,
}

/// What one server has said about one document.
#[derive(Debug, Default)]
struct Published {
    /// The newest publishes that named their version, each exactly that version.
    exact: BTreeMap<u64, Arc<Vec<Value>>>,
    /// The newest publish that named no version and has not been superseded by a
    /// later publish from this server.
    held: Option<Held>,
    /// How many publishes this server has sent about this document. A settlement
    /// task is only still meaningful for the observation it was scheduled for.
    observed: u64,
}

/// One unversioned publish, waiting out the settle window.
#[derive(Debug)]
struct Held {
    diagnostics: Arc<Vec<Value>>,
    /// Newest version queued when this publish arrived: the newest version it may
    /// describe. Never raised, and never used for a newer version.
    ceiling: u64,
    /// Whether the window has already passed with no newer publish.
    settled: bool,
}

#[derive(Debug)]
struct Waiter {
    /// The one server that may answer this waiter.
    server: String,
    version: u64,
    reply: oneshot::Sender<Result<Arc<Vec<Value>>, ProtocolError>>,
}

/// One unversioned publish awaiting its settle window.
#[derive(Debug)]
struct Observation {
    uri: String,
    server: String,
    /// [`Published::observed`] at the moment the publish was recorded.
    observed: u64,
}

impl Docs {
    /// A workspace that has queued nothing yet.
    pub fn new() -> Self {
        Self {
            settle: SETTLE,
            state: Arc::new(Mutex::new(State::default())),
        }
    }

    /// The same, with a settle window a test can outlive.
    #[cfg(test)]
    fn with_settle(settle: Duration) -> Self {
        Self {
            settle,
            state: Arc::new(Mutex::new(State::default())),
        }
    }

    /// Assign the next version for one document and end the waiters it outran.
    ///
    /// The caller queues that version for every matching server while it still holds
    /// the mutation slot, so the order of versions here is the order the bytes landed
    /// in. Any waiter for an older version can never be answered — whatever server it
    /// asked, the snapshot it wanted is superseded — so it ends here with `gone`
    /// rather than waiting for a publish that will not come.
    ///
    /// A held unversioned payload ends here too: it arrived before these bytes were
    /// queued for anyone, so it cannot describe them, and letting it settle would
    /// answer the new version with what the server thought of the old one.
    pub fn begin(&self, uri: &str, display: &str) -> u64 {
        let mut state = self.lock();
        let document = state
            .documents
            .entry(uri.to_string())
            .or_insert_with(|| Document::new(display));
        document.display = display.to_string();
        document.version += 1;
        let version = document.version;
        for entry in document.servers.values_mut() {
            entry.held = None;
        }
        let superseded: Vec<Waiter> = {
            let mut keep = Vec::with_capacity(document.waiters.len());
            let mut stale = Vec::new();
            for waiter in document.waiters.drain(..) {
                if waiter.version < version {
                    stale.push(waiter);
                } else {
                    keep.push(waiter);
                }
            }
            document.waiters = keep;
            stale
        };
        for waiter in superseded {
            let _ = waiter.reply.send(Err(stale(
                Some(&waiter.server),
                display,
                waiter.version,
                version,
            )));
        }
        version
    }

    /// Wait for exactly one version of one server, or say why it cannot be waited for.
    ///
    /// A version this node never queued cannot be waited for: `begin` hands out
    /// every version immediately before it is queued, so anything above the current
    /// one was forged or lost with a previous process.
    pub fn wait(&self, uri: &str, server: &str, version: u64) -> Wait {
        let mut state = self.lock();
        let Some(document) = state.documents.get_mut(uri) else {
            return Wait::Unknown;
        };
        if version > document.version {
            return Wait::Unknown;
        }
        if version < document.version {
            return Wait::Stale {
                current: document.version,
            };
        }
        let Document {
            version: current,
            servers,
            waiters,
            ..
        } = document;
        if let Some(entry) = servers.get(server) {
            if let Some(diagnostics) = entry.exact.get(&version) {
                return Wait::Ready {
                    diagnostics: Arc::clone(diagnostics),
                };
            }
            if let Some(held) = &entry.held
                && held.settled
                && held.ceiling == *current
            {
                return Wait::Settled {
                    diagnostics: Arc::clone(&held.diagnostics),
                };
            }
        }
        let (reply, receiver) = oneshot::channel();
        waiters.push(Waiter {
            server: server.to_string(),
            version,
            reply,
        });
        Wait::Pending { receiver }
    }

    /// Record one server's `publishDiagnostics` payload.
    ///
    /// A payload that names a version is filed under it and answers that version's
    /// waiter at once; one naming a version older than the newest queued is dropped,
    /// because it describes bytes that have already been replaced.
    ///
    /// A payload that names no version is held instead of filed, and answers nobody
    /// until it has stayed the newest observation of that server for [`SETTLE`]. See
    /// the module documentation for what that does and does not establish.
    pub fn publish(&self, uri: &str, server: &str, version: Option<u64>, diagnostics: Vec<Value>) {
        let observation = self.lock().record(uri, server, version, diagnostics);
        if let Some(observation) = observation {
            self.schedule(observation);
        }
    }

    /// Where one document's version stands, without registering a waiter.
    ///
    /// A query checks this once, so a version that was superseded or never queued
    /// fails the whole call with `gone` instead of becoming one identical per-server
    /// error per configured server.
    pub fn state(&self, uri: &str, version: u64) -> VersionState {
        let state = self.lock();
        let Some(document) = state.documents.get(uri) else {
            return VersionState::Unknown;
        };
        if version > document.version {
            return VersionState::Unknown;
        }
        if version < document.version {
            return VersionState::Superseded {
                current: document.version,
            };
        }
        VersionState::Current
    }

    /// The newest version this node queued for one document, if any.
    pub fn current(&self, uri: &str) -> Option<u64> {
        let state = self.lock();
        state.documents.get(uri).map(|document| document.version)
    }

    /// Whether anything is waiting on one document. Tests only: a query registers
    /// its waiter inside [`Docs::wait`], so this is how a test can act afterwards.
    #[cfg(test)]
    pub fn is_waiting(&self, uri: &str) -> bool {
        self.lock()
            .documents
            .get(uri)
            .is_some_and(|document| !document.waiters.is_empty())
    }

    /// End every waiter of one server, because that server is gone.
    ///
    /// The other servers keep their own waiters: one language server crashing is not
    /// an answer about another one.
    pub fn fail_server(&self, server: &str, error: &ProtocolError) {
        let mut state = self.lock();
        for document in state.documents.values_mut() {
            let mut keep = Vec::with_capacity(document.waiters.len());
            for waiter in document.waiters.drain(..) {
                if waiter.server == server {
                    let _ = waiter.reply.send(Err(error.clone()));
                } else {
                    keep.push(waiter);
                }
            }
            document.waiters = keep;
        }
    }

    /// End every waiter, because every server in this workspace is gone.
    pub fn fail_all(&self, error: &ProtocolError) {
        let mut state = self.lock();
        for document in state.documents.values_mut() {
            for waiter in document.waiters.drain(..) {
                let _ = waiter.reply.send(Err(error.clone()));
            }
        }
    }

    /// Settle one held payload after its window, if it is still the newest one.
    ///
    /// The task holds the shared state rather than [`Docs`], so a workspace torn down
    /// while a payload is settling ends when the last window does, and a task whose
    /// observation was retired by a later publish finds nothing to do.
    /// A short sleeping thread owns the window: the publish arrives from a
    /// language-server session, and a session that ends must not cancel the window
    /// that settles what it already published — a task would die with that session's
    /// runtime.
    fn schedule(&self, observation: Observation) {
        let settle = self.settle;
        let state = Arc::clone(&self.state);
        std::thread::spawn(move || {
            std::thread::sleep(settle);
            let mut state = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.settle(&observation);
        });
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl State {
    /// File a versioned publish, hold an unversioned one, and answer what each of
    /// them answers. Returns the observation a settlement task must wait on, if any.
    fn record(
        &mut self,
        uri: &str,
        server: &str,
        version: Option<u64>,
        diagnostics: Vec<Value>,
    ) -> Option<Observation> {
        let document = self.documents.get_mut(uri)?;
        let Document {
            display,
            version: current,
            servers,
            waiters,
        } = document;
        let current = *current;
        let entry = servers.entry(server.to_string()).or_default();
        entry.observed += 1;
        let observed = entry.observed;
        let Some(version) = version else {
            // Held, not filed: this payload says nothing about which bytes it
            // describes, so it is only ever considered for the version that is newest
            // now, and only after the server has had the chance to say more.
            entry.held = Some(Held {
                diagnostics: Arc::new(diagnostics),
                ceiling: current,
                settled: false,
            });
            return Some(Observation {
                uri: uri.to_string(),
                server: server.to_string(),
                observed,
            });
        };
        if version < current {
            // Describes bytes that have already been replaced; it must not overwrite
            // the newer snapshot or answer the newer version. It is still newer news
            // from this server, though, so a held payload's window starts again here
            // instead of settling on an observation this publish has just outdated.
            entry.held.as_ref()?;
            return Some(Observation {
                uri: uri.to_string(),
                server: server.to_string(),
                observed,
            });
        }
        // A named version is knowledge about the document, and it retires a payload
        // that was waiting to be trusted as a guess about the same or an older one.
        entry.held = None;
        let diagnostics = Arc::new(diagnostics);
        entry.exact.insert(version, Arc::clone(&diagnostics));
        while entry.exact.len() > KEEP_PUBLISHED {
            entry.exact.pop_first();
        }
        let mut keep = Vec::with_capacity(waiters.len());
        let mut ended = Vec::new();
        for waiter in std::mem::take(waiters) {
            if waiter.server.as_str() != server {
                keep.push(waiter);
            } else if waiter.version == version {
                ended.push((waiter, Ok(Arc::clone(&diagnostics))));
            } else if waiter.version < version {
                let wanted = waiter.version;
                ended.push((waiter, Err(stale(Some(server), display, wanted, version))));
            } else {
                keep.push(waiter);
            }
        }
        *waiters = keep;
        for (waiter, outcome) in ended {
            let _ = waiter.reply.send(outcome);
        }
        None
    }

    /// Accept the unversioned publish one observation was scheduled for, if nothing
    /// has superseded it, and answer the waiters of the version it belongs to.
    fn settle(&mut self, observation: &Observation) {
        let Some(document) = self.documents.get_mut(&observation.uri) else {
            return;
        };
        let Document {
            version: current,
            servers,
            waiters,
            ..
        } = document;
        let current = *current;
        let Some(entry) = servers.get_mut(&observation.server) else {
            return;
        };
        if entry.observed != observation.observed {
            // A newer publish from this server took its place, and that one has its
            // own window scheduled.
            return;
        }
        if entry.exact.contains_key(&current) {
            // The server answered this version exactly; a guess adds nothing.
            return;
        }
        let Some(held) = entry.held.as_mut() else {
            return;
        };
        if held.ceiling != current {
            // A newer version was queued after this payload arrived; `begin` already
            // dropped it, and it may not answer bytes it never saw either way.
            return;
        }
        held.settled = true;
        let diagnostics = Arc::clone(&held.diagnostics);
        let mut keep = Vec::with_capacity(waiters.len());
        let mut ended = Vec::new();
        for waiter in std::mem::take(waiters) {
            if waiter.server == observation.server && waiter.version == current {
                ended.push(waiter);
            } else {
                keep.push(waiter);
            }
        }
        *waiters = keep;
        for waiter in ended {
            let _ = waiter.reply.send(Ok(Arc::clone(&diagnostics)));
        }
    }
}

impl Document {
    fn new(display: &str) -> Self {
        Self {
            display: display.to_string(),
            version: 0,
            servers: BTreeMap::new(),
            waiters: Vec::new(),
        }
    }
}

/// `gone`/`stale_lsp_version`: the version a caller waited for was superseded.
///
/// `server` is named when one server's waiter is ended and omitted when the whole
/// document moved on, because a superseded version is a property of the document, not
/// of one server.
pub(crate) fn stale(
    server: Option<&str>,
    display: &str,
    version: u64,
    current: u64,
) -> ProtocolError {
    let mut data = serde_json::json!({
        "reason": REASON_STALE_LSP_VERSION,
        "path": display,
        "version": version,
        "current": current,
    });
    if let Some(server) = server {
        data["server"] = serde_json::Value::from(server);
    }
    ProtocolError::new(
        ErrorCode::Gone,
        format!("version {version} of {display} was superseded by version {current}"),
    )
    .with_data(data)
}

#[cfg(test)]
mod tests;
