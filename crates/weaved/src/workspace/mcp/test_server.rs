//! Controlled MCP servers for the tests in this module.
//!
//! A fixture is a real MCP peer, not a stub of this crate's code: it speaks
//! JSON-RPC over the same `tokio` duplex pipe the client transport reads, so the
//! SDK's framing, its `initialize` handshake, its `tools/list` pagination and its
//! `notifications/cancelled` are all exercised exactly as a child process would
//! exercise them. What is substituted is only *how the child starts* — through
//! [`McpRuntime::with_parts`] — so the production client stays the SDK client and
//! the tests stay reproducible without launching anything on the host.
//!
//! Every fixture counts requests such as `initialize`, `tools/list` and
//! `tools/call`, plus cancellations and open connections. Tests can observe
//! the wire rather than trusting this crate's own bookkeeping.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use result_core::Limits;
use rmcp::transport::async_rw::AsyncRwTransport;
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::workspace::WorkspaceOpenParams;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, WriteHalf};
use tokio::sync::Notify;

use super::catalog::{Catalog, Resources};
use super::client::{CatalogWatcher, RecordedRead, RecordedWrite, Started, handshake};
use super::config::McpServer;
use super::manager::{Connect, Env};
use super::tap::Tap;
use super::{McpRuntime, McpWorkspace, REASON_MCP_START_FAILED};
use crate::notices::NoticeContext;
use crate::stream::{StreamStore, open_store};
use crate::test_support::temp_dir;
use crate::workspace::Registry;

/// One fixture's behaviour.
#[derive(Clone)]
pub(crate) struct Fixture {
  /// Every tool the fixture lists, verbatim.
  pub tools: Vec<Value>,
  /// Tools per page; `None` lists them all at once.
  pub page_size: Option<usize>,
  /// On the final tools page, point back at cursor "1" instead of stopping.
  pub tool_cursor_cycle: bool,
  /// The result every `tools/call` answers with.
  pub call_result: Value,
  /// How long a `tools/call` waits before answering.
  pub call_delay: Option<Duration>,
  /// A delay per `tools/call`, consumed in arrival order, so two calls can be
  /// answered in the opposite order. The last delay repeats.
  pub call_delays: Option<Vec<Duration>>,
  /// Echo each `tools/call`'s own request id into its result, so a caller can
  /// tell two otherwise identical answers apart.
  pub echo_id: bool,
  /// Echo each `tools/call`'s own argument object into its result, so a test can
  /// observe the upstream received every business field and null unchanged.
  pub echo_arguments: bool,
  /// A `ttlMs` and public `cacheScope` on every `tools/list` page, which is what
  /// makes the SDK's client answer a repeated enumeration from its own cache.
  pub list_ttl_ms: Option<u64>,
  /// Hang up right after `initialize`, as a server that crashes on its first
  /// request would.
  pub hangs_up: bool,
  /// Retained-frame budget this connection's recorder is given before it starts.
  pub tap_retained: Option<usize>,
  /// How long `initialize` waits before answering.
  pub initialize_delay: Option<Duration>,
  /// Optional test barrier between receiving and answering `initialize`.
  pub initialize_gate: Option<Arc<InitializeGate>>,
  /// Refuse to come up at all, as a server with a missing dependency would.
  pub refuses: bool,
  /// The `resources/list` objects, or `None` to declare no resource capability.
  ///
  /// `Some(vec![])` is a server that declared `resources` and has none, which is
  /// a different answer from a server that never declared it.
  pub resources: Option<Vec<Value>>,
  /// The `resources/templates/list` objects.
  pub templates: Vec<Value>,
  /// The content part `resources/read` answers with, per URI.
  pub reads: BTreeMap<String, Value>,
  /// Resources or templates per page; `None` lists them all at once.
  pub resource_page_size: Option<usize>,
}

impl Default for Fixture {
  fn default() -> Self {
    Self {
      tools: vec![json!({
          "name": "echo",
          "description": "echoes its input",
          "inputSchema": {
              "type": "object",
              "properties": { "text": { "type": "string" } },
              "required": ["text"],
          },
          "annotations": { "readOnlyHint": true },
      })],
      page_size: None,
      tool_cursor_cycle: false,
      call_result: json!({
          "content": [{ "type": "text", "text": "ok" }],
      }),
      call_delay: None,
      call_delays: None,
      echo_id: false,
      echo_arguments: false,
      list_ttl_ms: None,
      hangs_up: false,
      tap_retained: None,
      initialize_delay: None,
      initialize_gate: None,
      refuses: false,
      resources: None,
      templates: Vec::new(),
      reads: BTreeMap::new(),
      resource_page_size: None,
    }
  }
}

