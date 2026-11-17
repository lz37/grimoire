//! The WASM bridge over [`result_core`].
//!
//! Every rule a stored result obeys — the JSONL records, the `<epoch>-<counter>`
//! id, folding, the tail, `Y`/`Yp`/`D`, paging with its checkpoints and
//! `next_selector`, the idle/absolute/quota sweep — lives in `result-core`. This
//! crate adds only the two things a host has and the core may not: a synchronous
//! storage port over JS callbacks, and the JSON/byte framing of the exported
//! surface. It never parses a record, never plans a page, and never keeps a second
//! copy of the retention rules.
//!
//! # Handles
//!
//! A host cannot hold a Rust `Arc`, so the exports name live objects by `u32`:
//! `open_store` answers a store handle, `stream_*` constructors answer a stream
//! handle, and every later call takes one. Handles are `index + 1`, so `0` is never
//! valid. [`registry`] owns the tables.
//!
//! # Why the ports are `Send + Sync`
//!
//! `result-core` requires `Storage: Send + Sync` and `Host: Send + Sync`, and a JS
//! value is neither. The bridge therefore keeps the JS callbacks in a thread-local
//! table ([`bridge`]) and gives the core an index into it; nothing in this crate
//! is `unsafe`, and no `Send`/`Sync` is ever asserted for a JS value.
//!
//! # Framing
//!
//! Small answers are JSON strings. A page's text and a channel tail are byte
//! bodies in a `[u32 LE header length][header JSON][body]` frame, so a host never
//! re-encodes a body as JSON and never parses a result record.
//!
//! # Failures
//!
//! Every `Err` is the native protocol projection `{ code, message, data? }`, which
//! the host raises as the same `CoreError` the node would have produced. A failure
//! the host itself reported keeps the host's message and payload, and its own code
//! selects the `io::ErrorKind` the projection is derived from — so no adapter can
//! hand a consumer a code the protocol does not define.
//!
//! # Lifecycle
//!
//! The host drives four separate operations, and none of them is the others:
//!
//! * **`open_store`** reads the namespace's epoch, bumps it, and *seals* every file
//!   a previous process left open with a `node-shutdown` record — at the one moment
//!   nothing can still be writing it. A restart therefore never exposes an open file
//!   from a previous life.
//! * **`store_sweep`** is the janitor decision, not a timer: the host calls it from
//!   its own interval, the clock comes from the injected `host.nowMs`, and only
//!   closed results are ever removed.
//! * **`stream_finish`** closes one result (its `end` record) and reports the facts.
//!   A stream released without it leaves an open file for the next `open_store` to
//!   seal.
//! * **`store_release` / `stream_release`** drop handles: every JS file handle the
//!   bridge held is closed and every callback becomes unreachable, and no file is
//!   deleted. `store_release` releases every stream created from that store.
//!
//! Deleting a result is the janitor's job (`store_sweep`); a dispose is only the
//! host letting go.

mod bridge;
mod ports;
mod registry;
pub mod wire;

use std::io;
use std::sync::Arc;

use result_core::{Channel, EndReason, Limits, Store, Stream, sweep};
use serde::Serialize;
use wasm_bindgen::prelude::*;

use crate::bridge::{Bridge, JsCalls};
use crate::ports::{Backend, BridgeHost};
use crate::wire::{
  EpochView, FileView, LimitsView, ListView, OpenConfig, ResolveView, StreamIdView,
  StreamStateView, SweepView, VerdictView, failure, from_wire, io_failure,
};

/// Open one host store: read the epoch, bump it, and seal what a previous process
/// left open.
///
/// `config_json` is `{ "limits": { … } }`; every limit field is optional and an
/// absent one keeps the core's default. `bridge` is the host's synchronous storage
/// and clock adapter, documented on [`JsCalls`]:
///
/// ```js
/// {
///   storage: { create, replace, append, open, len, rename, remove, touch, scan },
///   append: { write, sync, close },
///   source: { read, seek, close },
///   host: { nowMs, warn },
/// }
/// ```
///
/// The answer is `{ epoch, limits }`: the epoch this process uses, so a host can
/// tell that a restart bumped it.
///
/// # Errors
///
/// `bad_frame` for an input that is not the declared shape or for limits the core
/// refuses; otherwise the host failure that blocked the open.
#[wasm_bindgen]
pub fn open_store(config_json: &str, bridge: JsValue) -> Result<u32, String> {
  let config: OpenConfig = serde_json::from_str(config_json).map_err(|error| {
    failure(
      "bad_frame",
      format!("invalid result-core-wasm open config: {error}"),
    )
  })?;
  let mut limits = Limits::default();
  config.limits.apply(&mut limits);
  let calls = JsCalls::install(&bridge).map_err(|error| io_failure(&io::Error::other(error)))?;
  let bridge = Bridge::install(calls);
  let store = open_with(bridge, limits).map_err(|error| io_failure(&error))?;
  Ok(registry::insert_store(store))
}

