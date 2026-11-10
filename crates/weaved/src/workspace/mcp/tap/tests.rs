use super::*;

use serde_json::json;

/// One frame, as the transport frames it.
fn frame(message: Value) -> String {
    format!("{message}\n")
}

/// Record one `tools/call` the client sent, and answer with what the server sent.
fn exchange(tap: &Tap, id: i64, padding: usize) {
    tap.observe_outbound(
        frame(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": { "name": "echo", "arguments": { "text": "x".repeat(padding) } },
        }))
        .as_bytes(),
    );
    tap.observe_inbound(
        frame(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "content": [{ "type": "text", "text": "y".repeat(padding) }] },
        }))
        .as_bytes(),
    );
}

fn tap_with_request(id: Value, method: &str, params: Value) -> Tap {
    let tap = Tap::new();
    tap.observe_outbound(
        frame(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).as_bytes(),
    );
    tap
}

#[test]
fn a_result_is_returned_exactly_as_the_server_wrote_it() {
    let tap = tap_with_request(json!(7), "tools/call", json!({ "name": "echo" }));
    tap.observe_inbound(
            br#"{"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"ok"}],"x-native":true}}
"#,
        );
    let result = tap.call_result(&json!(7)).expect("the recorded result");
    assert_eq!(
        result,
        json!({ "content": [{ "type": "text", "text": "ok" }], "x-native": true }),
        "a field this crate has never heard of survives"
    );
}

#[test]
fn a_result_without_content_stays_without_content() {
    let tap = tap_with_request(json!(7), "tools/call", json!({ "name": "echo" }));
    tap.observe_inbound(
        br#"{"jsonrpc":"2.0","id":7,"result":{"structuredContent":{"answer":42}}}
"#,
    );
    let result = tap.call_result(&json!(7)).expect("the recorded result");
    assert_eq!(
        result,
        json!({ "structuredContent": { "answer": 42 } }),
        "an absent content member must not be normalized to []"
    );
}

#[test]
fn identical_concurrent_calls_keep_their_own_answers_in_any_order() {
    let tap = Tap::new();
    for id in [1, 2] {
        tap.observe_outbound(
            frame(json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": "echo", "arguments": { "text": "same" } },
            }))
            .as_bytes(),
        );
    }
    // The answers arrive in the opposite order, and carry nothing that could
    // tell them apart except the id each request was sent with.
    tap.observe_inbound(
        br#"{"jsonrpc":"2.0","id":2,"result":{"from":"second"}}
{"jsonrpc":"2.0","id":1,"result":{"from":"first"}}
"#,
    );

    assert_eq!(
        tap.call_result(&json!(1)),
        Some(json!({ "from": "first" })),
        "identical calls still get their own answer"
    );
    assert_eq!(
        tap.call_result(&json!(2)),
        Some(json!({ "from": "second" }))
    );
    assert_eq!(
        tap.call_result(&json!(2)),
        None,
        "one recorded response answers one call"
    );
}

#[test]
fn a_frame_the_sdk_rejects_is_never_recorded() {
    let tap = tap_with_request(json!(1), "tools/call", json!({ "name": "echo" }));
    // A result object the SDK's server-result decode rejects, and a frame with
    // no jsonrpc envelope at all.
    tap.observe_inbound(b"{\"id\":1,\"result\":42}\n");
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"x\":true}}\n");
    assert_eq!(
        tap.call_result(&json!(1)),
        Some(json!({ "x": true })),
        "the rejected frame must not shadow the answer the SDK accepted"
    );
}

#[test]
fn a_rejected_frame_alone_answers_nothing() {
    let tap = tap_with_request(json!(3), "tools/call", json!({ "name": "echo" }));
    // An error frame is accepted by the SDK but is not a result, so it is not
    // retained as an answer at all.
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"error\":{\"code\":-32603}}\n");
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":3}\n");
    assert_eq!(tap.call_result(&json!(3)), None);
}

#[test]
fn a_duplicate_answer_cannot_replace_the_first() {
    let tap = tap_with_request(json!(4), "tools/call", json!({ "name": "echo" }));
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{\"first\":true}}\n");
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{\"second\":true}}\n");
    assert_eq!(
        tap.call_result(&json!(4)),
        Some(json!({ "first": true })),
        "the answer the SDK correlates is the first accepted one"
    );
}

