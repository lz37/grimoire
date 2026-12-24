//! Host-side tests of the bridge: the port, the framing and the handle tables.
//!
//! These run on the target the tests are compiled for (x86_64), where the same
//! `Backend`/`Sink`/`Reader` code runs against [`MemCalls`] instead of a JS object.
//! The result *semantics* are `result-core`'s and are covered by the shared
//! conformance corpus; these tests cover what the corpus cannot see: the port's
//! own forwarding, a host failure surviving as its own code, the epoch bump and
//! seal of a restart, and the exported framing.

use std::io::{self, Read, Seek, SeekFrom, Write};
use std::rc::Rc;

use serde_json::{Value, json};

use super::*;
use crate::Storage;
use crate::wasm::bridge::HostFailure;
use crate::wasm::test_support::MemCalls;

/// Limits small enough to reach a real page and a real sweep quickly.
fn limits() -> Limits {
  Limits {
    retain: 3_000,
    compact_at: 6_000,
    discard: 200_000,
    idle_ttl_ms: 60_000,
    max_lifetime_ms: 600_000,
    quota: 100_000,
    sweep_interval_ms: 1_000,
  }
}

fn backend(calls: &MemCalls) -> Backend {
  Backend::new(Bridge::install(Rc::new(calls.clone())))
}

/// Split one frame back into its header and its body.
fn frame(bytes: &[u8]) -> (Value, &[u8]) {
  let length = u32::from_le_bytes(bytes[..4].try_into().expect("frame length")) as usize;
  let header: Value = serde_json::from_slice(&bytes[4..4 + length]).expect("frame header");
  (header, &bytes[4 + length..])
}

fn parse(text: &str) -> Value {
  serde_json::from_str(text).expect("JSON answer")
}

#[test]
fn the_port_moves_the_bytes_the_core_plans() {
  let calls = MemCalls::at(1_000);
  let backend = backend(&calls);

  // create → write → sync → drop closes the handle.
  let key = crate::Key::new("one.jsonl");
  let mut sink = backend.create(&key).expect("create");
  sink.write_all(b"one\n").expect("write");
  sink.sync().expect("sync");
  drop(sink);
  assert_eq!(backend.len(&key).expect("len"), 4);

  // append picks the file up where it ended.
  let mut sink = backend.append(&key).expect("append");
  sink.write_all(b"two\n").expect("write");
  drop(sink);

  // open → seek → read, both to an absolute offset and back from the cursor.
  let mut source = backend.open(&key).expect("open");
  source.seek(SeekFrom::Start(4)).expect("seek");
  let mut rest = String::new();
  source.read_to_string(&mut rest).expect("read");
  assert_eq!(rest, "two\n");
  source.seek(SeekFrom::Current(-4)).expect("seek back");
  let mut last = [0u8; 4];
  source.read_exact(&mut last).expect("read exact");
  assert_eq!(&last, b"two\n");
  drop(source);

  // replace truncates, and rename moves the staged rewrite into place.
  let staged = crate::Key::new("one.jsonl.tmp");
  let mut sink = backend.replace(&staged).expect("replace");
  sink.write_all(b"kept\n").expect("write");
  drop(sink);
  backend.rename(&staged, &key).expect("rename");

  // A read slides the file's idle clock.
  calls.advance(5);
  backend.touch(&key).expect("touch");

  let entries = backend.scan().expect("scan");
  assert_eq!(entries.len(), 1);
  assert_eq!(entries[0].key.as_str(), "one.jsonl");
  assert_eq!(entries[0].bytes, 5);
  assert_eq!(entries[0].modified_ms, calls.now());

  // create refuses an existing key, and remove leaves nothing behind.
  let error = backend
    .create(&crate::Key::new("one.jsonl"))
    .err()
    .expect("create refuses a key that exists");
  assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
  assert!(io_failure(&error).contains("precondition_failed"));

  backend.remove(&key).expect("remove");
  assert_eq!(
    backend.len(&key).expect_err("gone").kind(),
    io::ErrorKind::NotFound
  );
  assert!(backend.scan().expect("scan").is_empty());
}

