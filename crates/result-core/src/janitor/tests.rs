use super::*;
use crate::limits::Limits;
use crate::record::Channel;
use crate::test_support::Harness;
use crate::{Key, write_record};

fn record(store: &Store<crate::test_support::MemStorage>, key: &Key, closed: bool, t: i64) {
  let mut file = store.open_append(key).expect("append");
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
        submission: None,
      },
    )
    .expect("end");
  }
}

#[test]
fn a_startup_seal_closes_what_a_previous_process_left_open() {
  let harness = Harness::open(Limits::default());
  let open = harness.store.create(Some("a")).expect("create");
  assert_eq!(seal(&harness.store).expect("seal"), 1);
  let files = harness.store.scan().expect("scan");
  assert!(files.iter().all(|file| file.closed), "every file is closed");
  assert_eq!(
    harness.store.end_reason(&open.key),
    Some(EndReason::NodeShutdown)
  );
  // Sealing twice writes nothing: the file is already closed.
  assert_eq!(seal(&harness.store).expect("second seal"), 0);
}

#[test]
fn an_open_file_is_never_removed_for_any_reason() {
  let harness = Harness::open(Limits::default());
  let open = harness.store.create(Some("a")).expect("create");
  record(&harness.store, &open.key, false, 0);
  // Long past every lifetime, and the namespace is already over quota, but a
  // file that is still being written must survive both.
  harness.advance(60 * 60 * 48 * 1000);
  let report = harness.sweep();
  assert_eq!(report.removed, 0);
  assert!(harness.storage.exists(&open.key));
}

#[test]
fn an_idle_closed_file_is_removed_and_its_bytes_are_counted() {
  let harness = Harness::open(Limits::default());
  let closed = harness.store.create(Some("a")).expect("create");
  record(&harness.store, &closed.key, true, 0);
  let bytes = harness.storage.bytes(&closed.key).len() as u64;
  // Two hours idle: past the one-hour sliding TTL.
  harness.advance(60 * 60 * 2 * 1000);
  let report = harness.sweep();
  assert_eq!(report.removed, 1);
  assert_eq!(report.freed, bytes);
  assert!(!harness.storage.exists(&closed.key));
}

#[test]
fn a_sweep_is_idempotent_and_a_second_one_finds_nothing() {
  let harness = Harness::open(Limits::default());
  let closed = harness.store.create(Some("a")).expect("create");
  record(&harness.store, &closed.key, true, 0);
  harness.advance(60 * 60 * 2 * 1000);
  assert_eq!(harness.sweep().removed, 1);
  let second = harness.sweep();
  assert_eq!(second.removed, 0);
  assert_eq!(second.freed, 0);
}

#[test]
fn a_failed_removal_frees_nothing_and_keeps_the_file() {
  let harness = Harness::open(Limits::default());
  let closed = harness.store.create(Some("a")).expect("create");
  record(&harness.store, &closed.key, true, 0);
  harness.storage.deny_removal(true);
  harness.advance(60 * 60 * 2 * 1000);
  let report = harness.sweep();
  assert_eq!(report.removed, 0);
  assert_eq!(report.freed, 0);
  assert_eq!(report.failed, 1);
  assert!(harness.storage.exists(&closed.key));
  harness.storage.deny_removal(false);
}

#[test]
fn the_quota_is_enforced_oldest_closed_first() {
  let harness = Harness::open(
    // One byte of retention and eight of quota: the smallest limits the
    // contract accepts, so two files are already over it.
    Limits {
      retain: 1,
      compact_at: 2,
      discard: 3,
      quota: 8,
      ..Limits::default()
    },
  );
  let first = harness.store.create(Some("a")).expect("first");
  record(&harness.store, &first.key, true, 0);
  let second = harness.store.create(Some("a")).expect("second");
  record(&harness.store, &second.key, false, 0);
  let report = harness.sweep();
  // Only the closed one goes; the open one keeps the namespace over quota.
  assert_eq!(report.removed, 1);
  assert!(!harness.storage.exists(&first.key));
  assert!(harness.storage.exists(&second.key));
}

#[test]
fn a_read_slides_the_idle_clock_but_not_the_absolute_lifetime() {
  let harness = Harness::open(Limits::default());
  let closed = harness.store.create(Some("a")).expect("create");
  record(&harness.store, &closed.key, true, 0);
  // Forty minutes pass, the file is read, and another forty: an idle TTL of an
  // hour has not elapsed since the read, so it survives.
  harness.advance(40 * 60 * 1000);
  harness.store.touch(&closed.key);
  harness.advance(40 * 60 * 1000);
  assert_eq!(harness.sweep().removed, 0, "the read kept it alive");
  // A day later the absolute lifetime wins even though the idle clock was slid.
  harness.store.touch(&closed.key);
  harness.advance(24 * 60 * 60 * 1000);
  assert_eq!(harness.sweep().removed, 1);
}
