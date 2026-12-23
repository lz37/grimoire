//! The node's side of the `notify` channel: facts the node reports on its own.
//!
//! A notice answers no request and carries no id, so a sigil can never mistake it
//! for an answer. Three things produce one today — an MCP server reclaimed for
//! idleness, a language server whose session ended, and an MCP server whose catalog
//! the upstream said changed — and all three are *coalesced* here before they reach
//! a link:
//!
//! * **One entry per `(workspace, server, kind)`.** A crashing language server or a
//!   server that invalidates its catalog on every request would otherwise emit a
//!   notice per event, and a link that is merely watching would drown in them. The
//!   key is the thing that changed, not the event that changed it.
//! * **Trailing window.** A post merges its fields into the entry's payload and
//!   pushes the due time out by the window, so a burst produces one notice once the
//!   burst stops. Fields accumulate with the last value winning per key, except that
//!   a boolean which was true in the window stays true: a catalog invalidation that
//!   named `tools` and a later one that named `resources` inside one window is
//!   reported as both, which is what a caller re-fetching afterwards needs to know.
//! * **One notice that must not be merged.** A job finishing is an event about one
//!   result, not a fact about one server: two jobs inside one window are two
//!   notices, and merging them would tell a caller that one of its jobs vanished.
//!   [`Notices::post_job_finished`] therefore queues its notice with no window and
//!   no key, and [`Notices::ready`] hands queued notices out first. It is posted
//!   after the result's `end` record, so a caller that reacts to it reads a closed
//!   file.
//! * **Pull, not push.** Nothing here knows about sockets. A link asks for what is
//!   due and sends it; a notice that matures while no link exists is simply still
//!   there when one arrives, and one that ages out because the node keeps failing is
//!   the same notice re-armed, not a backlog.
//!
//! The store is bounded: at most [`PENDING`] entries, and a new key that would
//! exceed that evicts the entry closest to being due, because the oldest fact is the
//! one a caller has least use for.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use sigil_protocol::frame::{NOTIFY_CONFIG_CHANGED, NOTIFY_JOB_FINISHED};
use sigil_protocol::rpc::job::JobInfo;
use sigil_protocol::rpc::workspace::ConfigChange;

/// Longest a notice waits after the last event that named it.
pub const COALESCE: Duration = Duration::from_secs(1);

/// Entries one process may hold at once.
const PENDING: usize = 256;

/// One due notice: its kind and its payload.
#[derive(Debug, Clone, PartialEq)]
pub struct Ready {
  /// The wire `kind`, already the spelling the protocol publishes.
  pub kind: &'static str,
  pub data: Value,
}

#[derive(Debug)]
struct Pending {
  due: Instant,
  data: Value,
}

/// Every notice this process is holding, keyed by what changed.
#[derive(Debug)]
pub struct Notices {
  window: Duration,
  state: Mutex<BTreeMap<(String, String, &'static str), Pending>>,
  /// Notices that are never merged: one entry per event, in the order they
  /// happened.
  queued: Mutex<VecDeque<Ready>>,
}

fn config_key(workspace: Option<&str>) -> (String, String, &'static str) {
  (
    workspace.unwrap_or_default().to_owned(),
    String::new(),
    NOTIFY_CONFIG_CHANGED,
  )
}

impl Default for Notices {
  fn default() -> Self {
    Self {
      window: COALESCE,
      state: Mutex::new(BTreeMap::new()),
      queued: Mutex::new(VecDeque::new()),
    }
  }
}

impl Notices {
  /// A hub with the protocol's own window.
  pub fn new() -> Arc<Self> {
    Arc::new(Self::default())
  }

  /// A hub with an explicit window, for a test that must not wait a second.
  #[cfg(test)]
  pub fn with_window(window: Duration) -> Arc<Self> {
    Arc::new(Self {
      window,
      state: Mutex::new(BTreeMap::new()),
      queued: Mutex::new(VecDeque::new()),
    })
  }

  /// Record that something happened to one server, replacing whatever this key
  /// was already holding and restarting its window.
  ///
  /// `data` must be an object; the `workspace` and `server` fields are written
  /// here rather than by every caller, so no notice can name a different server
  /// than the key it is filed under.
  pub fn post(&self, workspace: &str, server: &str, kind: &'static str, data: Map<String, Value>) {
    let mut data = data;
    data.insert(
      "workspace".to_string(),
      Value::String(workspace.to_string()),
    );
    data.insert("server".to_string(), Value::String(server.to_string()));
    let due = Instant::now() + self.window;
    let key = (workspace.to_string(), server.to_string(), kind);
    let mut state = self.lock();
    // Merge into whatever this key already held: a window that saw two different
    // changes reports both fields, so the caller knows what to re-fetch. A
    // boolean stays true once it was true in the window — the later event says
    // what else changed, not that the earlier one did not.
    if let Some(existing) = state.get(&key)
      && let Value::Object(previous) = &existing.data
    {
      let mut merged = previous.clone();
      for (field, value) in data {
        let union = match (merged.get(&field), &value) {
          (Some(Value::Bool(true)), Value::Bool(_)) => Value::Bool(true),
          _ => value,
        };
        merged.insert(field, union);
      }
      data = merged;
    }
    Self::insert(
      &mut state,
      key,
      Pending {
        due,
        data: Value::Object(data),
      },
    );
  }

