use super::*;
use crate::key::{agent_prefix, parse_base36};
use crate::limits::DEFAULT_MAX_LIFETIME_MS;
use crate::record::{Channel, parse_record};
use crate::test_support::Harness;

fn harness() -> Harness {
  Harness::open(Limits::default())
}

fn segment(l: u64, text: &str) -> Record {
  Record::R {
    l,
    f: false,
    c: Channel::Stdout,
    p: false,
    ts: 0,
    d: text.to_string(),
    partial: false,
  }
}

#[test]
fn the_epoch_starts_at_one_and_only_grows() {
  let harness = harness();
  assert_eq!(harness.store.epoch(), 1);
  let second = harness.reopen();
  assert_eq!(second.epoch(), 2);
}

#[test]
fn a_created_file_starts_with_meta_and_names_one_agent() {
  let harness = harness();
  let handle = harness.store.create(Some("agent-7f3")).expect("create");
  assert_eq!(handle.id, "1-1");
  let name = handle.key.as_str();
  assert!(
    name.starts_with(&format!("{}-1-1", agent_prefix(Some("agent-7f3")))),
    "{name}"
  );
  assert!(name.ends_with(".jsonl"), "{name}");
  let text = harness.storage.text(&handle.key);
  assert!(text.ends_with('\n'));
  let record = parse_record(text.trim_end()).expect("meta record");
  assert_eq!(record.kind(), "meta");
  assert!(text.starts_with("{\"k\":\"meta\",\"v\":1,"), "{text}");
}

#[test]
fn a_second_result_of_the_same_agent_gets_the_next_counter() {
  let harness = harness();
  let first = harness.store.create(Some("a")).expect("first");
  let second = harness.store.create(Some("a")).expect("second");
  assert_eq!(first.id, "1-1");
  assert_eq!(second.id, "1-2");
  assert_ne!(first.key, second.key);
}

#[test]
fn an_id_resolves_only_under_its_own_agents_prefix() {
  let harness = harness();
  let handle = harness.store.create(Some("agent-a")).expect("create");
  assert_eq!(
    harness
      .store
      .resolve(Some("agent-a"), &handle.id)
      .expect("own"),
    handle.key
  );
  assert!(
    harness.store.resolve(Some("agent-b"), &handle.id).is_err(),
    "another agent's prefix names nothing"
  );
  assert!(harness.store.resolve(Some("agent-a"), "../1-1").is_err());
  assert!(harness.store.resolve(Some("agent-a"), "nonsense").is_err());
}

#[test]
fn a_listing_sees_only_this_agents_files() {
  let harness = harness();
  let mine = harness.store.create(Some("agent-a")).expect("mine");
  harness.store.create(Some("agent-b")).expect("theirs");
  let listed = harness.store.list(Some("agent-a")).expect("list");
  assert_eq!(listed.len(), 1);
  assert_eq!(listed[0].id, mine.id);
  assert_eq!(listed[0].lines, 0);
  assert!(!listed[0].closed);
}

#[test]
fn an_end_record_closes_a_file_and_a_scan_reads_it_back() {
  let harness = harness();
  let handle = harness.store.create(Some("a")).expect("create");
  {
    let mut file = harness.store.open_append(&handle.key).expect("append");
    write_record(&mut file, &segment(1, "one")).expect("record");
    write_record(&mut file, &segment(2, "two")).expect("record");
    write_record(
      &mut file,
      &Record::End {
        t: 7,
        reason: EndReason::SourceEnd,
      },
    )
    .expect("end");
  }

  let files = harness.store.scan().expect("scan");
  assert_eq!(files.len(), 1);
  assert!(files[0].closed);
  assert_eq!(files[0].lines, 2);
  assert_eq!(files[0].id, handle.id);
  assert_eq!(
    harness.store.end_reason(&handle.key),
    Some(EndReason::SourceEnd)
  );
}

