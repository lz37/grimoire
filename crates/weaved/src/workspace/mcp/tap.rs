//! A passive recorder of one MCP connection's JSON-RPC frames.
//!
//! The SDK is the client and stays the protocol's authority: it frames, handshakes,
//! correlates request ids, paginates and cancels. This module never sends, never
//! decides what a message means and never overrides a decision the SDK made. Its
//! only job is to keep the bytes that already crossed the pipe so a caller can be
//! handed the server's own JSON instead of this crate's reconstruction of it.
//!
//! That is what makes `mcp.call` and `mcp.list` native rather than approximately
//! native. The SDK's result types are lossy on purpose — `Tool` has no extension
//! map, so an unknown tool field is dropped, and `CallToolResult`'s deserializer
//! fills a missing `content` with `[]`. The typed value still decides *whether* a
//! result is complete, whether a tool call failed, and which tools exist; the
//! recorded frame decides *what bytes* to answer with.
//!
//! Four rules keep the recording honest:
//!
//! * **Only frames the SDK accepts are recorded.** A line is kept only when the
//!   same `ServerJsonRpcMessage` decode the SDK performs accepts it, so a frame the
//!   SDK rejected can never become an answer.
//! * **A response is matched by the id its request carried.** No content, argument
//!   or ordering heuristic decides which result belongs to which call; a request
//!   and its answer are one record, so identical calls in flight together still
//!   keep their own answers.
//! * **The first accepted answer for an id is the answer**, which is how the SDK's
//!   own correlation behaves; a duplicate cannot replace it.
//! * **Retention is bounded.** Every record is accounted for, evicted oldest-first,
//!   and removed as soon as the SDK-side operation it was kept for is done. A frame
//!   the caller needs that is no longer retained is an explicit error at that
//!   caller, never a silent fall back to a normalized shape.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};

use rmcp::model::{JsonRpcMessage, ServerJsonRpcMessage};
use rmcp::transport::async_rw::DEFAULT_MAX_LINE_LENGTH;
use serde_json::Value;
use tokio::sync::Notify;

/// A frame larger than this is one the SDK's own transport refuses to read, so it
/// can never be an accepted answer and is not worth retaining. Taken from the SDK
/// rather than chosen here: the two limits must move together, or this recorder
/// would drop a frame the client just accepted.
const FRAME_LIMIT: usize = DEFAULT_MAX_LINE_LENGTH;

/// How many bytes of recorded frames one connection retains in total.
///
/// The recorder exists to hand a result back moments after it arrived, so this only
/// has to cover what is in flight: a tool call and a tool-list walk. A payload that
/// does not fit is evicted oldest-first, and the caller that needed it is told so.
const RETAINED: usize = 64 * 1024 * 1024;

/// A recorder's two limits: one frame, and everything it has recorded.
#[derive(Debug, Clone, Copy)]
struct Limits {
    frame: usize,
    retained: usize,
}

const DEFAULT_LIMITS: Limits = Limits {
    frame: FRAME_LIMIT,
    retained: RETAINED,
};

/// One connection's recorded frames and its end of life.
#[derive(Debug)]
pub(crate) struct Tap {
    state: Mutex<TapState>,
    halt: Halt,
}

#[derive(Debug, Default)]
struct LineBuffer {
    bytes: Vec<u8>,
    discarding: bool,
}

#[derive(Debug)]
struct TapState {
    limits: Limits,
    /// Bytes of the inbound line still arriving.
    inbound: LineBuffer,
    /// Bytes of the outbound line still being written.
    outbound: LineBuffer,
    /// Arrival order of accepted answers, so a read can be scoped to what came
    /// after it.
    seq: u64,
    /// Requests and their answers, in the order they were recorded.
    records: VecDeque<Record>,
    /// Bytes those records retain.
    retained: usize,
}

impl Default for TapState {
    fn default() -> Self {
        Self {
            limits: DEFAULT_LIMITS,
            inbound: LineBuffer::default(),
            outbound: LineBuffer::default(),
            seq: 0,
            records: VecDeque::new(),
            retained: 0,
        }
    }
}

/// One exchange: a request this client sent, and — once the server answered — the
/// answer that request's own id identifies.
///
/// The two halves are kept as one record so that claiming an answer also releases
/// what was retained to attribute it.
#[derive(Debug, Clone)]
enum Record {
    /// Sent, not yet answered.
    Request {
        id: Value,
        method: String,
        bytes: usize,
    },
    /// Answered: `method` is the method of the request whose id this answer
    /// carries, or `None` when that request's record was no longer retained.
    Answer {
        id: Value,
        method: Option<String>,
        /// The `result` member, exactly as the server wrote it.
        result: Value,
        seq: u64,
        /// The answer line plus the request line it was paired with.
        bytes: usize,
    },
}

impl Record {
    fn bytes(&self) -> usize {
        match self {
            Record::Request { bytes, .. } | Record::Answer { bytes, .. } => *bytes,
        }
    }

