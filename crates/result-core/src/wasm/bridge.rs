//! The host side of the bridge: every callback `result-core` may make.
//!
//! `result-core` requires its storage and host ports to be `Send + Sync`. A JS
//! value is neither, so nothing here is `Send`: the JS callbacks live in a
//! thread-local table and the core holds an index into that table ([`Bridge`]).
//! The index is `Send + Sync`, `Store<Backend>` is therefore `Send + Sync` by
//! construction, and the crate contains no `unsafe impl Send` and no `unsafe` at
//! all.
//!
//! The table is reference counted instead of leaked: cloning a [`Bridge`] takes a
//! reference, dropping it gives one back, and the last one frees the slot. WASM
//! has one thread, so every clone and every drop happens on the thread that owns
//! the table; a `Bridge` dropped on another thread (only possible in a host test)
//! leaves its slot behind rather than reaching into another thread's table.
//!
//! The port itself is [`crate::wasm::ports::Backend`]; this module only knows how to
//! call a host. The JS shape is documented on [`JsCalls`].

use std::cell::RefCell;
use std::rc::Rc;

use js_sys::Reflect;
use serde_json::Value;
use wasm_bindgen::{JsCast, JsValue};

use crate::Entry;

/// A failure the host reported: its own words, plus the code that picks the kind.
///
/// The host is the one component that knows *why* a storage call failed, so its
/// message and payload travel through `io::Error` untouched — [`HostFailure`] is the
/// payload of the `io::Error` the port returns. Its `code` is only read to choose the
/// `io::ErrorKind`; [`crate::wasm::wire::io_failure`] derives the protocol code from that
/// kind, so the host's vocabulary never reaches a `CoreError` consumer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HostFailure {
  /// The host's own code (`not_found`, `permission_denied`, …); it selects the kind.
  pub(crate) code: String,
  /// The free-form message; nothing parses it.
  pub(crate) message: String,
  /// The host's own `data` payload, when it sent one as JSON text.
  pub(crate) data: Option<Value>,
}

impl HostFailure {
  pub(crate) fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
    Self {
      code: code.into(),
      message: message.into(),
      data: None,
    }
  }
}

impl std::fmt::Display for HostFailure {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter.write_str(&self.message)
  }
}

impl std::error::Error for HostFailure {}

/// Every call the core's ports make into the host runtime.
///
/// Byte bodies cross as `&[u8]`/`&mut [u8]`, never as JSON: only the small entry
/// list is structured. Keys are opaque strings; the host owns the namespace and
/// the path policy.
pub(crate) trait HostCalls {
  /// Create a file that must not exist yet, and open it for appending.
  fn create(&self, key: &str) -> Result<u32, HostFailure>;
  /// Create or truncate a file, and open it for writing.
  fn replace(&self, key: &str) -> Result<u32, HostFailure>;
  /// Open an existing file for appending.
  fn append_open(&self, key: &str) -> Result<u32, HostFailure>;
  /// Open an existing file for reading.
  fn open_source(&self, key: &str) -> Result<u32, HostFailure>;
  /// The size of one file in bytes.
  fn len(&self, key: &str) -> Result<u64, HostFailure>;
  /// Atomically replace `to` with `from`.
  fn rename(&self, from: &str, to: &str) -> Result<(), HostFailure>;
  /// Remove one file.
  fn remove(&self, key: &str) -> Result<(), HostFailure>;
  /// Slide one file's idle clock.
  fn touch(&self, key: &str) -> Result<(), HostFailure>;
  /// Every file in the namespace, in any order.
  fn scan(&self) -> Result<Vec<Entry>, HostFailure>;
  /// Append bytes to one open append handle; the return is how many were taken.
  fn append_write(&self, file: u32, bytes: &[u8]) -> Result<usize, HostFailure>;
  /// The durability point before a rename.
  fn append_sync(&self, file: u32) -> Result<(), HostFailure>;
  /// Release one append handle. Called from `Drop`; a failure is not reportable.
  fn append_close(&self, file: u32);
  /// Read at most `buf.len()` bytes into `buf` from one open source.
  fn source_read(&self, file: u32, buf: &mut [u8]) -> Result<usize, HostFailure>;
  /// Seek one open source and report the new absolute position.
  fn source_seek(&self, file: u32, offset: i64, whence: u8) -> Result<u64, HostFailure>;
  /// Release one source handle. Called from `Drop`; a failure is not reportable.
  fn source_close(&self, file: u32);
  /// Milliseconds since the Unix epoch.
  fn now_ms(&self) -> i64;
  /// The host's initial epoch for a fresh namespace, when it provides one.
  fn initial_epoch(&self) -> Result<Option<u64>, HostFailure> {
    Ok(None)
  }
  /// Report a failed write the caller cannot see.
  fn warn(&self, message: &str);
}