  /// Withdraw stale facts before a new applied version becomes visible.
  pub(crate) fn retract_config(&self, workspace: Option<&str>) -> bool {
    self.lock().remove(&config_key(workspace)).is_some()
  }

  /// Configuration is a replaceable snapshot, not the union of event fields.
  /// A revert or a registration ending also retracts any still-unsent notice.
  pub(crate) fn config(&self, workspace: Option<&str>, changes: &[ConfigChange]) {
    let key = config_key(workspace);
    let mut state = self.lock();
    if changes.is_empty() {
      state.remove(&key);
      return;
    }
    let mut data = serde_json::json!({"changes": changes});
    if let Some(name) = workspace {
      data["workspace"] = Value::String(name.to_owned());
    }
    Self::insert(
      &mut state,
      key,
      Pending {
        due: Instant::now() + self.window,
        data,
      },
    );
  }

  fn insert(
    state: &mut BTreeMap<(String, String, &'static str), Pending>,
    key: (String, String, &'static str),
    pending: Pending,
  ) {
    if !state.contains_key(&key) && state.len() >= PENDING {
      // Make room for the fact that just happened by dropping the one closest
      // to being delivered. The store exists to collapse bursts, not to keep
      // an unbounded history.
      if let Some(oldest) = state
        .iter()
        .min_by_key(|(_, pending)| pending.due)
        .map(|(key, _)| key.clone())
      {
        state.remove(&oldest);
      }
    }
    state.insert(key, pending);
  }

  /// Queue the one notice a finished job produces.
  ///
  /// `agent` is the label the start named, `record` is the job's own coherent
  /// record (its id, status, exit code and caller description), and the numbers
  /// are what the closed file holds. Nothing is merged: two jobs that finish
  /// together produce two notices. A workspace job carries the registration
  /// token captured at start alongside its durable alias and root; a node job
  /// carries none of those workspace fields.
  pub fn post_job_finished(
    &self,
    agent: Option<&str>,
    workspace: Option<(String, String)>,
    workspace_registration: Option<String>,
    record: &JobInfo,
    bytes: u64,
    lines: u64,
  ) {
    let mut data = Map::new();
    if let Some(agent) = agent {
      data.insert("agent".to_string(), Value::String(agent.to_string()));
    }
    if let Some((workspace, root)) = workspace {
      data.insert("workspace".to_string(), Value::String(workspace));
      data.insert("workspace_root".to_string(), Value::String(root));
      if let Some(registration) = workspace_registration
        && !registration.is_empty()
      {
        data.insert(
          "workspace_registration".to_string(),
          Value::String(registration),
        );
      }
    }
    if let Some(description) = &record.description {
      data.insert(
        "description".to_string(),
        Value::String(description.clone()),
      );
    }
    data.insert("id".to_string(), Value::String(record.id.clone()));
    data.insert(
      "status".to_string(),
      Value::String(record.status.as_str().to_string()),
    );
    if let Some(exit_code) = record.exit_code {
      data.insert("exit_code".to_string(), Value::from(exit_code));
    }
    if let Some(completed_ms) = record.finished_at {
      data.insert("completed_ms".to_string(), Value::from(completed_ms));
    }
    data.insert("bytes".to_string(), Value::from(bytes));
    data.insert("lines".to_string(), Value::from(lines));
    let mut queued = self
      .queued
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner());
    queued.push_back(Ready {
      kind: NOTIFY_JOB_FINISHED,
      data: Value::Object(data),
    });
  }

  /// Take every notice whose window has elapsed, in key order.
  pub fn ready(&self, now: Instant) -> Vec<Ready> {
    // Queued events go first: they carry no window, so they are due the moment
    // they are posted, and their order is the order things happened in.
    let mut immediate: Vec<Ready> = {
      let mut queued = self
        .queued
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
      queued.drain(..).collect()
    };
    let mut state = self.lock();
    let due: Vec<(String, String, &'static str)> = state
      .iter()
      .filter(|(_, pending)| pending.due <= now)
      .map(|(key, _)| key.clone())
      .collect();
    immediate.reserve(due.len());
    for key in due {
      if let Some(pending) = state.remove(&key) {
        immediate.push(Ready {
          kind: key.2,
          data: pending.data,
        });
      }
    }
    immediate
  }

  /// How many entries are held, for a test that watches the bound.
  #[cfg(test)]
  pub fn len(&self) -> usize {
    self.lock().len()
  }

  fn lock(&self) -> MutexGuard<'_, BTreeMap<(String, String, &'static str), Pending>> {
    self
      .state
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

/// One runtime's address for notices: what it is called and where they go.
///
/// The pair is carried together because a notice is only meaningful with both: the
/// key it coalesces under *is* the workspace and server it names.
#[derive(Clone)]
pub struct NoticeContext {
  workspace: String,
  server: String,
  hub: Arc<Notices>,
}

impl std::fmt::Debug for NoticeContext {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("NoticeContext")
      .field("workspace", &self.workspace)
      .field("server", &self.server)
      .finish_non_exhaustive()
  }
}

impl NoticeContext {
  pub fn new(workspace: &str, server: &str, hub: Arc<Notices>) -> Self {
    Self {
      workspace: workspace.to_string(),
      server: server.to_string(),
      hub,
    }
  }

  /// A context whose hub nobody consumes, for a caller that has no link.
  #[cfg(test)]
  pub fn detached(workspace: &str, server: &str) -> Self {
    Self::new(workspace, server, Notices::new())
  }

  pub fn post(&self, kind: &'static str, data: Map<String, Value>) {
    self.hub.post(&self.workspace, &self.server, kind, data);
  }
}

#[cfg(test)]
mod tests {
  use serde_json::json;

  use super::*;

  fn fields(value: Value) -> Map<String, Value> {
    match value {
      Value::Object(map) => map,
      other => panic!("a notice payload is an object, got {other}"),
    }
  }

  #[test]
  fn one_key_is_one_notice_and_the_latest_payload_wins() {
    let hub = Notices::with_window(Duration::from_millis(20));
    hub.post(
      "proj",
      "docs",
      "mcp_catalog_changed",
      fields(json!({"reason": "first"})),
    );
    assert!(
      hub.ready(Instant::now()).is_empty(),
      "the window is still open"
    );

    hub.post(
      "proj",
      "docs",
      "mcp_catalog_changed",
      fields(json!({"reason": "second"})),
    );
    std::thread::sleep(Duration::from_millis(30));
    let ready = hub.ready(Instant::now());
    assert_eq!(ready.len(), 1, "two events, one notice: {ready:?}");
    assert_eq!(ready[0].kind, "mcp_catalog_changed");
    assert_eq!(ready[0].data["reason"], "second");
    assert_eq!(ready[0].data["workspace"], "proj");
    assert_eq!(ready[0].data["server"], "docs");
    assert!(
      hub.ready(Instant::now()).is_empty(),
      "a notice is delivered once"
    );
  }

  #[test]
  fn a_repeated_event_pushes_the_window_out() {
    let hub = Notices::with_window(Duration::from_millis(40));
    hub.post("proj", "ra", "lsp_exited", fields(json!({})));
    for _ in 0..3 {
      std::thread::sleep(Duration::from_millis(15));
      hub.post("proj", "ra", "lsp_exited", fields(json!({})));
    }
    // 45 ms have passed but the last post was 15 ms ago: a crash loop is one
    // notice after the loop stops, not one per crash.
    assert!(hub.ready(Instant::now()).is_empty());
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(hub.ready(Instant::now()).len(), 1);
  }

  #[test]
  fn a_boolean_that_was_true_in_the_window_stays_true() {
    let hub = Notices::with_window(Duration::from_millis(10));
    // Two events, each naming both booleans: the second says `resources`
    // changed, not that `tools` did not.
    hub.post(
      "proj",
      "docs",
      "mcp_catalog_changed",
      fields(json!({"tools": true, "resources": false})),
    );
    hub.post(
      "proj",
      "docs",
      "mcp_catalog_changed",
      fields(json!({"tools": false, "resources": true})),
    );
    std::thread::sleep(Duration::from_millis(20));
    let ready = hub.ready(Instant::now());
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].data["tools"], true);
    assert_eq!(ready[0].data["resources"], true);
  }

