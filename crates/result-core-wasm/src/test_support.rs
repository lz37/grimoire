//! A Rust-side host for the bridge's own tests.
//!
//! The bridge's production host is a JS object. Testing that object needs a WASM
//! runtime, so the port logic is tested here against the same [`HostCalls`] trait
//! the JS adapter implements: the tests reach `Backend`, `Sink`, `Reader`,
//! `BridgeHost` and the exported framing through the identical code path, with a
//! host whose bytes, clock and failures the test controls.
//!
//! The namespace is a `BTreeMap`, and every write slides the file's modification
//! time from the injected clock — the same rule the JS test fixture uses, so the
//! two hosts disagree about nothing the core can observe.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use result_core::Entry;

use crate::bridge::{HostCalls, HostFailure};

/// One file in the test namespace.
struct File {
  bytes: Vec<u8>,
  modified_ms: i64,
}

/// The namespace, the clock and the failures one test set up.
#[derive(Default)]
struct State {
  files: RefCell<BTreeMap<String, File>>,
  clock: Cell<i64>,
  initial_epoch: Cell<Option<u64>>,
  warnings: RefCell<Vec<String>>,
  appends: RefCell<BTreeMap<u32, String>>,
  sources: RefCell<BTreeMap<u32, (String, u64)>>,
  next: Cell<u32>,
  refuse: RefCell<Option<(String, HostFailure)>>,
}

/// One in-memory host, shared by the backend and the test.
#[derive(Clone)]
pub(crate) struct MemCalls {
  state: Rc<State>,
}

impl MemCalls {
  /// A namespace whose clock starts at `start_ms`.
  pub(crate) fn at(start_ms: i64) -> Self {
    let calls = Self::default();
    calls.state.clock.set(start_ms);
    calls
  }

  /// Every byte one key holds.
  pub(crate) fn bytes(&self, key: &str) -> Vec<u8> {
    self
      .state
      .files
      .borrow()
      .get(key)
      .map(|file| file.bytes.clone())
      .unwrap_or_default()
  }

  /// One key's bytes as text.
  pub(crate) fn text(&self, key: &str) -> String {
    String::from_utf8_lossy(&self.bytes(key)).into_owned()
  }

  /// Every key in the namespace, sorted.
  pub(crate) fn keys(&self) -> Vec<String> {
    self.state.files.borrow().keys().cloned().collect()
  }

  /// The clock the host reports.
  pub(crate) fn now(&self) -> i64 {
    self.state.clock.get()
  }

  /// Move the clock, the way a janitor's wait would.
  pub(crate) fn advance(&self, ms: i64) {
    self.state.clock.set(self.state.clock.get() + ms);
  }

  /// The warnings the core reported.
  pub(crate) fn warnings(&self) -> Vec<String> {
    self.state.warnings.borrow().clone()
  }

  /// Refuse every call on one key with the given failure.
  pub(crate) fn refuse(&self, key: &str, failure: HostFailure) {
    *self.state.refuse.borrow_mut() = Some((key.to_string(), failure));
  }

  /// The host's initial epoch, when this fixture provides one.
  pub(crate) fn set_initial_epoch(&self, epoch: Option<u64>) {
    self.state.initial_epoch.set(epoch);
  }

  fn handle(&self) -> u32 {
    let next = self.state.next.get() + 1;
    self.state.next.set(next);
    next
  }

  fn check(&self, key: &str) -> Result<(), HostFailure> {
    match self.state.refuse.borrow().as_ref() {
      Some((refused, failure)) if refused == key => Err(failure.clone()),
      _ => Ok(()),
    }
  }

  fn append_bytes(&self, key: &str, bytes: &[u8]) -> Result<(), HostFailure> {
    self.check(key)?;
    let now = self.state.clock.get();
    let mut files = self.state.files.borrow_mut();
    let file = files.get_mut(key).ok_or_else(|| not_found(key))?;
    file.bytes.extend_from_slice(bytes);
    file.modified_ms = now;
    Ok(())
  }
}

impl Default for MemCalls {
  fn default() -> Self {
    Self {
      state: Rc::new(State::default()),
    }
  }
}

impl HostCalls for MemCalls {
  fn create(&self, key: &str) -> Result<u32, HostFailure> {
    self.check(key)?;
    let mut files = self.state.files.borrow_mut();
    if files.contains_key(key) {
      return Err(HostFailure::new(
        "already_exists",
        format!("{key} already exists"),
      ));
    }
    files.insert(
      key.to_string(),
      File {
        bytes: Vec::new(),
        modified_ms: self.state.clock.get(),
      },
    );
    drop(files);
    let handle = self.handle();
    self
      .state
      .appends
      .borrow_mut()
      .insert(handle, key.to_string());
    Ok(handle)
  }

  fn replace(&self, key: &str) -> Result<u32, HostFailure> {
    self.check(key)?;
    self.state.files.borrow_mut().insert(
      key.to_string(),
      File {
        bytes: Vec::new(),
        modified_ms: self.state.clock.get(),
      },
    );
    let handle = self.handle();
    self
      .state
      .appends
      .borrow_mut()
      .insert(handle, key.to_string());
    Ok(handle)
  }

