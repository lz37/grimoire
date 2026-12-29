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
  ready: oneshot::Receiver<Result<bool, String>>,
  task: tokio::task::JoinHandle<()>,
}

impl Bridge {
  /// Wait for the startup exchange to finish successfully or report its
  /// sanitized cause.
  pub(crate) async fn ready(&mut self) -> Result<bool, String> {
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
  ready: Mutex<Option<oneshot::Sender<Result<bool, String>>>>,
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
        self.finish_startup(Ok(
          self.legacy
            || self
              .negotiated
              .get()
              .is_some_and(|headers| headers.contains_key(SESSION)),
        ));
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

  fn finish_startup(&self, result: Result<bool, String>) {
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
      self.finish_startup(Ok(false));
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
mod tests;
