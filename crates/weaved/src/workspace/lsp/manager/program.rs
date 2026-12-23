//! Bounded, unpaged program data for LSP read answers.
//!
//! The page is the model-facing projection; this module produces the complete
//! per-server answer for a trusted programmatic consumer that explicitly asks
//! for it with `program_bytes`. The value is built from the same rows the page
//! is rendered from, before any selection or folding, and is never derived
//! from rendered text. A value that does not fit the requested budget is
//! reported as `limit`, never truncated into a partial-looking answer.

use serde::Serialize;
use serde_json::Value;
use sigil_protocol::rpc::shared::{MAX_PROGRAM_BYTES, ProgramData, encoded_size};

/// Build optional program data from one call's complete unpaged value.
///
/// `requested` is the caller's `program_bytes`; `None` leaves the field
/// absent and never invokes `build`. `failed` is true when at least one server
/// failed, which turns a complete answer into `partial` with `server_error`.
/// Zero yields `limit` without constructing the answer.
pub(super) fn produce(
  requested: Option<u64>,
  failed: bool,
  build: impl FnOnce() -> Value,
) -> Option<ProgramData> {
  let max_bytes = requested?;
  if max_bytes == 0 {
    return Some(ProgramData::limit());
  }
  let answer = ProgramData::bounded(build(), max_bytes);
  Some(if failed {
    answer.incomplete("server_error")
  } else {
    answer
  })
}

/// Build optional program data whose borrowed shape is measured first.
///
/// `measured` must serialise to the same JSON object `build` produces. An
/// answer that cannot fit the budget is reported as `limit` without calling
/// `build`, so rows whose wire shape owns copies of shared strings are never
/// expanded only to be discarded at `program_bytes: 1`.
pub(super) fn produce_measured<T: Serialize + ?Sized>(
  requested: Option<u64>,
  failed: bool,
  measured: &T,
  build: impl FnOnce() -> Value,
) -> Option<ProgramData> {
  let max_bytes = requested?;
  if max_bytes == 0 {
    return Some(ProgramData::limit());
  }
  let limit = max_bytes.min(MAX_PROGRAM_BYTES);
  if encoded_size(measured, limit).is_none() {
    return Some(ProgramData::limit());
  }
  let answer = ProgramData::bounded(build(), max_bytes);
  Some(if failed {
    answer.incomplete("server_error")
  } else {
    answer
  })
}

#[cfg(test)]
mod tests {
  use serde_json::json;
  use sigil_protocol::rpc::shared::ProgramStatus;

  use super::*;

  #[test]
  fn absent_request_builds_nothing_and_zero_limit_omits_the_value() {
    let built = std::cell::Cell::new(false);
    let none = produce(None, false, || {
      built.set(true);
      json!({ "servers": [] })
    });
    assert!(none.is_none());
    assert!(!built.get());

    let zero = produce(Some(0), false, || json!({ "servers": [] })).expect("requested");
    assert_eq!(zero.status, ProgramStatus::Limit);
    assert!(zero.value.is_none());
    assert_eq!(zero.reason.as_deref(), Some("program_bytes"));
  }

  #[test]
  fn a_failed_server_makes_a_fitting_value_partial_and_an_oversized_one_limit() {
    let value =
      || json!({ "servers": [{ "server": "ra", "locations": [], "error": { "code": "x" } }] });
    let partial = produce(Some(4_096), true, value).expect("requested");
    assert_eq!(partial.status, ProgramStatus::Partial);
    assert_eq!(partial.reason.as_deref(), Some("server_error"));
    assert!(partial.value.is_some());

    let limited = produce(Some(8), true, value).expect("requested");
    assert_eq!(limited.status, ProgramStatus::Limit);
    assert!(limited.value.is_none());
    assert_eq!(limited.reason.as_deref(), Some("program_bytes"));
  }

  #[test]
  fn borrowed_program_data_that_cannot_fit_is_limited_before_building() {
    let built = std::cell::Cell::new(false);
    let measured = vec!["one", "two", "three"];
    let limited = produce_measured(Some(1), false, &measured, || {
      built.set(true);
      json!({ "servers": [] })
    })
    .expect("requested");
    assert_eq!(limited.status, ProgramStatus::Limit);
    assert!(limited.value.is_none());
    assert!(
      !built.get(),
      "an over-budget borrowed answer never expands its owned rows"
    );

    let fitted = produce_measured(Some(128), false, &measured, || {
      built.set(true);
      json!(["one", "two", "three"])
    })
    .expect("requested");
    assert_eq!(fitted.status, ProgramStatus::Complete);
    assert!(built.get());
    assert_eq!(fitted.value, Some(json!(["one", "two", "three"])));

    let zero = produce_measured(Some(0), false, &measured, || {
      panic!("a zero budget builds nothing")
    })
    .expect("requested");
    assert_eq!(zero.status, ProgramStatus::Limit);
  }

  #[test]
  fn a_fitting_value_without_failures_is_complete_and_keeps_its_rows() {
    let complete = produce(Some(4_096), false, || {
      json!({ "servers": [{ "server": "ra", "locations": [
        { "path": "src/a.rs", "line": 1, "column": 2 },
        { "path": "src/a.rs", "line": 1, "column": 2 },
      ] }] })
    })
    .expect("requested");
    assert_eq!(complete.status, ProgramStatus::Complete);
    assert!(complete.reason.is_none());
    let value = complete.value.expect("complete value");
    assert_eq!(
      value["servers"][0]["locations"].as_array().map(Vec::len),
      Some(2),
      "duplicate rows are not deduplicated"
    );
  }
}