impl Fixture {
  /// A fixture that lists exactly these tool names.
  pub fn tools(names: &[&str]) -> Self {
    Self {
      tools: names
        .iter()
        .map(|name| json!({ "name": name, "inputSchema": { "type": "object" } }))
        .collect(),
      ..Self::default()
    }
  }

  pub fn paged(mut self, page_size: usize) -> Self {
    self.page_size = Some(page_size);
    self
  }

  /// Answer `tools/call` with this exact result object.
  pub fn answers(mut self, result: Value) -> Self {
    self.call_result = result;
    self
  }

  /// A tool-level error result: successful transport, failed tool.
  pub fn answers_with_error(mut self) -> Self {
    self.call_result = json!({
        "content": [{ "type": "text", "text": "the tool refused" }],
        "isError": true,
    });
    self
  }

  pub fn slow_calls(mut self, delay: Duration) -> Self {
    self.call_delay = Some(delay);
    self
  }

  /// Answer the n-th `tools/call` after the n-th delay, so callers can be served
  /// in the opposite order to the one they were sent in.
  pub fn calls_in_order(mut self, delays: &[Duration]) -> Self {
    self.call_delays = Some(delays.to_vec());
    self
  }

  /// Put each call's own request id in its result.
  pub fn echoing_ids(mut self) -> Self {
    self.echo_id = true;
    self
  }

  /// Echo each call's own arguments in its result.
  pub fn echoing_arguments(mut self) -> Self {
    self.echo_arguments = true;
    self
  }

  /// Make every `tools/list` page cacheable, so the SDK's client cache would
  /// answer a repeated enumeration without a frame on the wire.
  pub fn cacheable_list(mut self, ttl_ms: u64) -> Self {
    self.list_ttl_ms = Some(ttl_ms);
    self
  }

  /// End the connection right after the handshake.
  pub fn hanging_up(mut self) -> Self {
    self.hangs_up = true;
    self
  }

  /// Give this connection's recorder a retained-frame budget this small.
  pub fn retaining(mut self, bytes: usize) -> Self {
    self.tap_retained = Some(bytes);
    self
  }

  pub fn slow_initialize(mut self, delay: Duration) -> Self {
    self.initialize_delay = Some(delay);
    self
  }

  pub fn refusing(mut self) -> Self {
    self.refuses = true;
    self
  }

  /// Declare the `resources` capability and list exactly these objects.
  pub fn listing(mut self, resources: &[Value]) -> Self {
    self.resources = Some(resources.to_vec());
    self
  }

  /// Declare the `resources` capability with no resources at all.
  pub fn listing_nothing(mut self) -> Self {
    self.resources = Some(Vec::new());
    self
  }

  pub fn templates(mut self, templates: &[Value]) -> Self {
    self.templates = templates.to_vec();
    self
  }

  /// Answer `resources/read` for `uri` with this one content part.
  pub fn reading(mut self, uri: &str, content: Value) -> Self {
    self.reads.insert(uri.to_string(), content);
    self
  }

  /// Answer `resources/read` for `uri` with every one of these content parts, in
  /// response order, as a server that answers a resource in several parts does.
  pub fn reading_parts(mut self, uri: &str, contents: &[Value]) -> Self {
    self
      .reads
      .insert(uri.to_string(), Value::Array(contents.to_vec()));
    self
  }

  /// Use this page size for both resource and template listings.
  pub fn paged_resources(mut self, size: usize) -> Self {
    self.resource_page_size = Some(size);
    self
  }
}

#[derive(Default)]
pub(crate) struct InitializeGate {
  pub entered: Notify,
  pub release: Notify,
}

/// What a test observes about one fixture.
#[derive(Clone, Default)]
pub(crate) struct Handle {
  initializes: Arc<AtomicUsize>,
  lists: Arc<AtomicUsize>,
  calls: Arc<AtomicUsize>,
  cancelled: Arc<AtomicUsize>,
  open: Arc<AtomicUsize>,
  changed: Arc<Notify>,
  resources_changed: Arc<Notify>,
}