  fn append_open(&self, key: &str) -> Result<u32, HostFailure> {
    self.check(key)?;
    if !self.state.files.borrow().contains_key(key) {
      return Err(not_found(key));
    }
    let handle = self.handle();
    self
      .state
      .appends
      .borrow_mut()
      .insert(handle, key.to_string());
    Ok(handle)
  }

  fn open_source(&self, key: &str) -> Result<u32, HostFailure> {
    self.check(key)?;
    if !self.state.files.borrow().contains_key(key) {
      return Err(not_found(key));
    }
    let handle = self.handle();
    self
      .state
      .sources
      .borrow_mut()
      .insert(handle, (key.to_string(), 0));
    Ok(handle)
  }

  fn len(&self, key: &str) -> Result<u64, HostFailure> {
    self.check(key)?;
    self
      .state
      .files
      .borrow()
      .get(key)
      .map(|file| file.bytes.len() as u64)
      .ok_or_else(|| not_found(key))
  }

  fn rename(&self, from: &str, to: &str) -> Result<(), HostFailure> {
    self.check(from)?;
    let mut files = self.state.files.borrow_mut();
    let (key, file) = files.remove_entry(from).ok_or_else(|| not_found(from))?;
    files.insert(to.to_string(), file);
    for target in self.state.appends.borrow_mut().values_mut() {
      if target == &key {
        *target = to.to_string();
      }
    }
    Ok(())
  }

  fn remove(&self, key: &str) -> Result<(), HostFailure> {
    self.check(key)?;
    self
      .state
      .files
      .borrow_mut()
      .remove(key)
      .map(|_| ())
      .ok_or_else(|| not_found(key))
  }

  fn touch(&self, key: &str) -> Result<(), HostFailure> {
    self.check(key)?;
    let mut files = self.state.files.borrow_mut();
    let file = files.get_mut(key).ok_or_else(|| not_found(key))?;
    file.modified_ms = self.state.clock.get();
    Ok(())
  }

  fn scan(&self) -> Result<Vec<Entry>, HostFailure> {
    Ok(
      self
        .state
        .files
        .borrow()
        .iter()
        .map(|(key, file)| Entry {
          key: result_core::Key::new(key.clone()),
          bytes: file.bytes.len() as u64,
          modified_ms: file.modified_ms,
        })
        .collect(),
    )
  }

  fn append_write(&self, file: u32, bytes: &[u8]) -> Result<usize, HostFailure> {
    let key = self
      .state
      .appends
      .borrow()
      .get(&file)
      .cloned()
      .ok_or_else(|| HostFailure::new("invalid_input", format!("no append handle {file}")))?;
    self.append_bytes(&key, bytes)?;
    Ok(bytes.len())
  }

  fn append_sync(&self, file: u32) -> Result<(), HostFailure> {
    if self.state.appends.borrow().contains_key(&file) {
      return Ok(());
    }
    Err(HostFailure::new(
      "invalid_input",
      format!("no append handle {file}"),
    ))
  }

  fn append_close(&self, file: u32) {
    self.state.appends.borrow_mut().remove(&file);
  }

  fn source_read(&self, file: u32, buf: &mut [u8]) -> Result<usize, HostFailure> {
    let (key, position) = self
      .state
      .sources
      .borrow()
      .get(&file)
      .cloned()
      .ok_or_else(|| HostFailure::new("invalid_input", format!("no source handle {file}")))?;
    let files = self.state.files.borrow();
    let bytes = files
      .get(&key)
      .map(|file| &file.bytes)
      .ok_or_else(|| HostFailure::new("invalid_input", format!("no source handle {file}")))?;
    let start = (position as usize).min(bytes.len());
    let length = buf.len().min(bytes.len() - start);
    buf[..length].copy_from_slice(&bytes[start..start + length]);
    drop(files);
    self
      .state
      .sources
      .borrow_mut()
      .insert(file, (key, position + length as u64));
    Ok(length)
  }

  fn source_seek(&self, file: u32, offset: i64, whence: u8) -> Result<u64, HostFailure> {
    let (key, position) = self
      .state
      .sources
      .borrow()
      .get(&file)
      .cloned()
      .ok_or_else(|| HostFailure::new("invalid_input", format!("no source handle {file}")))?;
    let length = self
      .state
      .files
      .borrow()
      .get(&key)
      .map(|file| file.bytes.len() as i64)
      .ok_or_else(|| not_found(&key))?;
    let base = match whence {
      0 => 0,
      1 => position as i64,
      2 => length,
      other => {
        return Err(HostFailure::new(
          "invalid_input",
          format!("unknown seek origin {other}"),
        ));
      }
    };
    let next = base + offset;
    if next < 0 {
      return Err(HostFailure::new(
        "invalid_input",
        "seek before the start of the file",
      ));
    }
    self
      .state
      .sources
      .borrow_mut()
      .insert(file, (key, next as u64));
    Ok(next as u64)
  }

  fn source_close(&self, file: u32) {
    self.state.sources.borrow_mut().remove(&file);
  }

  fn now_ms(&self) -> i64 {
    self.state.clock.get()
  }

  fn initial_epoch(&self) -> Result<Option<u64>, HostFailure> {
    Ok(self.state.initial_epoch.get())
  }

  fn warn(&self, message: &str) {
    self.state.warnings.borrow_mut().push(message.to_string());
  }
}

fn not_found(key: &str) -> HostFailure {
  HostFailure::new("not_found", format!("{key} does not exist"))
}