thread_local! {
  /// One slot per live host: the callbacks plus how many handles still name it.
  static SLOTS: RefCell<Vec<Option<Slot>>> = const { RefCell::new(Vec::new()) };
}

struct Slot {
  calls: Rc<dyn HostCalls>,
  refs: u32,
}

/// How many hosts this thread still holds.
///
/// The tests use it to prove that the last handle frees its slot instead of
/// leaking a JS object for every store a host opens.
#[cfg(test)]
pub(crate) fn live_slots() -> usize {
  SLOTS.with(|slots| slots.borrow().iter().filter(|slot| slot.is_some()).count())
}

/// A reference-counted index into the thread-local host table.
///
/// This is the only thing the core ever holds, which is what keeps the ports
/// `Send + Sync` without lying about a JS value's thread safety.
#[derive(Debug)]
pub(crate) struct Bridge {
  index: u32,
}

impl Bridge {
  /// Register one host and take the first reference to it.
  pub(crate) fn install(calls: Rc<dyn HostCalls>) -> Self {
    SLOTS.with(|slots| {
      let mut slots = slots.borrow_mut();
      slots.push(Some(Slot { calls, refs: 1 }));
      let index = u32::try_from(slots.len() - 1).expect("the host table cannot exceed 2^32 hosts");
      Self { index }
    })
  }

  /// The callbacks, when the slot is still installed on this thread.
  pub(crate) fn calls(&self) -> Option<Rc<dyn HostCalls>> {
    SLOTS.with(|slots| {
      slots
        .borrow()
        .get(self.index as usize)
        .and_then(|slot| slot.as_ref().map(|slot| Rc::clone(&slot.calls)))
    })
  }
}

impl Clone for Bridge {
  fn clone(&self) -> Self {
    SLOTS.with(|slots| {
      if let Some(Some(slot)) = slots.borrow_mut().get_mut(self.index as usize) {
        slot.refs += 1;
      }
    });
    Self { index: self.index }
  }
}

impl Drop for Bridge {
  fn drop(&mut self) {
    SLOTS.with(|slots| {
      let mut slots = slots.borrow_mut();
      let Some(entry) = slots.get_mut(self.index as usize) else {
        return;
      };
      let Some(slot) = entry else {
        return;
      };
      slot.refs -= 1;
      let last = slot.refs == 0;
      if last {
        // The `Rc<dyn HostCalls>` is dropped here, on the thread that installed it.
        *entry = None;
      }
    });
  }
}

/// The JS host, reached through the object the adapter passed to `open_store`.
///
/// ```js
/// {
///   storage: {
///     create(key) -> appendHandle,      replace(key) -> appendHandle,
///     append(key) -> appendHandle,      open(key) -> sourceHandle,
///     len(key) -> number,               rename(from, to) -> void,
///     remove(key) -> void,              touch(key) -> void,
///     scan() -> [{ key, bytes, modifiedMs }],
///   },
///   append: {
///     write(file, bytes: Uint8Array) -> number,  sync(file) -> void,
///     close(file) -> void,
///   },
///   source: {
///     read(file, max) -> Uint8Array,             seek(file, offset, whence) -> number,
///     close(file) -> void,
///   },
///   host: { nowMs() -> number, warn(message) -> void,
///           initialEpoch?() -> decimal string },
/// }
/// ```
///
/// A call that cannot do what it was asked throws `{ code, message, dataJson? }`;
/// `dataJson` is the host's `data` payload already rendered as JSON text, so no
/// serde conversion of JS values is needed on either side.
pub(crate) struct JsCalls {
  storage: JsValue,
  append: JsValue,
  source: JsValue,
  host: JsValue,
  create: js_sys::Function,
  replace: js_sys::Function,
  append_open: js_sys::Function,
  open_source: js_sys::Function,
  len: js_sys::Function,
  rename: js_sys::Function,
  remove: js_sys::Function,
  touch: js_sys::Function,
  scan: js_sys::Function,
  append_write: js_sys::Function,
  append_sync: js_sys::Function,
  append_close: js_sys::Function,
  source_read: js_sys::Function,
  source_seek: js_sys::Function,
  source_close: js_sys::Function,
  now_ms: js_sys::Function,
  initial_epoch: Option<js_sys::Function>,
  warn: js_sys::Function,
}