impl Handle {
  /// Tell the client the tool list changed, as a server does after a deploy.
  pub fn list_changed(&self) {
    self.changed.notify_one();
  }

  /// Tell the client the resource list changed.
  pub fn resources_changed(&self) {
    self.resources_changed.notify_one();
  }

  pub fn initializes(&self) -> usize {
    self.initializes.load(Ordering::SeqCst)
  }

  /// `tools/list` requests this fixture received, including each page.
  pub fn lists(&self) -> usize {
    self.lists.load(Ordering::SeqCst)
  }

  pub fn calls(&self) -> usize {
    self.calls.load(Ordering::SeqCst)
  }

  /// `notifications/cancelled` frames this fixture received.
  pub fn cancelled(&self) -> usize {
    self.cancelled.load(Ordering::SeqCst)
  }

  /// Connections that are currently open.
  pub fn open(&self) -> usize {
    self.open.load(Ordering::SeqCst)
  }
}

/// The fixture servers one test can start, keyed by the `command` that names them.
#[derive(Default)]
pub(crate) struct Fixtures {
  behaviours: Mutex<BTreeMap<String, Fixture>>,
  handles: Mutex<BTreeMap<String, Handle>>,
  env: Arc<Mutex<BTreeMap<String, String>>>,
}

impl Fixtures {
  pub fn new() -> Self {
    Self::default()
  }

  /// Register the behaviour of the server whose configured `command` is `key`.
  pub fn server(&self, key: &str, fixture: Fixture) -> Handle {
    let handle = Handle::default();
    guard(&self.behaviours).insert(key.to_string(), fixture);
    guard(&self.handles).insert(key.to_string(), handle.clone());
    handle
  }

  pub fn handle(&self, key: &str) -> Handle {
    guard(&self.handles).get(key).cloned().unwrap_or_default()
  }

  /// What the runtime's `${NAME}` expansion finds for `name`.
  pub fn env(&self, name: &str, value: &str) {
    guard(&self.env).insert(name.to_string(), value.to_string());
  }

  /// A runtime whose spawner is these fixtures and whose environment is theirs.
  pub fn runtime(self: &Arc<Self>) -> McpRuntime {
    McpRuntime::with_parts(self.connect(), self.values())
  }

  /// A runtime whose servers report catalog changes into `notices`.
  pub fn runtime_with(self: &Arc<Self>, notices: Arc<crate::notices::Notices>) -> McpRuntime {
    McpRuntime::with_notices_and_parts(self.connect(), self.values(), notices)
  }

  fn connect(self: &Arc<Self>) -> Connect {
    let fixtures = Arc::clone(self);
    Arc::new(
      move |server: McpServer,
            _root: PathBuf,
            catalog: Arc<Catalog>,
            resources: Arc<Resources>,
            tap: Arc<Tap>,
            notice: NoticeContext,
            _env: crate::workspace::Environment| {
        let fixtures = Arc::clone(&fixtures);
        Box::pin(async move {
          fixtures
            .start(&server.command, catalog, resources, tap, notice)
            .await
        })
      },
    )
  }

  fn values(self: &Arc<Self>) -> Env {
    let values = Arc::clone(&self.env);
    Arc::new(move |name: &str| values.lock().unwrap().get(name).cloned())
  }

  async fn start(
    &self,
    key: &str,
    catalog: Arc<Catalog>,
    resources: Arc<Resources>,
    tap: Arc<Tap>,
    notice: NoticeContext,
  ) -> Result<Started, ProtocolError> {
    let Some(fixture) = guard(&self.behaviours).get(key).cloned() else {
      return Err(failure(
        key,
        format!("the fixture has no behaviour registered for {key:?}"),
      ));
    };
    let handle = self.handle(key);
    if fixture.refuses {
      return Err(failure(key, "the fixture refuses to come up".to_string()));
    }
    handle.open.fetch_add(1, Ordering::SeqCst);
    if let Some(bytes) = fixture.tap_retained {
      // A recorder that cannot keep an answer must be reported, not papered
      // over; a small budget is how a test reaches that boundary.
      tap.retain_at_most(bytes);
    }
    let (client, server) = tokio::io::duplex(128 * 1024);
    // The fixture's own task is not part of any assertion: it ends when the
    // connection does, and a test that ends first must not wait for it.
    tokio::spawn(serve(fixture, handle.clone(), server));
    let (reader, writer) = tokio::io::split(client);
    // The same recording wrappers production uses, over an in-process pipe: the
    // fixture exercises the real capture path, not a stand-in for it.
    let transport = AsyncRwTransport::new(
      RecordedRead::new(reader, Arc::clone(&tap)),
      RecordedWrite::new(writer, tap),
    );
    // The production handshake, so a fixture connection is configured exactly
    // as a real one is — including the disabled response cache.
    let service = handshake(transport, CatalogWatcher::new(catalog, resources, notice))
      .await
      .map_err(|error| failure(key, format!("handshake failed: {error}")))?;
    Ok(Started {
      stateful: true,
      service,
      child: None,
      bridge: None,
    })
  }
}

