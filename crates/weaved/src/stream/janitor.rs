//! Reclaiming results: idle, too old, or over quota.
//!
//! Three rules, all of them about not breaking a reader:
//!
//! * **Only closed files are ever deleted.** A file without an `end` record is one
//!   a command is still writing; deleting it would truncate a live result at a
//!   random point. Idle, absolute age and quota all begin with that check.
//! * **A failed removal frees nothing.** The report counts a file only once the
//!   directory entry is gone, so a permission error cannot make the next sweep
//!   believe there is room that does not exist. One failure never stops the rest.
//! * **A restart seals what it inherits.** A file with no `end` record at startup
//!   is a result whose producer died with the previous process; it is closed with
//!   `node-shutdown`, at the one moment nothing can still be writing it, so a
//!   reader never sees an open file from a previous life.
//!
//! The idle clock is the file's own mtime, which a read slides
//! ([`StreamStore::touch`]): a result someone keeps reading stays, and one nobody
//! opens expires. The absolute lifetime starts at the `meta` record and cannot be
//! slid at all, so a result cannot be kept alive for ever by reading it.

use std::io::{self, Write};
use std::time::SystemTime;

use crate::stream::store::{EndReason, FileInfo, Record, StreamStore, render_record};

/// What one sweep did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SweepReport {
    /// Bytes the directory actually lost.
    pub freed: u64,
    /// Files removed.
    pub removed: u32,
    /// Files the sweep wanted to remove and could not.
    pub failed: u32,
}

/// Close every file a previous process left open.
pub fn seal(store: &StreamStore) -> io::Result<u32> {
    let now = now_s();
    let mut sealed = 0;
    for file in store.scan()? {
        if file.closed {
            continue;
        }
        let record = Record::End {
            t: now,
            reason: EndReason::NodeShutdown,
        };
        let text = render_record(&record)?;
        let mut handle = store.open_append(&file.path)?;
        handle.write_all(text.as_bytes())?;
        sealed += 1;
    }
    Ok(sealed)
}