#[test]
fn a_host_failure_keeps_its_message_and_payload() {
  let calls = MemCalls::at(0);
  calls.refuse(
    "secret.jsonl",
    HostFailure {
      code: "permission_denied".to_string(),
      message: "the host refused to read secret.jsonl".to_string(),
      data: Some(json!({ "reason": "acl" })),
    },
  );
  let backend = backend(&calls);
  let error = backend
    .len(&crate::Key::new("secret.jsonl"))
    .expect_err("refused");
  assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
  // The code is the protocol's projection of the host's io kind — no storage failure
  // invents a code no `CoreError` consumer knows — while the host's own words and
  // payload survive intact.
  let body = parse(&io_failure(&error));
  assert_eq!(body["code"], "upstream_error");
  assert_eq!(body["message"], "the host refused to read secret.jsonl");
  assert_eq!(body["data"]["reason"], "acl");
}

#[test]
fn a_restart_bumps_the_epoch_and_seals_what_it_inherits() {
  let calls = MemCalls::at(1_000);
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge.clone(), limits()).expect("open");
  assert_eq!(store.epoch(), 1);

  let stream = Stream::create(store.clone(), None, 0).expect("create");
  stream.write(Channel::Stdout, b"orphan\n");
  let id = stream.id().expect("the create stream has a file");
  let key = stream.key().expect("the create stream has a key");
  assert!(!stream.closed());

  // The same namespace as a second process sees it.
  let restarted = open_with(bridge, limits()).expect("reopen");
  assert_eq!(restarted.epoch(), 2);
  let sealed = calls.text(key.as_str());
  let last = sealed.lines().last().expect("an end record");
  match crate::parse_record(last).expect("a record") {
    crate::Record::End { reason, .. } => {
      assert_eq!(reason, EndReason::NodeShutdown);
    }
    other => panic!("the seal wrote {other:?}"),
  }

  // A sealed result is closed, so it may expire without a producer's consent.
  calls.advance(limits().idle_ttl_ms as i64 + 1);
  let report = sweep(&restarted, restarted.now_ms()).expect("sweep");
  assert_eq!(report.removed, 1);
  assert_eq!(report.freed, sealed.len() as u64);
  assert_eq!(
    restarted.resolve(None, &id).expect_err("gone").kind(),
    io::ErrorKind::NotFound
  );
}

#[test]
fn a_hosts_initial_epoch_is_used_only_by_a_fresh_namespace() {
  let calls = MemCalls::at(1_000);
  let epoch = (1u64 << 63) | 0x1234_5678;
  calls.set_initial_epoch(Some(epoch));
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge.clone(), limits()).expect("open fresh");
  assert_eq!(store.epoch(), epoch);
  let first = store.create(Some("agent-a")).expect("create");
  assert_eq!(first.id, format!("{}-1", crate::base36(epoch)));

  let restarted = open_with(bridge, limits()).expect("reopen");
  assert_eq!(restarted.epoch(), epoch + 1);
  assert_eq!(
    restarted.resolve(Some("agent-a"), &first.id).expect("old"),
    first.key
  );
  let next = restarted.create(Some("agent-a")).expect("next");
  assert_eq!(next.id, format!("{}-1", crate::base36(epoch + 1)));
  assert_ne!(next.id, first.id);
}

#[test]
fn a_bridge_outlives_every_handle_that_still_names_it() {
  let calls = MemCalls::at(0);
  let before = crate::wasm::bridge::live_slots();
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let backend = Backend::new(bridge.clone());
  assert_eq!(crate::wasm::bridge::live_slots(), before + 1);

  // Releasing the store's handle does not invalidate the adapter.
  drop(bridge);
  assert_eq!(
    backend
      .len(&crate::Key::new("x.jsonl"))
      .expect_err("missing")
      .kind(),
    io::ErrorKind::NotFound
  );
  drop(backend);
  assert_eq!(crate::wasm::bridge::live_slots(), before);
}