/// A runtime, its fixtures, and the environment its server entries expand against.
pub(crate) struct Harness {
  pub fixtures: Arc<Fixtures>,
  pub runtime: Arc<McpRuntime>,
  /// The result store a bounded call streams into.
  pub streams: Arc<StreamStore>,
}

impl Harness {
  pub fn new() -> Self {
    let fixtures = Arc::new(Fixtures::new());
    let runtime = Arc::new(fixtures.runtime());
    let streams =
      open_store(temp_dir("mcp-harness-streams"), Limits::default()).expect("a result directory");
    Self {
      fixtures,
      runtime,
      streams,
    }
  }

  pub fn server(&self, key: &str, fixture: Fixture) -> Handle {
    self.fixtures.server(key, fixture)
  }

  pub fn handle(&self, key: &str) -> Handle {
    self.fixtures.handle(key)
  }

  pub fn env(&self, name: &str, value: &str) {
    self.fixtures.env(name, value);
  }
}

impl Default for Harness {
  fn default() -> Self {
    Self::new()
  }
}

/// A registered workspace whose `.mcp.json` declares one server per command.
///
/// The command names double as the fixture keys, so a test selects a behaviour by
/// naming it in the configuration.
pub(crate) fn project(label: &str, commands: &[&str]) -> (Arc<Registry>, McpWorkspace) {
  let entries: BTreeMap<&str, Value> = commands
    .iter()
    .map(|command| (*command, json!({ "command": command })))
    .collect();
  project_with(label, json!(entries))
}

