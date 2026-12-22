//! A connection-scoped bridge from rmcp's recorded JSON lines to MCP HTTP.
//! Only HTTP framing changes: SDK messages (including unknown fields) are never
//! reconstructed from the SDK model. No POST is retried or redirected.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::prelude::{BASE64_STANDARD, Engine as _};
use futures_util::future::{AbortHandle, Abortable, BoxFuture};
use futures_util::stream::{FuturesUnordered, StreamExt};
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, RequestBuilder, Response, StatusCode, redirect};
use rmcp::transport::async_rw::DEFAULT_MAX_LINE_LENGTH;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, WriteHalf};
use tokio::sync::{mpsc, oneshot};
use tokio_util::bytes::{Buf, Bytes};
use url::{Host, Url};

const FRAME_LIMIT: usize = DEFAULT_MAX_LINE_LENGTH - 1; // reserve the line terminator
const MAX_EXCHANGES: usize = 64;
const MAX_CONTROL_EXCHANGES: usize = 16;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const SSE: &str = "text/event-stream";
const JSON: &str = "application/json";
const SESSION: &str = "mcp-session-id";
const VERSION: &str = "mcp-protocol-version";

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Endpoint {
  pub(crate) url: Url,
  pub(crate) headers: BTreeMap<String, String>,
  pub(crate) legacy_sse: bool,
  pub(crate) allow_insecure_http: bool,
}

impl fmt::Debug for Endpoint {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    f.debug_struct("Endpoint")
      .field("legacy_sse", &self.legacy_sse)
      .field("allow_insecure_http", &self.allow_insecure_http)
      .finish_non_exhaustive()
  }
}

pub(crate) fn is_authorization_header(name: &str) -> bool {
  let name = name.to_ascii_lowercase();
  [
    "auth",
    "token",
    "cookie",
    "secret",
    "key",
    "credential",
    "password",
    "signature",
  ]
  .iter()
  .any(|part| name.contains(part))
}

impl Endpoint {
  /// Configuration validates references before expansion; connect checks the
  /// resolved values again, never consulting another scope's environment.
  pub(crate) fn validate(&self) -> Result<(), String> {
    self.checked_headers().map(drop)
  }

  fn checked_headers(&self) -> Result<HeaderMap, String> {
    if !matches!(self.url.scheme(), "http" | "https")
      || self.url.host().is_none()
      || !self.url.username().is_empty()
      || self.url.password().is_some()
      || self.url.fragment().is_some()
    {
      return Err("MCP url must be absolute HTTP(S) without credentials or fragment".into());
    }
    let (local, private) = match self.url.host() {
      Some(Host::Ipv4(ip)) => (ip.is_loopback(), ip.is_private()),
      Some(Host::Ipv6(ip)) => (ip.is_loopback(), ip.is_unique_local()),
      Some(Host::Domain(name)) => (name.eq_ignore_ascii_case("localhost"), false),
      None => return Err("MCP url requires a host".into()),
    };
    let plaintext = self.url.scheme() == "http" && !local;
    if plaintext && !(private && self.allow_insecure_http) {
      return Err(
        "MCP url requires HTTPS except loopback or a private IP with allowInsecureHttp".into(),
      );
    }
    let mut headers = HeaderMap::new();
    for (key, value) in &self.headers {
      let name = HeaderName::from_bytes(key.as_bytes()).map_err(|_| "invalid MCP header name")?;
      if headers.contains_key(&name)
        || name.as_str().starts_with("mcp-")
        || matches!(
          name.as_str(),
          "accept"
            | "content-type"
            | "content-length"
            | "content-encoding"
            | "transfer-encoding"
            | "host"
            | "origin"
            | "connection"
            | "keep-alive"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "upgrade"
            | "last-event-id"
            | "proxy-authorization"
            | "expect"
        )
      {
        return Err("duplicate or reserved MCP header".into());
      }
      if plaintext && (is_authorization_header(name.as_str()) || value.contains("${")) {
        return Err("credential headers require HTTPS or loopback".into());
      }
      let mut value = HeaderValue::from_str(value).map_err(|_| "invalid MCP header value")?;
      value.set_sensitive(true);
      headers
        .try_insert(name, value)
        .map_err(|_| "too many MCP headers")?;
    }
    Ok(headers)
  }
}