/// The epoch this store opened with, and the limits it enforces.
///
/// # Errors
///
/// `bad_frame` for an unknown store handle.
#[wasm_bindgen]
pub fn store_epoch(store: u32) -> Result<String, String> {
  let store = store_of(store)?;
  encoded(&EpochView {
    epoch: store.epoch(),
    limits: LimitsView::from(store.limits()),
  })
}

/// Resolve one model-visible id inside one agent's results.
///
/// The id shape is checked rather than trusted, exactly as the node checks it; a
/// separator in it cannot address something outside the namespace.
///
/// # Errors
///
/// `gone` when the id names nothing this agent holds, `bad_frame` for an id that is
/// not a result id at all, or the host failure that blocked the lookup.
#[wasm_bindgen]
pub fn store_resolve(store: u32, agent: Option<String>, id: &str) -> Result<String, String> {
  let store = store_of(store)?;
  let key = store
    .resolve(agent.as_deref(), id)
    .map_err(|error| io_failure(&error))?;
  encoded(&ResolveView {
    key: key.as_str().to_string(),
  })
}

/// Every result this agent still holds on this host, oldest first.
///
/// # Errors
///
/// The host failure that blocked the listing.
#[wasm_bindgen]
pub fn store_list(store: u32, agent: Option<String>) -> Result<String, String> {
  let store = store_of(store)?;
  let files = store
    .list(agent.as_deref())
    .map_err(|error| io_failure(&error))?;
  encoded(&ListView {
    results: FileView::all(files),
  })
}

/// One page of one stored result, addressed the way `result.read` addresses it.
///
/// Resolving the id, paging it and sliding its idle clock are one call so a host
/// cannot forget the read that keeps a result alive.
///
/// The answer is a frame: `[u32 LE header length][header JSON][text bytes]`.
///
/// # Errors
///
/// `gone` for an unknown or expired id, `bad_frame` for an unusable selector token,
/// or the host failure that blocked the read.
#[wasm_bindgen]
pub fn store_page(
  store: u32,
  agent: Option<String>,
  id: &str,
  selector: Vec<String>,
  max_bytes: f64,
) -> Result<Vec<u8>, String> {
  let store = store_of(store)?;
  let budget = page_budget(max_bytes)?;
  let key = store
    .resolve(agent.as_deref(), id)
    .map_err(|error| io_failure(&error))?;
  let page = store
    .page(&key, &selector, budget)
    .map_err(|error| io_failure(&error))?;
  store.touch(&key);
  wire::page_frame(&page).map_err(|error| {
    failure(
      "bad_frame",
      format!("unserializable result-core page: {error}"),
    )
  })
}

/// One sweep: idle and absolute lifetime first, then the quota.
///
/// A host calls this from its own interval — the clock comes from the injected
/// `host.nowMs`, so the decision is the core's and only the scheduling is the
/// host's. Sweeping never touches an open file, so it is safe while results are
/// still being written.
///
/// # Errors
///
/// The host failure that blocked the scan.
#[wasm_bindgen]
pub fn store_sweep(store: u32) -> Result<String, String> {
  let store = store_of(store)?;
  let report = sweep(&store, store.now_ms()).map_err(|error| io_failure(&error))?;
  encoded(&SweepView::from(report))
}

