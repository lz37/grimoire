use serde_json::json;

use super::*;

fn fields(value: Value) -> Map<String, Value> {
  match value {
    Value::Object(map) => map,
    other => panic!("a notice payload is an object, got {other}"),
  }
}

#[test]
fn one_key_is_one_notice_and_the_latest_payload_wins() {
  let hub = Notices::with_window(Duration::from_millis(20));
  hub.post(
    "proj",
    "docs",
    "mcp_catalog_changed",
    fields(json!({"reason": "first"})),
  );
  assert!(
    hub.ready(Instant::now()).is_empty(),
    "the window is still open"
  );

  hub.post(
    "proj",
    "docs",
    "mcp_catalog_changed",
    fields(json!({"reason": "second"})),
  );
  std::thread::sleep(Duration::from_millis(30));
  let ready = hub.ready(Instant::now());
  assert_eq!(ready.len(), 1, "two events, one notice: {ready:?}");
  assert_eq!(ready[0].kind, "mcp_catalog_changed");
  assert_eq!(ready[0].data["reason"], "second");
  assert_eq!(ready[0].data["workspace"], "proj");
  assert_eq!(ready[0].data["server"], "docs");
  assert!(
    hub.ready(Instant::now()).is_empty(),
    "a notice is delivered once"
  );
}

#[test]
fn a_repeated_event_pushes_the_window_out() {
  let hub = Notices::with_window(Duration::from_millis(40));
  hub.post("proj", "ra", "lsp_exited", fields(json!({})));
  for _ in 0..3 {
    std::thread::sleep(Duration::from_millis(15));
    hub.post("proj", "ra", "lsp_exited", fields(json!({})));
  }
  // 45 ms have passed but the last post was 15 ms ago: a crash loop is one
  // notice after the loop stops, not one per crash.
  assert!(hub.ready(Instant::now()).is_empty());
  std::thread::sleep(Duration::from_millis(50));
  assert_eq!(hub.ready(Instant::now()).len(), 1);
}

#[test]
fn a_boolean_that_was_true_in_the_window_stays_true() {
  let hub = Notices::with_window(Duration::from_millis(10));
  // Two events, each naming both booleans: the second says `resources`
  // changed, not that `tools` did not.
  hub.post(
    "proj",
    "docs",
    "mcp_catalog_changed",
    fields(json!({"tools": true, "resources": false})),
  );
  hub.post(
    "proj",
    "docs",
    "mcp_catalog_changed",
    fields(json!({"tools": false, "resources": true})),
  );
  std::thread::sleep(Duration::from_millis(20));
  let ready = hub.ready(Instant::now());
  assert_eq!(ready.len(), 1);
  assert_eq!(ready[0].data["tools"], true);
  assert_eq!(ready[0].data["resources"], true);
}

#[test]
fn different_servers_and_kinds_do_not_collapse_together() {
  let hub = Notices::with_window(Duration::from_millis(10));
  hub.post("proj", "ra", "lsp_exited", fields(json!({})));
  hub.post("proj", "eslint", "lsp_exited", fields(json!({})));
  hub.post(
    "proj",
    "ra",
    "mcp_catalog_changed",
    fields(json!({"tools": true})),
  );
  hub.post("other", "ra", "lsp_exited", fields(json!({})));
  std::thread::sleep(Duration::from_millis(20));
  let mut ready = hub.ready(Instant::now());
  ready.sort_by(|left, right| {
    left.data["workspace"]
      .as_str()
      .cmp(&right.data["workspace"].as_str())
      .then_with(|| left.kind.cmp(right.kind))
  });
  assert_eq!(ready.len(), 4, "{ready:?}");
  assert!(
    ready
      .iter()
      .all(|notice| notice.kind == "lsp_exited" || notice.kind == "mcp_catalog_changed")
  );
}

#[test]
fn the_store_is_bounded_and_drops_the_fact_closest_to_delivery() {
  let hub = Notices::with_window(Duration::from_secs(60));
  for index in 0..PENDING {
    hub.post(
      "proj",
      &format!("s{index}"),
      "lsp_exited",
      fields(json!({})),
    );
  }
  assert_eq!(hub.len(), PENDING);
  hub.post("proj", "extra", "lsp_exited", fields(json!({})));
  assert_eq!(hub.len(), PENDING, "the store does not grow without bound");
  // The newest key is held; one of the older ones made room for it.
  let mut state = hub.lock();
  assert!(state.keys().any(|key| key.1 == "extra"));
  state.clear();
}