fn build_client(headers: HeaderMap) -> Result<Client, String> {
  Client::builder()
    .default_headers(headers)
    .no_proxy()
    .connect_timeout(CONNECT_TIMEOUT)
    .redirect(redirect::Policy::none())
    .retry(reqwest::retry::never())
    .build()
    .map_err(|_| "cannot create MCP HTTP client".into())
}

fn resolve_legacy_endpoint(original: &Url, data: &[u8]) -> Result<Url, String> {
  let text = std::str::from_utf8(data)
    .map_err(|_| "invalid legacy MCP endpoint")?
    .trim();
  let url = original
    .join(text)
    .map_err(|_| "invalid legacy MCP endpoint")?;
  if text.is_empty()
    || url.origin() != original.origin()
    || url.fragment().is_some()
    || !url.username().is_empty()
    || url.password().is_some()
  {
    return Err("legacy MCP requires a same-origin message endpoint without credentials".into());
  }
  Ok(url)
}

fn media_type(response: &Response, expected: &str) -> bool {
  response
    .headers()
    .get(CONTENT_TYPE)
    .and_then(|v| v.to_str().ok())
    .and_then(|s| s.split(';').next())
    .is_some_and(|s| s.trim().eq_ignore_ascii_case(expected))
}

fn status_message(status: StatusCode) -> String {
  let kind = match status.as_u16() {
    401 | 403 => "authentication failed",
    _ => "request rejected",
  };
  format!("MCP {kind} (HTTP {})", status.as_u16())
}

async fn legacy_stream(client: &Client, url: &Url) -> Result<(Url, Events), String> {
  let response = client
    .get(url.clone())
    .header(ACCEPT, SSE)
    .send()
    .await
    .map_err(|_| "legacy MCP connection failed")?;
  if response.status() != StatusCode::OK {
    return Err(status_message(response.status()));
  }
  let mut events = Events::new(response).map_err(|_| "legacy MCP requires an event stream")?;
  let Some(event) = events
    .next()
    .await
    .map_err(|_| "invalid legacy MCP stream")?
  else {
    return Err("legacy MCP stream ended before endpoint".into());
  };
  if event.kind != b"endpoint" {
    return Err("legacy MCP requires an endpoint event first".into());
  }
  Ok((resolve_legacy_endpoint(url, &event.data)?, events))
}

/// Dropping the SDK pipe stops all exchanges. Graceful reloads also await the
/// returned bridge handle, so the old session is released before replacement.
pub(crate) async fn connect(endpoint: &Endpoint) -> Result<(DuplexStream, Bridge), String> {
  let client = build_client(endpoint.checked_headers()?)?;
  // Do not spawn anything until a cancellable legacy handshake has succeeded.
  let (url, stream) = if endpoint.legacy_sse {
    let (url, events) =
      tokio::time::timeout(CONNECT_TIMEOUT, legacy_stream(&client, &endpoint.url))
        .await
        .map_err(|_| "legacy MCP handshake timed out")??;
    (url, Some(events))
  } else {
    (endpoint.url.clone(), None)
  };
  let (sdk, bridge) = tokio::io::duplex(128 * 1024);
  let (read, write) = tokio::io::split(bridge);
  let (output, frames) = mpsc::channel(1);
  let (ready, ready_rx) = oneshot::channel();
  let connection = Connection {
    client,
    url,
    legacy: stream.is_some(),
    negotiated: OnceLock::new(),
    output,
    ready: Mutex::new(Some(ready)),
  };
  let stopped = tokio::spawn(async move {
    let (tx, rx) = mpsc::channel(1);
    let outgoing = async move {
      let mut reader = BufReader::new(read);
      loop {
        let mut line = Vec::new();
        let mut limited = (&mut reader).take(DEFAULT_MAX_LINE_LENGTH as u64);
        if limited.read_until(b'\n', &mut line).await.is_err() || line.pop() != Some(b'\n') {
          return;
        }
        if tx.send(line).await.is_err() {
          return;
        }
      }
    };
    // One owner, including pending POSTs, standalone streams and blocked writes.
    // EOF from rmcp cancels the entire set even while upstream is silent.
    tokio::select! {
      biased;
      () = outgoing => (),
      _ = connection.run(rx, stream) => (),
      _ = deliver(write, frames) => (),
    }
    connection.terminate().await;
  });
  Ok((
    sdk,
    Bridge {
      ready: ready_rx,
      task: stopped,
    },
  ))
}