/// A foreground stream: buffered in memory until it crosses its inline budget.
///
/// `max_bytes` is the inline budget (`X`). A value the core refuses falls back to
/// the node's default, so an out-of-range budget cannot cancel nothing and store
/// nothing.
///
/// # Errors
///
/// `bad_frame` for an unknown store handle or an unusable `maxBytes`.
#[wasm_bindgen]
pub fn stream_foreground(store: u32, agent: Option<String>, max_bytes: f64) -> Result<u32, String> {
  let store = store_of(store)?;
  let budget = budget(max_bytes)?;
  Ok(registry::insert_stream(Stream::foreground(
    store, agent, budget,
  )))
}

/// A background stream: the file exists before the first byte does.
///
/// # Errors
///
/// `bad_frame` for an unknown store handle or an unusable `maxBytes`, or the host
/// failure that blocked creating the file.
#[wasm_bindgen]
pub fn stream_create(store: u32, agent: Option<String>, max_bytes: f64) -> Result<u32, String> {
  let store = store_of(store)?;
  let budget = budget(max_bytes)?;
  let stream = Stream::create(store, agent, budget).map_err(|error| io_failure(&error))?;
  Ok(registry::insert_stream(stream))
}

/// Attach a stream to a result that already exists, so a host can resume writing
/// or re-read a result whose producer is gone.
///
/// # Errors
///
/// `gone` for an unknown or expired id, or the host failure that blocked the open.
#[wasm_bindgen]
pub fn stream_attach(
  store: u32,
  agent: Option<String>,
  id: &str,
  max_bytes: f64,
) -> Result<u32, String> {
  let store = store_of(store)?;
  let budget = budget(max_bytes)?;
  let key = store
    .resolve(agent.as_deref(), id)
    .map_err(|error| io_failure(&error))?;
  let handle = result_core::Handle {
    id: id.to_string(),
    agent: agent.clone(),
    key,
  };
  let stream = Stream::attach(store, handle, budget).map_err(|error| io_failure(&error))?;
  Ok(registry::insert_stream(stream))
}

/// Append one chunk of bytes from one channel.
///
/// The bytes are handed to the core exactly as the producer read them: this call
/// does no decoding, folding or line numbering. `channel` is `stdout`, `stderr` or
/// `body`.
///
/// The answer is `{ verdict }`: `ceiling` is reported exactly once, on the chunk
/// that crossed the stop threshold, and the owner of the process cancels it.
///
/// # Errors
///
/// `bad_frame` for an unknown stream handle or an unknown channel name.
#[wasm_bindgen]
pub fn stream_write(stream: u32, channel: &str, bytes: &[u8]) -> Result<String, String> {
  let stream = stream_of(stream)?;
  let channel: Channel = from_wire("channel", channel)?;
  let verdict = stream.write(channel, bytes);
  encoded(&VerdictView::new(verdict))
}

/// Close the stream and report what a caller needs to describe the result.
///
/// `reason` is the core's own spelling: `source-end`, `ceiling`, `disconnect`,
/// `decode` or `node-shutdown`. Idempotent: a second call reports the same facts
/// and writes nothing.
///
/// # Errors
///
/// `bad_frame` for an unknown stream handle or an unknown reason.
#[wasm_bindgen]
pub fn stream_finish(stream: u32, reason: &str) -> Result<String, String> {
  let stream = stream_of(stream)?;
  let reason: EndReason = from_wire("end reason", reason)?;
  encoded(&stream.finish(reason))
}

/// The tail of every channel, as a frame.
///
/// Header: `{ stdout: {offset, bytes}, stderr: {…}, body: {…} }`; the body is the
/// three channel tails concatenated in that order.
///
/// # Errors
///
/// `bad_frame` for an unknown stream handle.
#[wasm_bindgen]
pub fn stream_tail(stream: u32) -> Result<Vec<u8>, String> {
  let stream = stream_of(stream)?;
  wire::tail_frame(&stream.tail()).map_err(|error| {
    failure(
      "bad_frame",
      format!("unserializable result-core tail: {error}"),
    )
  })
}

/// The model-visible id and key of one stream, once it has a file.
///
/// A foreground result that never crossed its inline budget has neither: its
/// buffer *is* the result and nothing is addressable.
///
/// # Errors
///
/// `bad_frame` for an unknown stream handle.
#[wasm_bindgen]
pub fn stream_id(stream: u32) -> Result<String, String> {
  let stream = stream_of(stream)?;
  encoded(&StreamIdView::new(
    stream.id(),
    stream.key().map(|key| key.as_str().to_string()),
  ))
}