    fn is_answer_for(&self, id: &Value) -> bool {
        matches!(self, Record::Answer { id: answer, .. } if answer == id)
    }
}

impl Default for Tap {
    fn default() -> Self {
        Self::new()
    }
}

impl Tap {
    pub(crate) fn new() -> Self {
        Self::with_limits(DEFAULT_LIMITS)
    }

    fn with_limits(limits: Limits) -> Self {
        Self {
            state: Mutex::new(TapState {
                limits,
                ..TapState::default()
            }),
            halt: Halt::default(),
        }
    }

    /// Shrink this recorder's retained-frame budget, applying it immediately.
    ///
    /// Production never calls this; a behaviour test does, so that exceeding the
    /// budget is a short frame rather than a 64 MiB one. The limit is the same one
    /// the recorder always enforces, so the code path under test is the production
    /// one.
    #[cfg(test)]
    pub(crate) fn retain_at_most(&self, bytes: usize) {
        let mut state = self.lock();
        state.limits.retained = bytes;
        trim(&mut state);
    }

    /// Shrink (or widen) this recorder's budgets, applying them immediately.
    ///
    /// Production never calls this; a behaviour test does, so that exceeding the
    /// budget is a short frame rather than a 64 MiB one. The limits are the same
    /// ones the recorder always enforces, so the code path under test is the
    /// production one.
    #[cfg(test)]
    pub(crate) fn set_limits(&self, frame: usize, retained: usize) {
        let mut state = self.lock();
        state.limits = Limits { frame, retained };
        trim(&mut state);
    }

    /// Record bytes the server sent, as they are read.
    ///
    /// A line is kept only if the SDK's own decode accepts it as a response, so a
    /// frame the SDK would reject — an unknown shape, a bad envelope — is never
    /// recorded and can never override the answer the SDK did accept.
    pub(crate) fn observe_inbound(&self, bytes: &[u8]) {
        let mut state = self.lock();
        let frame = state.limits.frame;
        for line in split(&mut state.inbound, bytes, frame) {
            if line.len() > frame {
                continue;
            }
            // The SDK's decode is the authority on acceptance.
            let Ok(decoded) = serde_json::from_slice::<ServerJsonRpcMessage>(&line) else {
                continue;
            };
            if !matches!(decoded, JsonRpcMessage::Response(_)) {
                continue;
            }
            let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            let Some(id) = message.get("id").filter(|id| !id.is_null()).cloned() else {
                continue;
            };
            let Some(result) = message.get("result").cloned() else {
                continue;
            };
            // The first accepted answer for an id is the one the SDK correlates.
            if state.records.iter().any(|record| record.is_answer_for(&id)) {
                continue;
            }
            // The request this answers is the only thing that names its method, so
            // it is consumed here and its bytes stay accounted for inside the
            // answer.
            let mut asked = 0;
            let mut method = None;
            if let Some(position) = state.records.iter().position(
                |record| matches!(record, Record::Request { id: request, .. } if *request == id),
            ) && let Some(Record::Request {
                method: name,
                bytes,
                ..
            }) = state.records.remove(position)
            {
                asked = bytes;
                method = Some(name);
            }
            // The request's bytes are now accounted for inside the answer.
            state.retained = state.retained.saturating_sub(asked);
            let bytes = line.len() + asked;
            if bytes > state.limits.retained {
                // This one record would already exceed the whole budget, so there
                // is nothing worth evicting for it.
                continue;
            }
            state.seq += 1;
            let seq = state.seq;
            state.records.push_back(Record::Answer {
                id,
                method,
                result,
                seq,
                bytes,
            });
            state.retained += bytes;
            trim(&mut state);
        }
    }

    /// Record bytes this client sent, as they are written.
    ///
    /// Only a request that carries a method and an id can be answered, so only
    /// those are retained; a notification has no answer to attribute.
    pub(crate) fn observe_outbound(&self, bytes: &[u8]) {
        let mut state = self.lock();
        let frame = state.limits.frame;
        for line in split(&mut state.outbound, bytes, frame) {
            if line.len() > frame {
                continue;
            }
            let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            let Some(method_name) = message.get("method").and_then(Value::as_str) else {
                continue;
            };
            let Some(id) = message.get("id").filter(|id| !id.is_null()).cloned() else {
                continue;
            };
            let bytes = line.len();
            if bytes > state.limits.retained {
                continue;
            }
            // A fast child can answer between the socket write and this recorder's
            // outbound observation. Repair that orphan instead of adding a request
            // that would leave a valid tools/list page unattributed forever.
            if let Some(position) = state.records.iter().position(|record| {
                matches!(record, Record::Answer { id: answer, method: None, .. } if *answer == id)
            }) {
                let paired = state.records[position].bytes() + bytes;
                if paired > state.limits.retained {
                    let orphan = state.records.remove(position);
                    state.retained = state
                        .retained
                        .saturating_sub(orphan.map_or(0, |record| record.bytes()));
                    continue;
                }
                if let Record::Answer {
                    method, bytes: answer, ..
                } = &mut state.records[position]
                {
                    *method = Some(method_name.to_string());
                    *answer = paired;
                }
                state.retained += bytes;
                trim(&mut state);
                continue;
            }
            state.records.push_back(Record::Request {
                id,
                method: method_name.to_string(),
                bytes,
            });
            state.retained += bytes;
            trim(&mut state);
        }
    }