/// A registered workspace whose `.mcp.json` declares exactly these entries.
pub(crate) fn project_with(label: &str, entries: Value) -> (Arc<Registry>, McpWorkspace) {
  let dir = temp_dir(label);
  std::fs::write(
    dir.join(".mcp.json"),
    json!({ "mcpServers": entries }).to_string(),
  )
  .expect("write mcp config");
  let registry = Arc::new(Registry::new());
  let info = registry
    .open(&WorkspaceOpenParams {
      path: dir.to_string_lossy().into_owned(),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open the project");
  let workspace = registry.mcp(&info.name).expect("mcp workspace");
  (registry, workspace)
}

/// A node-resident scope whose `[mcp.servers]` table lives in a real
/// `weaved.toml`, so a node reload re-reads the same file a production node
/// would.
pub(crate) fn node_project(label: &str, commands: &[&str]) -> (Arc<Registry>, McpWorkspace) {
  let dir = temp_dir(label);
  let path = dir.join("weaved.toml");
  write_node_servers(&path, commands);
  let servers = crate::config::Config::node_mcp_from_file(&path).expect("node server table");
  let registry = Arc::new(Registry::with_node_mcp(
    crate::config::EnvironmentConfig::default(),
    Some(path),
    servers,
  ));
  let scope = registry.node_mcp();
  (registry, scope)
}

/// Rewrite a node config's `[mcp.servers]` table with one server per command.
pub(crate) fn write_node_servers(path: &Path, commands: &[&str]) {
  let entries: serde_json::Map<String, Value> = commands
    .iter()
    .map(|command| (command.to_string(), json!({ "command": command })))
    .collect();
  write_node_entries(path, Value::Object(entries));
}

/// Rewrite a node config's `[mcp.servers]` table with exactly these entries.
///
/// The JSON entry shape is the workspace entry shape, so a test writes the same
/// declaration a `.mcp.json` would hold and the node parser reads it from TOML.
pub(crate) fn write_node_entries(path: &Path, entries: Value) {
  let entries = entries.as_object().expect("an entry table");
  let mut text = String::new();
  for (name, entry) in entries {
    text.push_str(&format!("[mcp.servers.{name}]\n"));
    text.push_str(&format!(
      "command = {}\n",
      serde_json::to_string(entry.get("command").expect("command")).expect("JSON string")
    ));
    if let Some(enabled) = entry.get("enabled").and_then(Value::as_bool) {
      text.push_str(&format!("enabled = {enabled}\n"));
    }
    if let Some(args) = entry.get("args").and_then(Value::as_array) {
      let args: Vec<String> = args
        .iter()
        .map(|arg| serde_json::to_string(arg).expect("JSON string"))
        .collect();
      text.push_str(&format!("args = [{}]\n", args.join(", ")));
    }
    if let Some(env) = entry.get("env").and_then(Value::as_object) {
      let env: Vec<String> = env
        .iter()
        .map(|(key, value)| {
          format!(
            "{key} = {}",
            serde_json::to_string(value).expect("JSON string")
          )
        })
        .collect();
      text.push_str(&format!("env = {{ {} }}\n", env.join(", ")));
    }
    if let Some(cwd) = entry.get("cwd").and_then(Value::as_str) {
      text.push_str(&format!(
        "cwd = {}\n",
        serde_json::to_string(cwd).expect("JSON string")
      ));
    }
    text.push('\n');
  }
  std::fs::write(path, text).expect("write node config");
}

/// Poll `condition` until it holds, so a test never asserts on a race it created.
pub(crate) async fn eventually(what: &str, mut condition: impl FnMut() -> bool) {
  for _ in 0..400 {
    if condition() {
      return;
    }
    tokio::time::sleep(Duration::from_millis(5)).await;
  }
  panic!("{what} never happened");
}

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
  mutex
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn failure(key: &str, detail: String) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::McpUnavailable,
    format!("fixture {key} cannot be started: {detail}"),
  )
  .with_data(json!({ "reason": REASON_MCP_START_FAILED, "server": key }))
}

/// One fixture's server loop: answer what the client sends, push what the test asks.
async fn serve(fixture: Fixture, handle: Handle, channel: DuplexStream) {
  let (reader, writer) = tokio::io::split(channel);
  let writer: Writer = Arc::new(tokio::sync::Mutex::new(writer));
  let changed = Arc::clone(&handle.changed);
  let resources_changed = Arc::clone(&handle.resources_changed);
  let mut lines = BufReader::new(reader).lines();
  let mut seen = 0usize;
  loop {
    tokio::select! {
        line = lines.next_line() => {
            let Ok(Some(line)) = line else { break };
            seen += 1;
            answer(&fixture, &handle, &writer, &line).await;
            // The initialized notification is the last frame of the handshake;
            // hanging up after it ends a started connection rather than a
            // starting one.
            if fixture.hangs_up && seen > 1 {
                // The connection ends without anybody asking: no error frame,
                // no close, just a server that is gone.
                break;
            }
        }
        () = changed.notified() => {
            write_line(&writer, json!({
                "jsonrpc": "2.0",
                "method": "notifications/tools/list_changed",
            })).await;
        }
        () = resources_changed.notified() => {
            write_line(&writer, json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/list_changed",
            })).await;
        }
    }
  }
  handle.open.fetch_sub(1, Ordering::SeqCst);
}

type Writer = Arc<tokio::sync::Mutex<WriteHalf<DuplexStream>>>;