/// The network bridge behind a started SDK transport. Startup completes only
/// once the bridge has observed the protocol's final handshake exchange over
/// HTTP, so a rejected or blocked notification cannot be reported as running.
pub(crate) struct Bridge {
  ready: oneshot::Receiver<Result<(), String>>,
  task: tokio::task::JoinHandle<()>,
}

impl Bridge {
  /// Wait for the startup exchange to finish successfully or report its
  /// sanitized cause.
  pub(crate) async fn ready(&mut self) -> Result<(), String> {
    match (&mut self.ready).await {
      Ok(result) => result,
      Err(_) => Err("MCP connection closed during startup".into()),
    }
  }

  /// Take an already-recorded startup failure, if the bridge reported one
  /// before the SDK surfaced its own transport error for the same failure.
  pub(crate) fn startup_failure(&mut self) -> Option<String> {
    match self.ready.try_recv() {
      Ok(Err(detail)) => Some(detail),
      _ => None,
    }
  }

  /// Hand the live bridge task to the connection owner.
  pub(crate) fn into_task(self) -> tokio::task::JoinHandle<()> {
    self.task
  }
}

// Aborting one HTTP exchange must not leave half of a large JSON line in
// rmcp's reader. Only dropping the whole connection may interrupt this write.
struct Delivery {
  bytes: Vec<u8>,
  written: oneshot::Sender<()>,
}

async fn deliver(
  mut output: WriteHalf<DuplexStream>,
  mut frames: mpsc::Receiver<Delivery>,
) -> std::io::Result<()> {
  while let Some(frame) = frames.recv().await {
    output.write_all(&frame.bytes).await?;
    output.write_all(b"\n").await?;
    let _ = frame.written.send(());
  }
  Ok(())
}

struct Connection {
  client: Client,
  url: Url,
  legacy: bool,
  negotiated: OnceLock<HeaderMap>,
  output: mpsc::Sender<Delivery>,
  ready: Mutex<Option<oneshot::Sender<Result<(), String>>>>,
}

// No upstream text is returned as a transport diagnostic. The exception is an
// actual RPC response, which is recorded and decoded by the SDK unchanged.
type WireResult<T> = Result<T, ()>;
type Exchange<'a> = BoxFuture<'a, WireResult<Option<Value>>>;

impl Connection {
  async fn run(&self, mut rx: mpsc::Receiver<Vec<u8>>, legacy: Option<Events>) -> WireResult<()> {
    let mut pending: FuturesUnordered<Exchange<'_>> = FuturesUnordered::new();
    let mut active = HashMap::<Value, AbortHandle>::new();
    if let Some(events) = legacy {
      pending.push(Box::pin(self.listen(events, true)));
    }
    loop {
      let raw = tokio::select! {
        biased;
        Some(done) = pending.next(), if !pending.is_empty() => {
          if let Some(id) = done? { active.remove(&id); }
          continue;
        }
        line = rx.recv() => line.ok_or(())?,
      };
      let message: Value = serde_json::from_slice(&raw).map_err(|_| ())?;
      let method = message.get("method").and_then(Value::as_str);
      let id = method.and(message.get("id")).cloned();
      let cancelled = method == Some("notifications/cancelled");
      if cancelled {
        // Modern HTTP cancellation is a disconnect of this request only.
        // Older revisions additionally expect the MCP cancellation notification.
        if let Some(request) = message.pointer("/params/requestId")
          && let Some(handle) = active.remove(request)
        {
          handle.abort();
        }
        if !self.legacy && self.negotiated.get().is_none() {
          continue;
        }
      }
      if method == Some("notifications/initialized") {
        // The SDK may issue the first real request immediately. Do not let it
        // overtake the notification that completes the handshake.
        let post = self.request(&message)?.body(raw);
        if let Err(detail) = self.initialized(post).await {
          self.finish_startup(Err(detail));
          return Err(());
        }
        self.finish_startup(Ok(()));
        if !self.legacy {
          pending.push(Box::pin(self.get_stream()));
        }
        continue;
      }
      let control = method.is_none() || cancelled;
      if !control
        && (active.len() >= MAX_EXCHANGES || pending.len() >= MAX_EXCHANGES + MAX_CONTROL_EXCHANGES)
      {
        // Never tear down unrelated exchanges or queue a replay for an excess
        // ordinary call: reject it locally with its request id.
        if let Some(id) = &id {
          self.reject_busy(id).await?;
        }
        continue;
      }
      if control && pending.len() >= MAX_EXCHANGES + MAX_CONTROL_EXCHANGES {
        // A cancellation or client response still has a bounded allowance so
        // control traffic cannot grow the exchange set without limit.
        continue;
      }
      let post = self.request(&message)?.body(raw);
      let discover = method == Some("server/discover");
      let initialize = method == Some("initialize");
      let (abort, register) = AbortHandle::new_pair();
      if let Some(id) = &id {
        active.insert(id.clone(), abort);
      }
      pending.push(Box::pin(async move {
        let exchange = self.post(post, id.as_ref(), initialize, discover);
        // A best-effort cancellation POST can itself fail. It must not take
        // down a different in-flight request or trigger a replay.
        if let Ok(result) = Abortable::new(exchange, register).await
          && !cancelled
        {
          result?;
        }
        Ok(id)
      }));
    }
  }

