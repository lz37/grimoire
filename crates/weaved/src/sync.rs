//! The locks the process holds across tasks, and the one way they are taken.

use std::sync::{Mutex, MutexGuard};

/// A poisoned lock still holds a valid record.
///
/// A task that panicked while holding one of these locks left the data intact —
/// a job record, a stream's inner state — so recovering the guard is better than
/// failing a request or dropping a result over somebody else's panic.
pub(crate) fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