  #[test]
  fn different_servers_and_kinds_do_not_collapse_together() {
    let hub = Notices::with_window(Duration::from_millis(10));
    hub.post("proj", "ra", "lsp_exited", fields(json!({})));
    hub.post("proj", "eslint", "lsp_exited", fields(json!({})));
    hub.post(
      "proj",
      "ra",
      "mcp_catalog_changed",
      fields(json!({"tools": true})),
    );
    hub.post("other", "ra", "lsp_exited", fields(json!({})));
    std::thread::sleep(Duration::from_millis(20));
    let mut ready = hub.ready(Instant::now());
    ready.sort_by(|left, right| {
      left.data["workspace"]
        .as_str()
        .cmp(&right.data["workspace"].as_str())
        .then_with(|| left.kind.cmp(right.kind))
    });
    assert_eq!(ready.len(), 4, "{ready:?}");
    assert!(
      ready
        .iter()
        .all(|notice| notice.kind == "lsp_exited" || notice.kind == "mcp_catalog_changed")
    );
  }

  #[test]
  fn the_store_is_bounded_and_drops_the_fact_closest_to_delivery() {
    let hub = Notices::with_window(Duration::from_secs(60));
    for index in 0..PENDING {
      hub.post(
        "proj",
        &format!("s{index}"),
        "lsp_exited",
        fields(json!({})),
      );
    }
    assert_eq!(hub.len(), PENDING);
    hub.post("proj", "extra", "lsp_exited", fields(json!({})));
    assert_eq!(hub.len(), PENDING, "the store does not grow without bound");
    // The newest key is held; one of the older ones made room for it.
    let mut state = hub.lock();
    assert!(state.keys().any(|key| key.1 == "extra"));
    state.clear();
  }
}