  fn request(&self, message: &Value) -> WireResult<RequestBuilder> {
    let mut post = self
      .client
      .post(self.url.clone())
      .header(ACCEPT, "application/json, text/event-stream")
      .header(CONTENT_TYPE, JSON);
    if self.legacy {
      return Ok(post);
    }
    if let Some(headers) = self.negotiated.get() {
      return Ok(post.headers(headers.clone()));
    }
    let params = &message["params"];
    if let Some(version) = params["_meta"]["io.modelcontextprotocol/protocolVersion"].as_str() {
      let method = message["method"].as_str().ok_or(())?;
      post = post.header(VERSION, version).header("mcp-method", method);
      let name = match method {
        "tools/call" | "prompts/get" => params["name"].as_str(),
        "resources/read" => params["uri"].as_str(),
        _ => None,
      };
      if let Some(name) = name {
        let encoded;
        let name = if name.trim() != name
          || !name.bytes().all(|b| (32..=126).contains(&b))
          || (name.starts_with("=?base64?") && name.ends_with("?="))
        {
          encoded = format!("=?base64?{}?=", BASE64_STANDARD.encode(name));
          &encoded
        } else {
          name
        };
        post = post.header("mcp-name", name);
      }
    }
    Ok(post)
  }

  async fn post(
    &self,
    post: RequestBuilder,
    id: Option<&Value>,
    initialize: bool,
    discover: bool,
  ) -> WireResult<()> {
    let response = post.send().await.map_err(|_| ())?;
    let status = response.status();
    if !status.is_success() {
      let id = id.ok_or(())?;
      if discover && matches!(status.as_u16(), 400 | 404) {
        return self.discovery_error(response, id).await;
      }
      self.http_error(id, status, -32000).await?;
      // Auto treats many RPC errors as a legacy signal. End the connection
      // before it can issue initialize on an auth failure or arbitrary 4xx.
      return if discover
        || (status == StatusCode::NOT_FOUND
          && self
            .negotiated
            .get()
            .is_some_and(|h| h.contains_key(SESSION)))
      {
        Err(())
      } else {
        Ok(())
      };
    }
    if self.legacy || id.is_none() {
      return Ok(());
    }
    let id = id.ok_or(())?;
    let mut session = if initialize {
      response.headers().get(SESSION).cloned()
    } else {
      None
    };
    if media_type(&response, JSON) {
      let body = body(response).await?;
      if !self
        .receive(body, id, initialize, discover, &mut session)
        .await?
      {
        return Err(());
      }
      return Ok(());
    }
    let mut events = Events::new(response)?;
    while let Some(event) = events.next().await? {
      if event.message()
        && self
          .receive(event.data, id, initialize, discover, &mut session)
          .await?
      {
        return Ok(());
      }
    }
    // The call may have run: fail the pipe, never resubmit a POST.
    Err(())
  }