    /// A position in the recorded sequence, so a later read can be scoped to what
    /// arrived after it.
    pub(crate) fn mark(&self) -> u64 {
        self.lock().seq
    }

    /// The recorded result for the request `id`.
    ///
    /// Claiming removes the record: the answered request and its response have done
    /// their job and must not be retained for a later caller.
    pub(crate) fn call_result(&self, id: &Value) -> Option<Value> {
        let mut state = self.lock();
        let position = state
            .records
            .iter()
            .position(|record| record.is_answer_for(id))?;
        let record = state.records.remove(position)?;
        state.retained = state.retained.saturating_sub(record.bytes());
        match record {
            Record::Answer { result, .. } => Some(result),
            Record::Request { .. } => None,
        }
    }

    /// Every `tools/list` page the server answered after `mark`, in arrival order,
    /// as the pages' own `tools` arrays.
    ///
    /// Each page is attributed through the request id it answers, so a page cannot
    /// be credited to the wrong walk by arrival order alone.
    pub(crate) fn tool_pages_since(&self, mark: u64) -> Vec<Value> {
        let state = self.lock();
        let mut pages = Vec::new();
        for record in &state.records {
            let Record::Answer {
                method,
                result,
                seq,
                ..
            } = record
            else {
                continue;
            };
            if *seq <= mark || method.as_deref() != Some("tools/list") {
                continue;
            }
            let Some(Value::Array(tools)) = result.get("tools") else {
                continue;
            };
            pages.push(Value::Array(tools.clone()));
        }
        pages
    }

    /// Release the pages one walk recorded, keeping everything else it passed.
    pub(crate) fn release_pages_since(&self, mark: u64) {
        let mut state = self.lock();
        let mut index = 0;
        while index < state.records.len() {
            let release = matches!(
                &state.records[index],
                Record::Answer { method, seq, .. }
                    if *seq > mark && method.as_deref() == Some("tools/list")
            );
            if !release {
                index += 1;
                continue;
            }
            if let Some(record) = state.records.remove(index) {
                state.retained = state.retained.saturating_sub(record.bytes());
            }
        }
    }

    /// Latch the connection's end, so whatever is supervising it can finish.
    pub(crate) fn halt(&self) {
        self.halt.latch();
    }

    /// Resolve once this connection ended, either because the peer closed it or
    /// because this node ended it.
    pub(crate) async fn ended(&self) {
        self.halt.ended().await;
    }

    fn lock(&self) -> MutexGuard<'_, TapState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// One connection's end of life, as a latch rather than a message.
#[derive(Debug, Default)]
struct Halt {
    latched: AtomicBool,
    notify: Notify,
}

impl Halt {
    fn latch(&self) {
        if !self.latched.swap(true, Ordering::SeqCst) {
            self.notify.notify_waiters();
        }
    }

    async fn ended(&self) {
        if self.latched.load(Ordering::SeqCst) {
            return;
        }
        // Registering before the second check is what makes a latch that lands in
        // between still wake this waiter.
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.latched.load(Ordering::SeqCst) {
            return;
        }
        notified.await;
    }
}

/// Split one read into whole lines, keeping the unterminated remainder.
///
/// Once a remainder outgrows the frame limit, every byte through its terminating
/// newline is discarded. Its suffix is not a new frame, matching the SDK transport.
fn split(buffer: &mut LineBuffer, mut bytes: &[u8], limit: usize) -> Vec<Vec<u8>> {
    let mut lines = Vec::new();
    if buffer.discarding {
        let Some(end) = bytes.iter().position(|byte| *byte == b'\n') else {
            return lines;
        };
        bytes = &bytes[end + 1..];
        buffer.discarding = false;
    }
    buffer.bytes.extend_from_slice(bytes);
    while let Some(end) = buffer.bytes.iter().position(|byte| *byte == b'\n') {
        let line: Vec<u8> = buffer.bytes.drain(..=end).collect();
        if line.len() <= limit {
            lines.push(line);
        }
    }
    if buffer.bytes.len() > limit {
        buffer.bytes.clear();
        buffer.discarding = true;
    }
    lines
}

/// Drop the oldest records until the budget holds.
///
/// Records are appended in the order they were recorded, so the front is the oldest
/// exchange in flight; nothing newer may outlive it.
fn trim(state: &mut TapState) {
    while state.retained > state.limits.retained {
        let Some(record) = state.records.pop_front() else {
            break;
        };
        state.retained = state.retained.saturating_sub(record.bytes());
    }
}

#[cfg(test)]
mod tests {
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
            frame(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
                .as_bytes(),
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
}