async fn answer(fixture: &Fixture, handle: &Handle, writer: &Writer, line: &str) {
  let Ok(message) = serde_json::from_str::<Value>(line) else {
    return;
  };
  let id = message.get("id").cloned();
  let method = message
    .get("method")
    .and_then(Value::as_str)
    .unwrap_or_default();
  match method {
    "initialize" => {
      handle.initializes.fetch_add(1, Ordering::SeqCst);
      if let Some(gate) = &fixture.initialize_gate {
        gate.entered.notify_one();
        gate.release.notified().await;
      }
      if let Some(delay) = fixture.initialize_delay {
        tokio::time::sleep(delay).await;
      }
      let mut capabilities = json!({ "tools": { "listChanged": true } });
      if fixture.resources.is_some() {
        capabilities["resources"] = json!({ "listChanged": true, "subscribe": false });
      }
      respond(
        writer,
        id,
        json!({
            "protocolVersion": "2025-06-18",
            "capabilities": capabilities,
            "serverInfo": { "name": "fixture", "version": "0.0.0" },
        }),
      )
      .await;
    }
    "tools/list" => {
      handle.lists.fetch_add(1, Ordering::SeqCst);
      let mut result = list_page(&message, "tools", &fixture.tools, fixture.page_size);
      if fixture.tool_cursor_cycle && result.get("nextCursor").is_none() {
        result["nextCursor"] = json!("1");
      }
      if let Some(ttl) = fixture.list_ttl_ms {
        // A fresh, cacheable page is what lets the SDK's own client answer
        // a repeated enumeration without a frame on the wire.
        result["ttlMs"] = json!(ttl);
        result["cacheScope"] = json!("public");
      }
      respond(writer, id, result).await;
    }
    "tools/call" => {
      let nth = handle.calls.fetch_add(1, Ordering::SeqCst);
      let mut result = fixture.call_result.clone();
      if fixture.echo_id
        && let Some(id) = id.clone()
      {
        result["echoedId"] = id;
      }
      if fixture.echo_arguments {
        result["echoedArguments"] = message
          .get("params")
          .and_then(|params| params.get("arguments"))
          .cloned()
          .unwrap_or_else(|| json!({}));
      }
      let delay = fixture
        .call_delays
        .as_ref()
        .map(|delays| {
          delays
            .get(nth)
            .or(delays.last())
            .copied()
            .unwrap_or_default()
        })
        .or(fixture.call_delay);
      match delay {
        // The delay must not stop this loop from reading, or a cancelled
        // call could not be observed while it is still pending.
        Some(delay) => {
          let writer = Arc::clone(writer);
          tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            respond(&writer, id, result).await;
          });
        }
        None => respond(writer, id, result).await,
      }
    }
    "resources/list" | "resources/templates/list" => {
      let Some(resources) = &fixture.resources else {
        respond_error(writer, id, -32601, "no resources capability".to_string()).await;
        return;
      };
      let (key, items) = if method == "resources/list" {
        ("resources", resources)
      } else {
        ("resourceTemplates", &fixture.templates)
      };
      let result = list_page(&message, key, items, fixture.resource_page_size);
      respond(writer, id, result).await;
    }
    "resources/read" => {
      let uri = message["params"]["uri"].as_str().unwrap_or_default();
      match fixture.reads.get(uri) {
        Some(Value::Array(contents)) => {
          respond(writer, id, json!({ "contents": contents })).await;
        }
        Some(content) => respond(writer, id, json!({ "contents": [content] })).await,
        None => respond_error(writer, id, -32002, format!("no resource {uri}")).await,
      }
    }
    "notifications/cancelled" => {
      handle.cancelled.fetch_add(1, Ordering::SeqCst);
    }
    _ if id.is_none() => {}
    other => {
      respond_error(
        writer,
        id,
        -32601,
        format!("the fixture has no method {other}"),
      )
      .await;
    }
  }
}

fn list_page(request: &Value, key: &str, items: &[Value], size: Option<usize>) -> Value {
  let cursor = request["params"]["cursor"]
    .as_str()
    .and_then(|cursor| cursor.parse::<usize>().ok())
    .unwrap_or(0);
  let size = size.unwrap_or_else(|| items.len().max(1));
  let start = (cursor * size).min(items.len());
  let end = (start + size).min(items.len());
  let mut result = json!({ (key): &items[start..end] });
  if end < items.len() {
    result["nextCursor"] = json!((cursor + 1).to_string());
  }
  result
}

async fn respond(writer: &Writer, id: Option<Value>, result: Value) {
  let Some(id) = id else {
    return;
  };
  write_line(
    writer,
    json!({ "jsonrpc": "2.0", "id": id, "result": result }),
  )
  .await;
}

async fn respond_error(writer: &Writer, id: Option<Value>, code: i64, message: String) {
  let Some(id) = id else {
    return;
  };
  write_line(
    writer,
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    }),
  )
  .await;
}

async fn write_line(writer: &Writer, message: Value) {
  let mut line = serde_json::to_string(&message).expect("fixture message");
  line.push('\n');
  let mut writer = writer.lock().await;
  let _ = writer.write_all(line.as_bytes()).await;
  let _ = writer.flush().await;
}