  fn finish_startup(&self, result: Result<(), String>) {
    let sender = crate::sync::lock(&self.ready).take();
    if let Some(sender) = sender {
      let _ = sender.send(result);
    }
  }

  async fn initialized(&self, post: RequestBuilder) -> Result<(), String> {
    let response = post
      .timeout(CONNECT_TIMEOUT)
      .send()
      .await
      .map_err(|_| "MCP initialized notification failed".to_string())?;
    if response.status().is_success() {
      Ok(())
    } else {
      Err(status_message(response.status()))
    }
  }

  async fn reject_busy(&self, id: &Value) -> WireResult<()> {
    let rpc = json!({"jsonrpc":"2.0", "id":id, "error":{
      "code":-32000, "message":"MCP bridge is at capacity"
    }});
    self.write(serde_json::to_vec(&rpc).map_err(|_| ())?).await
  }

  async fn discovery_error(&self, response: Response, id: &Value) -> WireResult<()> {
    let status = response.status();
    let bytes = body(response).await?;
    // Only a discovery probe may negotiate an older HTTP lifecycle. Preserve
    // modern rejections for rmcp, including supported-version information.
    let code = serde_json::from_slice::<Value>(&bytes)
      .ok()
      .and_then(|v| v["error"]["code"].as_i64());
    if matches!(code, Some(-32022..=-32020)) {
      return self.write(bytes).await;
    }
    if status == StatusCode::BAD_REQUEST || code == Some(-32601) {
      return self.http_error(id, status, -32601).await;
    }
    self.http_error(id, status, -32000).await?;
    Err(())
  }

  async fn http_error(&self, id: &Value, status: StatusCode, code: i32) -> WireResult<()> {
    let rpc = json!({"jsonrpc":"2.0", "id":id, "error":{
      "code":code, "message":status_message(status), "data":{"http_status":status.as_u16()}
    }});
    self.write(serde_json::to_vec(&rpc).map_err(|_| ())?).await
  }

  async fn receive(
    &self,
    bytes: Vec<u8>,
    id: &Value,
    initialize: bool,
    discover: bool,
    session: &mut Option<HeaderValue>,
  ) -> WireResult<bool> {
    let frame: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
    let answer = frame.get("method").is_none();
    if answer {
      if frame.get("id") != Some(id)
        || (frame.get("result").is_none() && frame.get("error").is_none())
      {
        return Err(());
      }
      if initialize
        && let Some(version) = frame
          .pointer("/result/protocolVersion")
          .and_then(Value::as_str)
      {
        let mut headers = HeaderMap::new();
        headers.insert(VERSION, HeaderValue::from_str(version).map_err(|_| ())?);
        if let Some(mut token) = session.take() {
          if token.is_empty() || !token.as_bytes().iter().all(u8::is_ascii_graphic) {
            return Err(());
          }
          token.set_sensitive(true);
          headers.insert(SESSION, token);
        }
        self.negotiated.set(headers).map_err(|_| ())?;
      }
    }
    let successful =
      answer && frame.get("result").is_some() && frame.get("error").is_none_or(Value::is_null);
    drop(frame);
    self.write(bytes).await?;
    if discover && successful {
      self.finish_startup(Ok(()));
    }
    Ok(answer)
  }

  async fn terminate(self) {
    let Some(headers) = self
      .negotiated
      .into_inner()
      .filter(|h| h.contains_key(SESSION))
    else {
      return;
    };
    // DELETE is best-effort (servers may return 405). Reuse only this client's
    // configured credentials and the negotiated version and session headers.
    let _ = self
      .client
      .delete(self.url)
      .headers(headers)
      .timeout(Duration::from_secs(1))
      .send()
      .await;
  }

  async fn get_stream(&self) -> WireResult<Option<Value>> {
    let headers = self.negotiated.get().ok_or(())?;
    let response = self
      .client
      .get(self.url.clone())
      .header(ACCEPT, SSE)
      .headers(headers.clone())
      .send()
      .await
      .map_err(|_| ())?;
    if response.status() == StatusCode::METHOD_NOT_ALLOWED {
      return Ok(None);
    }
    self.listen(Events::new(response)?, false).await
  }

