//! Sweeping results on the node's own scheduler.
//!
//! The decisions — which file is idle, too old, or over quota, and that an open
//! file is never touched — live in `result-core`. What stays here is the process
//! half: one Tokio task per node, started with the store and stopped by dropping
//! the handle, so results expire while no sigil is connected.

use std::sync::Arc;
use std::time::Duration;

use result_core::Store;

use super::native::FsStorage;

/// Start the process-wide sweep, and hand back the task the caller must keep.
///
/// The janitor belongs to the process, not to a link: results have to expire while
/// nobody is connected, and a sweep that only ran for a live link would keep a
/// disconnected node's disk full. Dropping the handle stops the sweep.
pub fn arm(store: Arc<Store<FsStorage>>) -> tokio::task::JoinHandle<()> {
  let interval = Duration::from_millis(store.limits().sweep_interval_ms);
  tokio::spawn(async move {
    loop {
      tokio::time::sleep(interval).await;
      match result_core::sweep(&store, store.now_ms()) {
        Ok(report) if report.removed > 0 || report.failed > 0 => {
          eprintln!(
            "weaved: result sweep removed {} files and freed {} bytes ({} failed)",
            report.removed, report.freed, report.failed
          );
        }
        Ok(_) => {}
        Err(error) => eprintln!("weaved: result sweep failed: {error}"),
      }
    }
  })
}
