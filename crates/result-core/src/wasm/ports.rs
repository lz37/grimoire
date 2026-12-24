//! The core's ports over the host table: `Storage`, `Append`, `Source` and `Host`.
//!
//! This module is the whole adapter. It maps one opaque key to a host call, one
//! open file to a host handle, and one `io::Error` back to the host's own failure;
//! it never decides what a record is, where a page starts, or what a sweep drops.
//!
//! Every type here holds integers only ([`Backend`] holds a [`Bridge`], which is an
//! index), so the ports are `Send + Sync` without any claim about JS values. The
//! callbacks themselves are looked up in the thread-local table at the moment of
//! the call.

use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};

use crate::wasm::bridge::{Bridge, HostCalls, HostFailure};
use crate::{Append, Entry, Host, Key, Source, Storage};

/// The storage adapter the core's `Store` runs over.
#[derive(Debug, Clone)]
pub(crate) struct Backend {
  bridge: Bridge,
}

impl Backend {
  pub(crate) fn new(bridge: Bridge) -> Self {
    Self { bridge }
  }

  /// The host callbacks, or the one failure that means the slot is gone.
  fn calls(&self) -> io::Result<std::rc::Rc<dyn HostCalls>> {
    self.bridge.calls().ok_or_else(|| {
      io::Error::new(
        io::ErrorKind::BrokenPipe,
        "the host bridge was released while its store was still open",
      )
    })
  }
}

impl Storage for Backend {
  fn create(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let calls = self.calls()?;
    let file = calls.create(key.as_str()).map_err(failure)?;
    Ok(Box::new(Sink {
      backend: self.clone(),
      file,
    }))
  }

  fn replace(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let calls = self.calls()?;
    let file = calls.replace(key.as_str()).map_err(failure)?;
    Ok(Box::new(Sink {
      backend: self.clone(),
      file,
    }))
  }

  fn append(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let calls = self.calls()?;
    let file = calls.append_open(key.as_str()).map_err(failure)?;
    Ok(Box::new(Sink {
      backend: self.clone(),
      file,
    }))
  }

  fn open(&self, key: &Key) -> io::Result<Box<dyn Source>> {
    let calls = self.calls()?;
    let file = calls.open_source(key.as_str()).map_err(failure)?;
    Ok(Box::new(BufReader::new(Reader {
      backend: self.clone(),
      file,
    })))
  }

  fn len(&self, key: &Key) -> io::Result<u64> {
    self.calls()?.len(key.as_str()).map_err(failure)
  }

  fn rename(&self, from: &Key, to: &Key) -> io::Result<()> {
    self
      .calls()?
      .rename(from.as_str(), to.as_str())
      .map_err(failure)
  }

  fn remove(&self, key: &Key) -> io::Result<()> {
    self.calls()?.remove(key.as_str()).map_err(failure)
  }

  fn touch(&self, key: &Key) -> io::Result<()> {
    self.calls()?.touch(key.as_str()).map_err(failure)
  }

  fn scan(&self) -> io::Result<Vec<Entry>> {
    self.calls()?.scan().map_err(failure)
  }
}

/// One open write handle on the host.
struct Sink {
  backend: Backend,
  file: u32,
}

impl Write for Sink {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    self
      .backend
      .calls()?
      .append_write(self.file, buf)
      .map_err(failure)
  }

  fn flush(&mut self) -> io::Result<()> {
    // Every write already reached the host; there is no buffer on this side.
    Ok(())
  }
}

impl Append for Sink {
  fn sync(&mut self) -> io::Result<()> {
    self
      .backend
      .calls()?
      .append_sync(self.file)
      .map_err(failure)
  }
}

impl Drop for Sink {
  fn drop(&mut self) {
    if let Some(calls) = self.backend.bridge.calls() {
      calls.append_close(self.file);
    }
  }
}

/// One open read handle on the host.
///
/// Wrapped in a `BufReader` by [`Storage::open`], which is the same shape the
/// node's `std::fs` adapter has: the core's readers ask for whole lines, and one
/// host call per 8 KiB is cheaper than one per line.
struct Reader {
  backend: Backend,
  file: u32,
}

impl Read for Reader {
  fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
    if buf.is_empty() {
      return Ok(0);
    }
    let calls = self.backend.calls()?;
    calls.source_read(self.file, buf).map_err(failure)
  }
}

impl Seek for Reader {
  fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
    let (offset, whence) = match position {
      SeekFrom::Start(offset) => (
        i64::try_from(offset)
          .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "seek offset exceeds i64"))?,
        0,
      ),
      SeekFrom::End(offset) => (offset, 2),
      SeekFrom::Current(offset) => (offset, 1),
    };
    self
      .backend
      .calls()?
      .source_seek(self.file, offset, whence)
      .map_err(failure)
  }
}

impl Drop for Reader {
  fn drop(&mut self) {
    if let Some(calls) = self.backend.bridge.calls() {
      calls.source_close(self.file);
    }
  }
}

/// The injected clock and warning sink.
pub(crate) struct BridgeHost {
  bridge: Bridge,
}

impl BridgeHost {
  pub(crate) fn new(bridge: Bridge) -> Self {
    Self { bridge }
  }
}

impl Host for BridgeHost {
  fn now_ms(&self) -> i64 {
    self.bridge.calls().map_or(0, |calls| calls.now_ms())
  }

  fn initial_epoch(&self) -> io::Result<u64> {
    let Some(calls) = self.bridge.calls() else {
      return Ok(1);
    };
    match calls.initial_epoch() {
      Ok(Some(epoch)) => Ok(epoch),
      Ok(None) => Ok(1),
      Err(error) => Err(failure(error)),
    }
  }

  fn warn(&self, message: &str) {
    if let Some(calls) = self.bridge.calls() {
      calls.warn(message);
    }
  }
}

/// Wrap one host failure as the `io::Error` the core's plans expect.
///
/// The host's code chooses the kind, which is the only thing the core reads; the
/// message and payload travel in the `io::Error` itself, and
/// [`crate::wasm::wire::io_failure`] projects the kind into a protocol code while keeping
/// them.
fn failure(error: HostFailure) -> io::Error {
  io::Error::new(kind_of(&error.code), error)
}

/// The `io::ErrorKind` a host code means to the core's plans.
fn kind_of(code: &str) -> io::ErrorKind {
  match code {
    "not_found" | "gone" => io::ErrorKind::NotFound,
    "already_exists" | "precondition_failed" => io::ErrorKind::AlreadyExists,
    "invalid_input" | "bad_frame" => io::ErrorKind::InvalidInput,
    "permission_denied" => io::ErrorKind::PermissionDenied,
    "invalid_data" => io::ErrorKind::InvalidData,
    "unexpected_eof" => io::ErrorKind::UnexpectedEof,
    "broken_pipe" => io::ErrorKind::BrokenPipe,
    _ => io::ErrorKind::Other,
  }
}