#[test]
fn a_claimed_exchange_is_not_retained() {
    let tap = tap_with_request(json!(9), "tools/call", json!({ "name": "echo" }));
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":9,\"result\":{}}\n");
    assert!(tap.call_result(&json!(9)).is_some());
    let state = tap.lock();
    assert!(
        state.records.is_empty(),
        "an answered call holds nothing, not even the request it was paired with"
    );
    assert_eq!(state.retained, 0);
}

#[test]
fn pages_are_scoped_to_what_arrived_after_the_mark() {
    let tap = tap_with_request(json!(1), "tools/list", json!({}));
    tap.observe_inbound(
        b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"tools\":[{\"name\":\"before\"}]}}\n",
    );
    let mark = tap.mark();

    tap.observe_outbound(
        b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\",\"params\":{\"cursor\":\"1\"}}\n",
    );
    tap.observe_inbound(
            b"{not json}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"after\",\"x\":1}]}}\n",
        );

    let pages = tap.tool_pages_since(mark);
    assert_eq!(
        pages,
        vec![json!([{ "name": "after", "x": 1 }])],
        "only this walk's page, with its unknown field intact"
    );

    tap.release_pages_since(mark);
    assert!(
        tap.tool_pages_since(mark).is_empty(),
        "a released walk retains no pages"
    );
    assert_eq!(
        tap.tool_pages_since(0),
        vec![json!([{ "name": "before" }])],
        "releasing one walk keeps an earlier walk's pages"
    );
}

#[test]
fn a_page_without_its_request_is_not_attributed() {
    let tap = Tap::new();
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":9,\"result\":{\"tools\":[]}}\n");
    assert!(tap.tool_pages_since(0).is_empty());
}

#[test]
fn a_response_before_its_outbound_record_is_still_a_page() {
    let tap = Tap::new();
    tap.observe_inbound(
        b"{\"jsonrpc\":\"2.0\",\"id\":9,\"result\":{\"tools\":[{\"name\":\"fast\",\"x\":1}]}}\n",
    );
    tap.observe_outbound(
        b"{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"tools/list\",\"params\":{}}\n",
    );
    assert_eq!(
        tap.tool_pages_since(0),
        vec![json!([{ "name": "fast", "x": 1 }])]
    );
}

#[test]
fn a_page_whose_request_was_evicted_is_not_credited_to_any_walk() {
    let tap = Tap::new();
    let list = frame(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
    let call = frame(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "echo", "arguments": { "text": "z".repeat(120) } },
    }));
    let answer = frame(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "result": { "content": [{ "type": "text", "text": "z".repeat(120) }] },
    }));
    // A budget one byte short of the three frames: exactly the oldest record —
    // the pending `tools/list` request — is evicted.
    tap.set_limits(4096, list.len() + call.len() + answer.len() - 1);
    tap.observe_outbound(list.as_bytes());
    tap.observe_outbound(call.as_bytes());
    tap.observe_inbound(answer.as_bytes());
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"tools\":[]}}\n");

    assert!(
        tap.tool_pages_since(0).is_empty(),
        "a page whose request is no longer retained belongs to no walk"
    );
    assert_eq!(
        tap.call_result(&json!(1)),
        Some(json!({ "tools": [] })),
        "the frame itself is still the answer for its id"
    );
}

#[test]
fn frames_arriving_in_pieces_are_still_recorded() {
    let tap = Tap::new();
    tap.observe_outbound(b"{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/call\",");
    tap.observe_outbound(b"\"params\":{\"name\":\"echo\"}}\n");
    tap.observe_inbound(b"{\"jsonrpc\":\"2.0\",\"id\":5,\"res");
    tap.observe_inbound(b"ult\":{\"content\":[]}}\n");
    assert_eq!(tap.call_result(&json!(5)), Some(json!({ "content": [] })));
}