impl JsCalls {
  /// Resolve every declared callback once, so a store that opened can never fail
  /// later because the adapter forgot a method.
  pub(crate) fn install(bridge: &JsValue) -> Result<Rc<dyn HostCalls>, HostFailure> {
    let storage = member(bridge, "storage")?;
    let append = member(bridge, "append")?;
    let source = member(bridge, "source")?;
    let host = member(bridge, "host")?;
    Ok(Rc::new(Self {
      create: method(&storage, "create")?,
      replace: method(&storage, "replace")?,
      append_open: method(&storage, "append")?,
      open_source: method(&storage, "open")?,
      len: method(&storage, "len")?,
      rename: method(&storage, "rename")?,
      remove: method(&storage, "remove")?,
      touch: method(&storage, "touch")?,
      scan: method(&storage, "scan")?,
      append_write: method(&append, "write")?,
      append_sync: method(&append, "sync")?,
      append_close: method(&append, "close")?,
      source_read: method(&source, "read")?,
      source_seek: method(&source, "seek")?,
      source_close: method(&source, "close")?,
      now_ms: method(&host, "nowMs")?,
      initial_epoch: optional_method(&host, "initialEpoch")?,
      warn: method(&host, "warn")?,
      storage,
      append,
      source,
      host,
    }))
  }
}

impl HostCalls for JsCalls {
  fn create(&self, key: &str) -> Result<u32, HostFailure> {
    self
      .create
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)
      .and_then(|value| handle_of(value, "create"))
  }

  fn replace(&self, key: &str) -> Result<u32, HostFailure> {
    self
      .replace
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)
      .and_then(|value| handle_of(value, "replace"))
  }

  fn append_open(&self, key: &str) -> Result<u32, HostFailure> {
    self
      .append_open
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)
      .and_then(|value| handle_of(value, "append"))
  }

  fn open_source(&self, key: &str) -> Result<u32, HostFailure> {
    self
      .open_source
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)
      .and_then(|value| handle_of(value, "open"))
  }

  fn len(&self, key: &str) -> Result<u64, HostFailure> {
    let value = self
      .len
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)?;
    let bytes = number(value, "len")?;
    Ok(bytes as u64)
  }

  fn rename(&self, from: &str, to: &str) -> Result<(), HostFailure> {
    self
      .rename
      .call2(
        &self.storage,
        &JsValue::from_str(from),
        &JsValue::from_str(to),
      )
      .map_err(thrown)
      .map(|_| ())
  }

  fn remove(&self, key: &str) -> Result<(), HostFailure> {
    self
      .remove
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)
      .map(|_| ())
  }

  fn touch(&self, key: &str) -> Result<(), HostFailure> {
    self
      .touch
      .call1(&self.storage, &JsValue::from_str(key))
      .map_err(thrown)
      .map(|_| ())
  }

  fn scan(&self) -> Result<Vec<Entry>, HostFailure> {
    let value = self.scan.call0(&self.storage).map_err(thrown)?;
    let array: js_sys::Array = value
      .dyn_into()
      .map_err(|_| HostFailure::new("upstream_error", "storage.scan() did not return an array"))?;
    let mut entries = Vec::with_capacity(array.length() as usize);
    for index in 0..array.length() {
      let item = array.get(index);
      let key = Reflect::get(&item, &JsValue::from_str("key"))
        .ok()
        .and_then(|key| key.as_string())
        .ok_or_else(|| HostFailure::new("upstream_error", "storage.scan() entry has no key"))?;
      let bytes = Reflect::get(&item, &JsValue::from_str("bytes"))
        .ok()
        .map(|bytes| number(bytes, "scan.bytes"))
        .transpose()?
        .unwrap_or(0.0);
      let modified_ms = Reflect::get(&item, &JsValue::from_str("modifiedMs"))
        .ok()
        .map(|modified| number(modified, "scan.modifiedMs"))
        .transpose()?
        .unwrap_or(0.0);
      entries.push(Entry {
        key: crate::Key::new(key),
        bytes: bytes as u64,
        modified_ms: modified_ms as i64,
      });
    }
    Ok(entries)
  }

  fn append_write(&self, file: u32, bytes: &[u8]) -> Result<usize, HostFailure> {
    let value = js_sys::Uint8Array::from(bytes);
    let written = self
      .append_write
      .call2(&self.append, &JsValue::from(file), &value)
      .map_err(thrown)?;
    Ok(number(written, "append.write")? as usize)
  }

  fn append_sync(&self, file: u32) -> Result<(), HostFailure> {
    self
      .append_sync
      .call1(&self.append, &JsValue::from(file))
      .map_err(thrown)
      .map(|_| ())
  }

  fn append_close(&self, file: u32) {
    let _ = self.append_close.call1(&self.append, &JsValue::from(file));
  }

  fn source_read(&self, file: u32, buf: &mut [u8]) -> Result<usize, HostFailure> {
    let value = self
      .source_read
      .call2(
        &self.source,
        &JsValue::from(file),
        &JsValue::from(buf.len()),
      )
      .map_err(thrown)?;
    let chunk: js_sys::Uint8Array = value.dyn_into().map_err(|_| {
      HostFailure::new(
        "upstream_error",
        "source.read() did not return a Uint8Array",
      )
    })?;
    let length = (chunk.length() as usize).min(buf.len());
    chunk.subarray(0, length as u32).copy_to(&mut buf[..length]);
    Ok(length)
  }

  fn source_seek(&self, file: u32, offset: i64, whence: u8) -> Result<u64, HostFailure> {
    let value = self
      .source_seek
      .call3(
        &self.source,
        &JsValue::from(file),
        &JsValue::from(offset as f64),
        &JsValue::from(whence),
      )
      .map_err(thrown)?;
    let position = number(value, "source.seek")?;
    if position < 0.0 {
      return Err(HostFailure::new(
        "invalid_input",
        "source.seek() reported a negative position",
      ));
    }
    Ok(position as u64)
  }

  fn source_close(&self, file: u32) {
    let _ = self.source_close.call1(&self.source, &JsValue::from(file));
  }

  fn now_ms(&self) -> i64 {
    self
      .now_ms
      .call0(&self.host)
      .ok()
      .and_then(|value| value.as_f64())
      .unwrap_or(0.0) as i64
  }

  fn initial_epoch(&self) -> Result<Option<u64>, HostFailure> {
    let Some(initial_epoch) = &self.initial_epoch else {
      return Ok(None);
    };
    let value = initial_epoch.call0(&self.host).map_err(thrown)?;
    let text = value.as_string().ok_or_else(|| {
      HostFailure::new(
        "upstream_error",
        "host initialEpoch() did not return a decimal string",
      )
    })?;
    let epoch = text.parse::<u64>().map_err(|_| {
      HostFailure::new(
        "upstream_error",
        "host initialEpoch() did not return a decimal u64 string",
      )
    })?;
    Ok(Some(epoch))
  }

  fn warn(&self, message: &str) {
    let _ = self.warn.call1(&self.host, &JsValue::from_str(message));
  }
}

