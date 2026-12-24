//! The handle tables: one store and one stream per small integer.
//!
//! A host cannot hold a Rust `Arc` across the WASM boundary, so every live store
//! and stream is registered here and named by a `u32`. A handle is `index + 1`, so
//! `0` is never valid and a released slot cannot be mistaken for a live one.
//!
//! The tables live behind one `Mutex` because [`Store`] is `Send + Sync` and the
//! static needs it; WASM has one thread, so the lock never contends. A store is
//! kept alive by every stream created from it, which is why releasing a store
//! handle never invalidates a stream that is still writing.

use std::sync::{Arc, Mutex};

use crate::wasm::ports::Backend;
use crate::{Store, Stream};

/// Every live store and stream of this module.
#[derive(Default)]
struct Sessions {
  stores: Vec<Option<Arc<Store<Backend>>>>,
  streams: Vec<Option<Arc<Stream<Backend>>>>,
}

static SESSIONS: Mutex<Sessions> = Mutex::new(Sessions {
  stores: Vec::new(),
  streams: Vec::new(),
});

/// Register one store and hand back its handle.
pub(crate) fn insert_store(store: Arc<Store<Backend>>) -> u32 {
  let mut sessions = lock();
  sessions.stores.push(Some(store));
  handle_of(sessions.stores.len() - 1)
}

/// Register one stream and hand back its handle.
pub(crate) fn insert_stream(stream: Arc<Stream<Backend>>) -> u32 {
  let mut sessions = lock();
  sessions.streams.push(Some(stream));
  handle_of(sessions.streams.len() - 1)
}

/// The store one handle names.
pub(crate) fn store(handle: u32) -> Option<Arc<Store<Backend>>> {
  let sessions = lock();
  sessions
    .stores
    .get(index_of(handle)?)
    .and_then(Option::as_ref)
    .map(Arc::clone)
}

/// The stream one handle names.
pub(crate) fn stream(handle: u32) -> Option<Arc<Stream<Backend>>> {
  let sessions = lock();
  sessions
    .streams
    .get(index_of(handle)?)
    .and_then(Option::as_ref)
    .map(Arc::clone)
}

/// Drop one stream and answer what it held, so the caller drops it outside the
/// table lock: dropping a stream closes its host handles, and a host callback must
/// never run while this lock is held.
pub(crate) fn release_stream(handle: u32) -> Option<Arc<Stream<Backend>>> {
  let mut sessions = lock();
  index_of(handle)
    .and_then(|index| sessions.streams.get_mut(index))
    .and_then(Option::take)
}

/// Drop one store together with every stream created from it, without touching a
/// single file.
///
/// This is the host's shutdown path: the namespace stays exactly as it was (only the
/// epoch record was ever written by `open`), the open files are released, and every
/// JS callback the bridge held becomes unreachable. Results are deleted by
/// [`crate::wasm::store_sweep`] or by a producer that released them, never by a dispose.
pub(crate) fn release_store(handle: u32) -> bool {
  let Some(store) = store(handle) else {
    return false;
  };
  let released: Vec<Arc<Stream<Backend>>> = {
    let mut sessions = lock();
    if let Some(slot) = index_of(handle).and_then(|index| sessions.stores.get_mut(index)) {
      *slot = None;
    }
    let mut released = Vec::new();
    for slot in &mut sessions.streams {
      let owned = slot
        .as_ref()
        .is_some_and(|stream| Arc::ptr_eq(stream.store(), &store));
      if owned && let Some(stream) = slot.take() {
        released.push(stream);
      }
    }
    released
  };
  // Outside the lock: each stream drops its host handles here.
  drop(released);
  drop(store);
  true
}

/// The table lock; a panicked writer cannot leave the tables unusable.
fn lock() -> std::sync::MutexGuard<'static, Sessions> {
  SESSIONS
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn handle_of(index: usize) -> u32 {
  u32::try_from(index + 1).expect("the handle table cannot exceed 2^32 entries")
}

fn index_of(handle: u32) -> Option<usize> {
  let index = handle.checked_sub(1)?;
  usize::try_from(index).ok()
}