#[test]
fn the_exported_surface_round_trips_through_the_registry() {
  let calls = MemCalls::at(1_000);
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge, limits()).expect("open");
  let handle = registry::insert_store(store);

  let epoch = parse(&store_epoch(handle).expect("epoch"));
  assert_eq!(epoch["epoch"], "1");
  assert_eq!(epoch["limits"]["retain"], 3_000);

  let stream = stream_create(handle, None, 0.0).expect("create");
  let id = parse(&stream_id(stream).expect("id"));
  let id_text = id["id"].as_str().expect("an id").to_string();
  assert!(id["key"].as_str().expect("a key").ends_with(".jsonl"));

  // One real line split across two chunks, then a blank line.
  let verdict = parse(&stream_write(stream, "stdout", b"alpha\nbe").expect("write"));
  assert_eq!(verdict["verdict"], "continue");
  stream_write(stream, "stderr", b"").expect("empty write");
  stream_write(stream, "stdout", b"ta\n\n").expect("write");

  let state = parse(&stream_state(stream).expect("state"));
  assert!(!state["closed"].as_bool().expect("closed"));
  assert_eq!(state["lines"], 3);

  let facts = parse(&stream_finish(stream, "source-end").expect("finish"));
  assert_eq!(facts["source_complete"], true);
  assert_eq!(facts["total_lines"], 3);
  assert_eq!(facts["bytes_seen"], 9);
  assert!(facts.get("incomplete_reason").is_none());

  let state = parse(&stream_state(stream).expect("state"));
  assert_eq!(state["closed"], true);

  let tail = stream_tail(stream).expect("tail");
  let (header, body) = frame(&tail);
  assert_eq!(header["stdout"]["bytes"], 11);
  assert_eq!(header["stderr"]["bytes"], 0);
  assert_eq!(body, b"alpha\nbeta\n");

  let page = stream_page(stream, vec!["1-".to_string()]).expect("page");
  let (header, body) = frame(&page);
  let text = String::from_utf8_lossy(body);
  assert!(text.contains("1:alpha"), "{text}");
  assert!(text.contains("2:beta"), "{text}");
  assert!(text.contains("3:"), "{text}");
  assert_eq!(header["firstLine"], 1);
  assert_eq!(header["lastLine"], 3);
  assert_eq!(header["totalLines"], 3);
  assert_eq!(header["closed"], true);
  assert_eq!(header["endReason"], "source-end");
  assert_eq!(header["facts"]["source_complete"], true);
  assert_eq!(header["textBytes"], body.len());

  let resolved = parse(&store_resolve(handle, None, &id_text).expect("resolve"));
  assert_eq!(
    resolved["key"].as_str().expect("key"),
    id["key"].as_str().expect("key")
  );

  let page = store_page(handle, None, &id_text, vec!["2-2".to_string()]).expect("page");
  let (header, _) = frame(&page);
  // `firstLine` is the file's own first line, not the page's.
  assert_eq!(header["firstLine"], 1);
  assert_eq!(header["lastLine"], 2);

  let list = parse(&store_list(handle, None).expect("list"));
  assert_eq!(list["results"][0]["id"], id_text);
  assert_eq!(list["results"][0]["closed"], true);
  assert_eq!(list["results"][0]["lines"], 3);

  // The page above slid the idle clock, so the sweep keeps the result.
  calls.advance(limits().idle_ttl_ms as i64 + 1);
  let body = store_page(handle, None, &id_text, vec!["1-".to_string()]).expect("page");
  let (header, _) = frame(&body);
  assert_eq!(header["totalLines"], 3);
  let report = parse(&store_sweep(handle).expect("sweep"));
  assert_eq!(report["removed"], 0);

  // Let it go idle, and the same sweep drops it.
  calls.advance(limits().idle_ttl_ms as i64 + 1);
  let report = parse(&store_sweep(handle).expect("sweep"));
  assert_eq!(report["removed"], 1);
  assert_eq!(
    parse(&store_resolve(handle, None, &id_text).expect_err("gone"))["code"],
    "gone"
  );

  assert_eq!(stream_release(stream).expect("release"), "{}");
  assert_eq!(
    parse(&stream_release(stream).expect_err("released"))["code"],
    "bad_frame"
  );
  assert_eq!(
    parse(&stream_state(9_999).expect_err("unknown"))["code"],
    "bad_frame"
  );
}

