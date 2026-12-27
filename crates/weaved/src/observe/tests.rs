use super::*;
use crate::test_support::temp_dir;

fn sample(label: &str) -> PathBuf {
  let path = temp_dir(label).join("a.rs");
  std::fs::write(&path, "fn main() {}\n").expect("write");
  std::fs::canonicalize(&path).expect("canonical")
}

#[test]
fn a_read_authorises_a_write_inside_the_window() {
  let path = sample("watch-fresh");
  let watch = Watch::default();
  watch.record(&path, "v1-a");
  assert_eq!(watch.fresh(&path).expect("fresh"), "v1-a");
  watch.confirm(&path, "v1-a").expect("the same version");
}

#[test]
fn a_path_that_was_never_read_is_not_observed() {
  let path = sample("watch-missing");
  let watch = Watch::default();
  let error = watch.fresh(&path).expect_err("never read");
  assert_eq!(error.reason(), Some(REASON_NOT_OBSERVED));
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::PreconditionFailed
  );
}

#[test]
fn a_reading_older_than_the_window_expires_and_is_forgotten() {
  let path = sample("watch-expired");
  let watch = Watch::default();
  let old = Instant::now()
    .checked_sub(WATCH_TTL + Duration::from_secs(1))
    .expect("an instant in the past");
  watch.record_at(&path, "v1-a", old);
  let error = watch.fresh(&path).expect_err("expired");
  assert_eq!(error.reason(), Some(REASON_WATCH_EXPIRED));
  assert_eq!(
    watch.len(),
    0,
    "an expired entry is dropped as it is noticed"
  );
}

#[test]
fn a_declared_version_this_connection_did_not_read_is_not_observed() {
  let path = sample("watch-mismatch");
  let watch = Watch::default();
  watch.record(&path, "v2-b");
  let error = watch.confirm(&path, "v1-a").expect_err("other version");
  assert_eq!(error.reason(), Some(REASON_NOT_OBSERVED));
  let data = error.data.expect("data");
  assert_eq!(data["declared"], "v1-a");
  assert_eq!(data["observed"], "v2-b");
}

#[test]
fn two_spellings_of_one_file_are_one_entry() {
  let path = sample("watch-spellings");
  let watch = Watch::default();
  // The caller resolves paths before it records, so the entry is the canonical
  // one; a dotted spelling of the same path must not create a second entry.
  let dotted = path.parent().expect("parent").join(".").join("a.rs");
  watch.record(&path, "v1-a");
  assert_eq!(watch.fresh(&dotted).expect("the same file"), "v1-a");
  assert_eq!(watch.len(), 1);
}

#[test]
fn recording_prunes_the_window_and_bounds_the_map() {
  let watch = Watch::default();
  let dir = temp_dir("watch-bounded");
  let old = Instant::now()
    .checked_sub(WATCH_TTL + Duration::from_secs(1))
    .expect("an instant in the past");
  for index in 0..8 {
    watch.record_at(&dir.join(format!("old{index}")), "v", old);
  }
  // One fresh record sweeps everything the window has already lost.
  watch.record(&dir.join("fresh"), "v1-a");
  assert_eq!(watch.len(), 1);

  for index in 0..MAX_ENTRIES + 8 {
    watch.record(&dir.join(format!("file{index}")), "v");
  }
  assert_eq!(
    watch.len(),
    MAX_ENTRIES,
    "the map does not grow without bound"
  );
}

#[test]
fn a_reconnecting_connection_starts_with_nothing_observed() {
  let path = sample("watch-reconnect");
  let first = Watch::default();
  first.record(&path, "v1-a");
  let second = Watch::default();
  let error = second
    .fresh(&path)
    .expect_err("a new connection read nothing");
  assert_eq!(error.reason(), Some(REASON_NOT_OBSERVED));
}
