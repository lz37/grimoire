pub mod fold;
pub mod janitor;
pub mod read;
pub mod selector;
pub mod store;
pub mod writer;

use std::time::{SystemTime, UNIX_EPOCH};

/// Seconds since the Unix epoch, or 0 when the clock reads before it.
///
/// Every stream record is stamped with this: a writer puts it in `meta`, `r` and
/// `end`, and the janitor compares it with a file's own times.
pub(crate) fn now_s() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}