/// What the stream is right now, without closing it.
///
/// # Errors
///
/// `bad_frame` for an unknown stream handle.
#[wasm_bindgen]
pub fn stream_state(stream: u32) -> Result<String, String> {
  let stream = stream_of(stream)?;
  let (bytes, lines) = stream.size();
  encoded(&StreamStateView::new(
    stream.id(),
    stream.key().map(|key| key.as_str().to_string()),
    stream.closed(),
    bytes,
    lines,
  ))
}

/// One page of one live stream, addressed the way a file read addresses it.
///
/// Same frame as [`store_page`]; a stream with no file yet answers `gone`.
///
/// # Errors
///
/// `gone` when the stream never spilled, `bad_frame` for an unusable selector, or
/// the host failure that blocked the read.
#[wasm_bindgen]
pub fn stream_page(stream: u32, selector: Vec<String>, max_bytes: f64) -> Result<Vec<u8>, String> {
  let stream = stream_of(stream)?;
  let budget = page_budget(max_bytes)?;
  let page = stream
    .page(&selector, budget)
    .map_err(|error| io_failure(&error))?;
  wire::page_frame(&page).map_err(|error| {
    failure(
      "bad_frame",
      format!("unserializable result-core page: {error}"),
    )
  })
}

/// Drop one stream handle. The store it belongs to stays open.
///
/// # Errors
///
/// `bad_frame` for a handle that is not live.
#[wasm_bindgen]
pub fn stream_release(stream: u32) -> Result<String, String> {
  if registry::release_stream(stream).is_none() {
    return Err(unknown("stream", stream));
  }
  Ok("{}".to_string())
}

/// Dispose one store: release every stream created from it, close every host file
/// handle and drop every JS callback the bridge held.
///
/// This is the host's shutdown path and it deletes nothing: a result file, a sealed
/// or open one, stays exactly as it was. A stream released without `stream_finish`
/// leaves an open file, which the next `open_store` seals with `node-shutdown`.
///
/// # Errors
///
/// `bad_frame` for a handle that is not live.
#[wasm_bindgen]
pub fn store_release(store: u32) -> Result<String, String> {
  if !registry::release_store(store) {
    return Err(unknown("store", store));
  }
  Ok("{}".to_string())
}

/// Open one store over one host adapter.
///
/// Shared by the export and by the host-side tests, which install a Rust-side
/// [`bridge::HostCalls`] instead of a JS object and therefore exercise the same
/// port code the WASM build runs.
fn open_with(bridge: Bridge, limits: Limits) -> io::Result<Arc<Store<Backend>>> {
  Store::open(
    Backend::new(bridge.clone()),
    Arc::new(BridgeHost::new(bridge)),
    limits,
  )
}

fn store_of(handle: u32) -> Result<Arc<Store<Backend>>, String> {
  registry::store(handle).ok_or_else(|| unknown("store", handle))
}

fn stream_of(handle: u32) -> Result<Arc<Stream<Backend>>, String> {
  registry::stream(handle).ok_or_else(|| unknown("stream", handle))
}

fn unknown(kind: &str, handle: u32) -> String {
  failure("bad_frame", format!("unknown {kind} handle {handle}"))
}

/// Serialize one small answer.
fn encoded<T: Serialize>(value: &T) -> Result<String, String> {
  serde_json::to_string(value).map_err(|error| {
    failure(
      "bad_frame",
      format!("unserializable result-core-wasm output: {error}"),
    )
  })
}

/// A caller-supplied inline budget, refused when it is not a safe integer.
fn budget(value: f64) -> Result<u64, String> {
  const SAFE: f64 = 9_007_199_254_740_992.0;
  if !(value.is_finite() && (0.0..=SAFE).contains(&value)) {
    return Err(failure(
      "bad_frame",
      format!("maxBytes must be a non-negative safe integer, got {value}"),
    ));
  }
  Ok(value as u64)
}

/// A page budget, clamped to this target's `usize`.
fn page_budget(value: f64) -> Result<usize, String> {
  let budget = budget(value)?;
  Ok(usize::try_from(budget).unwrap_or(usize::MAX))
}

#[cfg(test)]
mod test_support;
#[cfg(test)]
mod tests;