#[test]
fn the_budget_evicts_the_oldest_exchange_first() {
    let tap = Tap::new();
    tap.set_limits(4096, 512);
    for id in 1..=8 {
        exchange(&tap, id, 40);
    }
    let state = tap.lock();
    assert!(
        state.retained <= 512,
        "the recorder never retains more than its budget"
    );
    let kept: Vec<i64> = state
        .records
        .iter()
        .filter_map(|record| match record {
            Record::Answer { id, .. } => id.as_i64(),
            Record::Request { .. } => None,
        })
        .collect();
    drop(state);

    assert!(
        !kept.contains(&1),
        "the oldest exchange is the one that goes first: {kept:?}"
    );
    assert!(
        kept.contains(&8),
        "the newest exchange is the one kept: {kept:?}"
    );
    assert_eq!(tap.call_result(&json!(1)), None);
    assert!(tap.call_result(&json!(8)).is_some());
}

#[test]
fn an_answer_larger_than_the_whole_budget_is_not_retained() {
    let tap = Tap::new();
    tap.set_limits(1 << 20, 256);
    exchange(&tap, 1, 400);
    assert_eq!(
        tap.call_result(&json!(1)),
        None,
        "an answer too large to retain is an explicit miss, not a truncated one"
    );
    assert_eq!(
        tap.lock().retained,
        0,
        "an over-budget answer retains neither itself nor the request it was paired with"
    );
}

#[test]
fn a_frame_larger_than_the_frame_budget_is_not_retained() {
    let tap = Tap::new();
    tap.set_limits(256, 1 << 20);
    tap.observe_outbound(
            b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"echo\"}}\n",
        );
    tap.observe_inbound(
        frame(json!({ "jsonrpc": "2.0", "id": 1, "result": { "text": "x".repeat(400) } }))
            .as_bytes(),
    );
    assert_eq!(
        tap.call_result(&json!(1)),
        None,
        "a frame the transport would not accept is not retained"
    );
    let state = tap.lock();
    assert!(
        state.records.len() == 1,
        "only the request line remains, waiting for an answer that will not come"
    );
}

#[test]
fn an_oversized_frame_suffix_is_not_a_new_response() {
    let tap = tap_with_request(json!(1), "tools/call", json!({ "name": "echo" }));
    tap.set_limits(256, 1 << 20);
    tap.observe_inbound(&vec![b'x'; 300]);
    tap.observe_inbound(
        b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"text\":\"forged suffix\"}}\n",
    );
    assert_eq!(
        tap.call_result(&json!(1)),
        None,
        "the suffix belongs to the oversized frame and is discarded whole"
    );

    tap.observe_inbound(
        b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"text\":\"actual response\"}}\n",
    );
    assert_eq!(
        tap.call_result(&json!(1)),
        Some(json!({ "text": "actual response" })),
        "the first complete valid frame after the newline remains acceptable"
    );
}

#[test]
fn an_accepted_frame_larger_than_four_mib_is_retained() {
    assert_eq!(
        FRAME_LIMIT,
        16 * 1024 * 1024,
        "the recorder's frame budget is the SDK transport's own limit"
    );
    let payload = "x".repeat(5 * 1024 * 1024);
    let tap = Tap::new();
    tap.observe_outbound(
            b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"echo\"}}\n",
        );
    tap.observe_inbound(
        frame(json!({ "jsonrpc": "2.0", "id": 1, "result": { "text": payload } })).as_bytes(),
    );
    let result = tap
        .call_result(&json!(1))
        .expect("the large frame is retained");
    assert_eq!(
        result["text"].as_str().map(str::len),
        Some(payload.len()),
        "the whole frame survived, not a prefix of it"
    );
}

#[tokio::test]
async fn a_latched_connection_end_wakes_a_waiter() {
    use std::sync::Arc;
    use std::time::Duration;

    let tap = Arc::new(Tap::new());
    let waiting = {
        let tap = Arc::clone(&tap);
        tokio::spawn(async move { tap.ended().await })
    };
    tap.halt();
    tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("a halt after the wait began resolves it")
        .expect("the waiter task");

    // A halt before the wait is already visible.
    let latched = Tap::new();
    latched.halt();
    tokio::time::timeout(Duration::from_secs(5), latched.ended())
        .await
        .expect("an already latched end resolves at once");
}