#[test]
fn an_unusable_budget_is_refused_before_the_core_sees_it() {
  let calls = MemCalls::at(0);
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge, limits()).expect("open");
  let handle = registry::insert_store(store);

  for bad in [-1.0, f64::NAN, f64::INFINITY, 1.5e300] {
    let error = parse(&stream_foreground(handle, None, bad).expect_err("refused"));
    assert_eq!(error["code"], "bad_frame");
  }
  let stream = stream_foreground(handle, None, 0.0).expect("the default budget");
  assert_eq!(parse(&stream_id(stream).expect("id"))["id"], Value::Null);
  assert_eq!(
    parse(&stream_page(stream, vec![]).expect_err("no file"))["code"],
    "gone"
  );
  stream_release(stream).expect("release");
}

#[test]
fn the_wire_vocabulary_is_the_cores() {
  assert_eq!(
    from_wire::<Channel>("channel", "stderr").expect("stderr"),
    Channel::Stderr
  );
  assert_eq!(
    from_wire::<EndReason>("end reason", "node-shutdown").expect("sealed"),
    EndReason::NodeShutdown
  );
  assert_eq!(
    parse(&from_wire::<Channel>("channel", "stdin").expect_err("unknown"))["code"],
    "bad_frame"
  );
}

#[test]
fn disposing_a_store_releases_its_handles_and_deletes_nothing() {
  let calls = MemCalls::at(0);
  let before = crate::wasm::bridge::live_slots();
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge, limits()).expect("open");
  let handle = registry::insert_store(store);
  let stream = stream_create(handle, None, 0.0).expect("create");
  stream_write(stream, "stdout", b"kept\n").expect("write");
  let key = calls
    .keys()
    .into_iter()
    .find(|key| key.ends_with(".jsonl"))
    .expect("the result has a file");
  let kept = calls.bytes(&key);
  assert!(!kept.is_empty());
  assert_eq!(crate::wasm::bridge::live_slots(), before + 1);

  // The host's shutdown: every handle goes, no byte does.
  assert_eq!(store_release(handle).expect("release"), "{}");
  assert_eq!(calls.bytes(&key), kept, "a dispose never deletes a result");
  assert_eq!(calls.text("epoch"), "1\n", "the epoch record is untouched");
  assert_eq!(
    parse(&store_epoch(handle).expect_err("released"))["code"],
    "bad_frame"
  );
  assert_eq!(
    parse(&stream_state(stream).expect_err("released"))["code"],
    "bad_frame"
  );
  assert_eq!(
    crate::wasm::bridge::live_slots(),
    before,
    "the JS callback table is freed with the last handle"
  );
}

#[test]
fn a_failed_write_is_reported_through_the_injected_host() {
  let calls = MemCalls::at(0);
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge, limits()).expect("open");
  let stream = Stream::create(store.clone(), None, 0).expect("create");
  let key = stream.key().expect("a create stream has a key");
  stream.write(Channel::Stdout, b"kept\n");

  // The host goes away mid-result: the core reports it through `Host::warn`
  // instead of silently dropping the bytes, and the result stays open.
  calls.refuse(
    key.as_str(),
    HostFailure::new("invalid_input", "the disk went away"),
  );
  stream.write(Channel::Stdout, b"lost\n");
  let warnings = calls.warnings();
  assert_eq!(warnings.len(), 1, "{warnings:?}");
  assert!(warnings[0].contains("stream write failed"), "{warnings:?}");

  let facts = stream.finish(EndReason::SourceEnd);
  assert!(!facts.source_complete);
  assert!(!stream.closed());
}