  async fn listen(&self, mut events: Events, legacy: bool) -> WireResult<Option<Value>> {
    while let Some(event) = events.next().await? {
      if event.message() {
        let message: Value = serde_json::from_slice(&event.data).map_err(|_| ())?;
        if !legacy && message.get("method").is_none() {
          return Err(());
        }
        drop(message);
        self.write(event.data).await?;
      }
    }
    if legacy { Err(()) } else { Ok(None) }
  }

  async fn write(&self, mut bytes: Vec<u8>) -> WireResult<()> {
    // Already-validated JSON cannot have literal CR/LF in strings. Replace only
    // external line breaks, leaving all tokens and unknown members intact.
    for byte in &mut bytes {
      if matches!(*byte, b'\n' | b'\r') {
        *byte = b' ';
      }
    }
    let (written, done) = oneshot::channel();
    self
      .output
      .send(Delivery { bytes, written })
      .await
      .map_err(|_| ())?;
    done.await.map_err(|_| ())
  }
}

async fn body(mut response: Response) -> WireResult<Vec<u8>> {
  let mut data = Vec::new();
  while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
    if data.len().saturating_add(chunk.len()) > FRAME_LIMIT {
      return Err(());
    }
    data.extend_from_slice(&chunk);
  }
  Ok(data)
}

#[derive(Default)]
struct Event {
  kind: Vec<u8>,
  data: Vec<u8>,
}

impl Event {
  fn message(&self) -> bool {
    !self.data.is_empty() && (self.kind.is_empty() || self.kind == b"message")
  }
}

/// Incremental SSE, including CRLF across chunks, split UTF-8 and multiline data.
/// A truncated event at EOF is never dispatched as a response.
struct Events {
  response: Response,
  chunk: Bytes,
  line: Vec<u8>,
  first: bool,
  cr: bool,
}

impl Events {
  fn new(response: Response) -> WireResult<Self> {
    if response.status() != StatusCode::OK || !media_type(&response, SSE) {
      return Err(());
    }
    Ok(Self {
      response,
      chunk: Bytes::new(),
      line: Vec::new(),
      first: true,
      cr: false,
    })
  }

  async fn next(&mut self) -> WireResult<Option<Event>> {
    let mut event = Event::default();
    let mut data = false;
    loop {
      if self.chunk.is_empty() {
        let Some(chunk) = self.response.chunk().await.map_err(|_| ())? else {
          return Ok(None);
        };
        self.chunk = chunk;
        continue;
      }
      if std::mem::take(&mut self.cr) && self.chunk[0] == b'\n' {
        self.chunk.advance(1);
        continue;
      }
      let end = self.chunk.iter().position(|b| matches!(*b, b'\r' | b'\n'));
      let take = end.unwrap_or(self.chunk.len());
      if self.line.len().saturating_add(take) > FRAME_LIMIT {
        return Err(());
      }
      self.line.extend_from_slice(&self.chunk[..take]);
      self.chunk.advance(take);
      if end.is_none() {
        continue;
      }
      self.cr = self.chunk.get_u8() == b'\r';
      let line = if std::mem::take(&mut self.first) {
        self
          .line
          .strip_prefix(b"\xef\xbb\xbf")
          .unwrap_or(&self.line)
      } else {
        &self.line
      };
      if line.is_empty() {
        self.line.clear();
        if data {
          return Ok(Some(event));
        }
        event.kind.clear();
        continue;
      }
      let mut fields = line.splitn(2, |b| *b == b':');
      let key = fields.next().ok_or(())?;
      let value = fields.next().unwrap_or_default();
      let value = value.strip_prefix(b" ").unwrap_or(value);
      match key {
        b"event" => {
          if value.len() > 256 {
            return Err(());
          }
          event.kind.clear();
          event.kind.extend_from_slice(value);
        }
        b"data" => {
          if event.data.len() + usize::from(data) + value.len() > FRAME_LIMIT {
            return Err(());
          }
          if data {
            event.data.push(b'\n');
          }
          data = true;
          event.data.extend_from_slice(value);
        }
        _ => (),
      }
      self.line.clear();
    }
  }
}

#[cfg(test)]
mod tests {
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
}