/// One named member of a bridge object.
fn member(object: &JsValue, name: &str) -> Result<JsValue, HostFailure> {
  Reflect::get(object, &JsValue::from_str(name)).map_err(|_| {
    HostFailure::new(
      "bad_frame",
      format!("the host bridge has no `{name}` object"),
    )
  })
}

/// One declared method of a bridge object, as a callable.
fn method(object: &JsValue, name: &str) -> Result<js_sys::Function, HostFailure> {
  let value = Reflect::get(object, &JsValue::from_str(name)).map_err(|_| {
    HostFailure::new(
      "bad_frame",
      format!("the host bridge has no `{name}` method"),
    )
  })?;
  value.dyn_into().map_err(|_| {
    HostFailure::new(
      "bad_frame",
      format!("the host bridge's `{name}` is not a function"),
    )
  })
}

/// One method a bridge object may omit; absence keeps the core's default.
fn optional_method(object: &JsValue, name: &str) -> Result<Option<js_sys::Function>, HostFailure> {
  let value = Reflect::get(object, &JsValue::from_str(name)).map_err(|_| {
    HostFailure::new(
      "bad_frame",
      format!("the host bridge's `{name}` could not be read"),
    )
  })?;
  if value.is_undefined() || value.is_null() {
    return Ok(None);
  }
  value.dyn_into().map(Some).map_err(|_| {
    HostFailure::new(
      "bad_frame",
      format!("the host bridge's `{name}` is not a function"),
    )
  })
}

/// A numeric return, refused when the host answered with something else.
fn number(value: JsValue, what: &str) -> Result<f64, HostFailure> {
  value.as_f64().ok_or_else(|| {
    HostFailure::new(
      "upstream_error",
      format!("the host's `{what}` did not return a number"),
    )
  })
}

/// A file handle: a non-negative integer index into the host's own table.
fn handle_of(value: JsValue, what: &str) -> Result<u32, HostFailure> {
  let handle = number(value, what)?;
  let whole =
    handle.is_finite() && handle.fract() == 0.0 && (0.0..=u32::MAX as f64).contains(&handle);
  if !whole {
    return Err(HostFailure::new(
      "upstream_error",
      format!("the host's `{what}` returned a non-integer handle"),
    ));
  }
  Ok(handle as u32)
}

/// Project one thrown JS value into the host's own failure.
fn thrown(value: JsValue) -> HostFailure {
  let message = Reflect::get(&value, &JsValue::from_str("message"))
    .ok()
    .and_then(|message| message.as_string())
    .or_else(|| value.as_string())
    .unwrap_or_else(|| format!("{value:?}"));
  let code = Reflect::get(&value, &JsValue::from_str("code"))
    .ok()
    .and_then(|code| code.as_string())
    .unwrap_or_else(|| "upstream_error".to_string());
  let data = Reflect::get(&value, &JsValue::from_str("dataJson"))
    .ok()
    .and_then(|data| data.as_string())
    .and_then(|data| serde_json::from_str(&data).ok());
  HostFailure {
    code,
    message,
    data,
  }
}