#[test]
fn a_folded_page_crosses_the_host_boundary_as_the_stored_segments() {
  let calls = MemCalls::at(1_000);
  let bridge = Bridge::install(Rc::new(calls.clone()));
  let store = open_with(bridge, limits()).expect("open");
  let handle = registry::insert_store(store);
  let mark = sigil_protocol::rpc::shared::CONTINUATION_MARK;

  let stream = stream_create(handle, None, 0.0).expect("create");
  let id = parse(&stream_id(stream).expect("id"))["id"]
    .as_str()
    .expect("an id")
    .to_string();
  // One 600-byte line, stored as three segments, then a second line.
  stream_write(stream, "stdout", &[b'x'; 600]).expect("write");
  stream_write(stream, "stdout", b"\ntail\n").expect("write");
  stream_finish(stream, "source-end").expect("finish");

  let page = store_page(handle, None, &id, vec![]).expect("the default page");
  let (header, body) = frame(&page);
  assert_eq!(header["firstLine"], 1);
  assert_eq!(header["lastLine"], 2);
  assert_eq!(header["totalLines"], 2);
  assert_eq!(header["truncated"], false);
  assert!(header["nextSelector"].is_null());
  assert_eq!(header["textBytes"], body.len());
  assert_eq!(
    String::from_utf8_lossy(body),
    format!(
      "1:{}\n{mark}{}\n{mark}{}\n2:tail",
      "x".repeat(240),
      "x".repeat(240),
      "x".repeat(120)
    )
  );

  // The logical coordinate selects the whole `l` group and serves the same
  // stored segments: `raw` removes the number and keeps every cut.
  let page = store_page(handle, None, &id, vec!["1-1".to_string()]).expect("the stored line");
  let (header, body) = frame(&page);
  assert_eq!(header["lastLine"], 1);
  assert_eq!(header["totalLines"], 2);
  assert_eq!(header["nextSelector"], json!(["2-2"]));
  assert_eq!(
    String::from_utf8_lossy(body),
    format!(
      "1:{}\n{mark}{}\n{mark}{}",
      "x".repeat(240),
      "x".repeat(240),
      "x".repeat(120)
    )
  );
  let page = store_page(
    handle,
    None,
    &id,
    vec!["1-1".to_string(), "raw".to_string()],
  )
  .expect("the stored line, raw");
  let (_, body) = frame(&page);
  assert_eq!(
    String::from_utf8_lossy(body),
    format!(
      "{}\n{mark}{}\n{mark}{}",
      "x".repeat(240),
      "x".repeat(240),
      "x".repeat(120)
    )
  );

  let page = store_page(handle, None, &id, vec!["folded:2-2".to_string()]).expect("slice");
  let (header, body) = frame(&page);
  assert_eq!(header["lastLine"], 1);
  assert_eq!(header["totalLines"], 2);
  assert_eq!(header["nextSelector"], json!(["folded:3-3"]));
  assert_eq!(
    String::from_utf8_lossy(body),
    format!("{mark}{}", "x".repeat(240))
  );

  let next = serde_json::from_value(header["nextSelector"].clone()).expect("continuation tokens");
  let page = store_page(handle, None, &id, next).expect("continuation inside the stored line");
  let (header, body) = frame(&page);
  assert_eq!(header["lastLine"], 1);
  assert_eq!(header["truncated"], true);
  assert_eq!(header["nextSelector"], json!(["folded:4-4"]));
  assert_eq!(
    String::from_utf8_lossy(body),
    format!("{mark}{}", "x".repeat(120))
  );

  let next = serde_json::from_value(header["nextSelector"].clone()).expect("continuation tokens");
  let page = store_page(handle, None, &id, next).expect("the next stored line");
  let (header, body) = frame(&page);
  assert_eq!(header["lastLine"], 2);
  assert_eq!(header["truncated"], false);
  assert!(header["nextSelector"].is_null());
  assert_eq!(body, b"2:tail");

  // `raw` cannot be paired with folded coordinates, and the refusal is the
  // host's own error projection.
  let refused = parse(
    &store_page(
      handle,
      None,
      &id,
      vec!["folded:1-1".to_string(), "raw".to_string()],
    )
    .expect_err("refused"),
  );
  assert_eq!(refused["code"], "bad_frame");
  stream_release(stream).expect("release");
}

mod result_conformance;