#[test]
fn a_generation_change_drops_the_checkpoints_of_that_file() {
  let harness = harness();
  let handle = harness.store.create(Some("a")).expect("create");
  let generation = harness.store.generation(&handle.key);
  harness.store.remember(
    &handle.key,
    Checkpoints {
      generation,
      points: vec![(0, 1)],
      folded: vec![(0, 1)],
      total_lines: 1,
      total_folded: 1,
      first_line: 1,
      partial_first_line: false,
      bytes: 0,
      closed: false,
      end: None,
    },
  );
  assert!(harness.store.checkpoints(&handle.key, generation).is_some());
  harness.store.bump_generation(&handle.key);
  assert!(harness.store.checkpoints(&handle.key, generation).is_none());
}

#[test]
fn a_removal_reports_the_bytes_it_freed_and_clears_the_cache() {
  let harness = harness();
  let handle = harness.store.create(Some("a")).expect("create");
  {
    let mut file = harness.store.open_append(&handle.key).expect("append");
    write_record(&mut file, &segment(1, "one")).expect("record");
  }
  let bytes = harness.storage.bytes(&handle.key).len() as u64;
  assert_eq!(harness.store.remove(&handle.key).expect("remove"), bytes);
  assert!(!harness.storage.exists(&handle.key));
  assert_eq!(harness.store.generation(&handle.key), 0);
  assert!(harness.store.remove(&handle.key).is_err(), "already gone");
}

#[test]
fn limits_are_checked_in_the_contract_order() {
  let limits = Limits::default();
  assert!(limits.check().is_ok());
  let unordered = Limits {
    retain: 1024,
    compact_at: 512,
    ..Limits::default()
  };
  assert!(unordered.check().is_err());
  let small_quota = Limits {
    quota: 1024,
    ..Limits::default()
  };
  assert!(small_quota.check().is_err());
  let impossible_ttl = Limits {
    idle_ttl_ms: DEFAULT_MAX_LIFETIME_MS + 1000,
    ..Limits::default()
  };
  assert!(impossible_ttl.check().is_err());
}

#[test]
fn a_restart_bumps_the_epoch_and_still_resolves_old_files() {
  let harness = harness();
  let first = harness.store.create(Some("a")).expect("create");
  let reopened = harness.reopen();
  let next = reopened.create(Some("a")).expect("create");
  assert_eq!(next.id, "2-1", "the epoch moved, the counter restarted");
  assert_eq!(
    reopened.resolve(Some("a"), &first.id).expect("old id"),
    first.key
  );
}

#[test]
fn base36_and_ids_round_trip() {
  for value in [0u64, 1, 35, 36, 1295, 1296, u32::MAX as u64, 1 << 40] {
    let text = base36(value);
    assert_eq!(parse_base36(&text), Some(value), "{text}");
  }
  assert_eq!(base36(1295), "zz");
  assert_eq!(base36(1296), "100");
  assert!(is_id("3-1k"));
  assert!(is_id("z-1"));
  assert!(!is_id("3"));
  assert!(!is_id("3-"));
  assert!(!is_id("-1"));
  assert!(!is_id("../3-1"));
  assert!(!is_id("3-1/x"));
  assert!(!is_id("3-1K"));
  assert_eq!(agent_prefix(None), "0");
  assert_eq!(agent_prefix(Some("")), "0");
  assert_eq!(agent_prefix(Some("a")), "me");
  assert!(
    agent_prefix(Some("agent-7f3"))
      .chars()
      .all(|c| c.is_ascii_lowercase() || ('2'..='7').contains(&c))
  );
}

#[test]
fn a_write_handle_that_was_replaced_keeps_appending() {
  // The port's `replace` is what a rewrite stages into: it must truncate, and the
  // handle it returns must be a working writer.
  let harness = harness();
  let handle = harness.store.create(Some("a")).expect("create");
  {
    let mut file = harness
      .store
      .storage()
      .replace(&handle.key)
      .expect("replace");
    file.write_all(b"x\n").expect("write");
  }
  assert_eq!(harness.storage.text(&handle.key), "x\n");
}