/// Start the process-wide sweep, and hand back the task the caller must keep.
///
/// The janitor belongs to the process, not to a link: results have to expire while
/// nobody is connected, and a sweep that only ran for a live link would keep a
/// disconnected node's disk full. Dropping the handle stops the sweep.
pub fn arm(store: std::sync::Arc<StreamStore>) -> tokio::task::JoinHandle<()> {
    let interval = store.limits().sweep_interval;
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(interval).await;
            match sweep(&store, SystemTime::now()) {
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

/// One sweep: idle and absolute lifetime first, then the quota.
pub fn sweep(store: &StreamStore, now: SystemTime) -> io::Result<SweepReport> {
    let limits = store.limits();
    let mut report = SweepReport::default();
    let mut files = store.scan()?;
    let mut kept: Vec<FileInfo> = Vec::with_capacity(files.len());
    for file in files.drain(..) {
        let idle = now
            .duration_since(file.modified)
            .unwrap_or_default()
            .gt(&limits.idle_ttl);
        let aged = age(now, &file) > limits.max_lifetime;
        if (idle || aged) && file.closed {
            match store.remove(&file.path) {
                Ok(bytes) => {
                    report.freed += bytes;
                    report.removed += 1;
                    continue;
                }
                Err(_) => report.failed += 1,
            }
        }
        kept.push(file);
    }

    // The quota is a disk safety valve, so it goes by the oldest creation time and
    // still never touches an open file.
    let mut total: u64 = kept.iter().map(|file| file.bytes).sum();
    kept.sort_by_key(|file| file.created_s);
    for file in kept {
        if total <= limits.quota {
            break;
        }
        if !file.closed {
            continue;
        }
        match store.remove(&file.path) {
            Ok(bytes) => {
                total = total.saturating_sub(file.bytes.max(bytes));
                report.freed += bytes;
                report.removed += 1;
            }
            Err(_) => report.failed += 1,
        }
    }
    Ok(report)
}

/// How long ago one file was created, from its `meta` record.
///
/// A file whose meta time could not be read falls back to its mtime, which can
/// only make it expire sooner than the absolute lifetime says — and it can never
/// be deleted unless it is closed.
fn age(now: SystemTime, file: &FileInfo) -> std::time::Duration {
    if file.created_s > 0 {
        let created =
            SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(file.created_s as u64);
        return now.duration_since(created).unwrap_or_default();
    }
    now.duration_since(file.modified).unwrap_or_default()
}

fn now_s() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Duration;

    use crate::stream::store::{Channel, Limits, write_record};
    use crate::test_support::temp_dir;

    fn store(label: &str) -> (std::sync::Arc<StreamStore>, std::path::PathBuf) {
        let dir = temp_dir(label);
        let store = StreamStore::open(dir.clone(), Limits::default()).expect("open store");
        (store, dir)
    }

    fn record(store: &StreamStore, path: &std::path::Path, closed: bool, t: i64) {
        let mut file = store.open_append(path).expect("append");
        write_record(
            &mut file,
            &Record::R {
                l: 1,
                f: false,
                c: Channel::Stdout,
                p: false,
                ts: t,
                d: "line".to_string(),
                partial: false,
            },
        )
        .expect("record");
        if closed {
            write_record(
                &mut file,
                &Record::End {
                    t,
                    reason: EndReason::SourceEnd,
                },
            )
            .expect("end");
        }
    }

    #[test]
    fn a_startup_seal_closes_what_a_previous_process_left_open() {
        let (store, _dir) = store("janitor-seal");
        let open = store.create(Some("a")).expect("create");
        assert_eq!(seal(&store).expect("seal"), 1);
        let files = store.scan().expect("scan");
        assert!(files.iter().all(|file| file.closed), "every file is closed");
        assert_eq!(store.end_reason(&open.path), Some(EndReason::NodeShutdown));
        // Sealing twice writes nothing: the file is already closed.
        assert_eq!(seal(&store).expect("second seal"), 0);
    }

    #[test]
    fn an_open_file_is_never_removed_for_any_reason() {
        let (store, _dir) = store("janitor-open");
        let open = store.create(Some("a")).expect("create");
        record(&store, &open.path, false, 0);
        // Long past every lifetime, and the quota is already exceeded, but a file
        // that is still being written must survive both.
        let report = sweep(
            &store,
            SystemTime::now() + Duration::from_secs(60 * 60 * 48),
        )
        .expect("sweep");
        assert_eq!(report.removed, 0);
        assert!(open.path.exists());
    }

    #[test]
    fn an_idle_closed_file_is_removed_and_its_bytes_are_counted() {
        let (store, _dir) = store("janitor-idle");
        let closed = store.create(Some("a")).expect("create");
        record(&store, &closed.path, true, 0);
        let bytes = std::fs::metadata(&closed.path).expect("meta").len();
        // Two hours idle: past the one-hour sliding TTL.
        let report =
            sweep(&store, SystemTime::now() + Duration::from_secs(60 * 60 * 2)).expect("sweep");
        assert_eq!(report.removed, 1);
        assert_eq!(report.freed, bytes);
        assert!(!closed.path.exists());
    }

    #[test]
    fn a_sweep_is_idempotent_and_a_second_one_finds_nothing() {
        let (store, _dir) = store("janitor-idempotent");
        let closed = store.create(Some("a")).expect("create");
        record(&store, &closed.path, true, 0);
        let now = SystemTime::now() + Duration::from_secs(60 * 60 * 2);
        assert_eq!(sweep(&store, now).expect("first").removed, 1);
        let second = sweep(&store, now).expect("second");
        assert_eq!(second.removed, 0);
        assert_eq!(second.freed, 0);
    }

    #[test]
    fn a_failed_removal_frees_nothing_and_keeps_the_file() {
        let (store, dir) = store("janitor-failed");
        let closed = store.create(Some("a")).expect("create");
        record(&store, &closed.path, true, 0);
        // A directory that refuses deletion: the file is there, the sweep wanted it
        // gone, and the report must not claim the bytes back.
        let mut permissions = std::fs::metadata(&dir).expect("meta").permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&dir, permissions).expect("read-only dir");
        let report =
            sweep(&store, SystemTime::now() + Duration::from_secs(60 * 60 * 2)).expect("sweep");
        // Root ignores a read-only directory; a failure would be reported instead.
        if report.removed == 0 {
            assert_eq!(report.freed, 0);
            assert_eq!(report.failed, 1);
            assert!(closed.path.exists());
        }
        let mut permissions = std::fs::metadata(&dir).expect("meta").permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        std::fs::set_permissions(&dir, permissions).expect("writable dir");
    }

    #[test]
    fn the_quota_is_enforced_oldest_closed_first() {
        let dir = temp_dir("janitor-quota");
        let store = StreamStore::open(
            dir,
            // One byte of retention and eight of quota: the smallest limits the
            // contract accepts, so two files are already over it.
            Limits {
                retain: 1,
                compact_at: 2,
                discard: 3,
                quota: 8,
                ..Limits::default()
            },
        )
        .expect("open");
        let first = store.create(Some("a")).expect("first");
        record(&store, &first.path, true, 0);
        let second = store.create(Some("a")).expect("second");
        record(&store, &second.path, false, 0);
        let report = sweep(&store, SystemTime::now()).expect("sweep");
        // Only the closed one goes; the open one keeps the directory over quota.
        assert_eq!(report.removed, 1);
        assert!(!first.path.exists());
        assert!(second.path.exists());
    }
}
