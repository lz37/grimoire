//! Fixture-driven coverage of the wire contract.
//!
//! The same JSON files are meant for the TypeScript side, so every fixture is a
//! complete frame (or the canonical auth payload) rather than an inline literal.

use serde::de::DeserializeOwned;
use serde_json::Value;
use sigil_protocol::auth::auth_payload;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::{
  NOTIFY_MCP_IDLE_STOPPED, REASON_METHOD_UNKNOWN, Response, ResultRetention, SigilToWeaved,
  WeavedToSigil,
};
use sigil_protocol::keys::{decode_lower_hex, encode_lower_hex};
use sigil_protocol::nonce::{AuthSignature, Nonce};
use sigil_protocol::rpc::methods::{METHOD_NODE_PING, METHOD_SHELL_RUN, METHOD_WORKSPACE_IDENTITY};
use sigil_protocol::rpc::shell::{ShellRunParams, ShellRunResult};
use sigil_protocol::rpc::workspace::{WorkspaceIdentityResult, WorkspaceNameParams};
use sigil_protocol::version::{PROTOCOL_VERSION, is_compatible_version};

const HELLO: &str = include_str!("../fixtures/valid/hello.json");
const CHALLENGE: &str = include_str!("../fixtures/valid/challenge.json");
const AUTH: &str = include_str!("../fixtures/valid/auth.json");
const WELCOME: &str = include_str!("../fixtures/valid/welcome.json");
const REQUEST: &str = include_str!("../fixtures/valid/request.json");
const REQUEST_MINIMAL: &str = include_str!("../fixtures/valid/request_minimal.json");
const REQUEST_SHELL_SESSION: &str = include_str!("../fixtures/valid/request_shell_session.json");
const RESPONSE_SHELL_SESSION: &str = include_str!("../fixtures/valid/response_shell_session.json");
const REQUEST_WORKSPACE_IDENTITY: &str =
  include_str!("../fixtures/valid/request_workspace_identity.json");
const RESPONSE_OK: &str = include_str!("../fixtures/valid/response_ok.json");
const RESPONSE_WORKSPACE_IDENTITY: &str =
  include_str!("../fixtures/valid/response_workspace_identity.json");
const RESPONSE_ERR: &str = include_str!("../fixtures/valid/response_err.json");
const EVENT: &str = include_str!("../fixtures/valid/event.json");
const EVENT_LOST: &str = include_str!("../fixtures/valid/event_lost.json");
const NOTIFY: &str = include_str!("../fixtures/valid/notify.json");
const CANCEL: &str = include_str!("../fixtures/valid/cancel.json");
const AUTH_PAYLOAD: &str = include_str!("../fixtures/valid/auth_payload.json");

const HELLO_BAD_PUBKEY: &str = include_str!("../fixtures/invalid/hello_bad_pubkey.json");
const HELLO_MISSING_NODE_ID: &str = include_str!("../fixtures/invalid/hello_missing_node_id.json");
const CHALLENGE_BAD_NONCE: &str = include_str!("../fixtures/invalid/challenge_bad_nonce.json");
const AUTH_BAD_SIGNATURE: &str = include_str!("../fixtures/invalid/auth_bad_signature.json");
const UNKNOWN_FRAME_TYPE: &str = include_str!("../fixtures/invalid/unknown_frame_type.json");
const REQUEST_MISSING_DEADLINE: &str =
  include_str!("../fixtures/invalid/request_missing_deadline.json");
const RESPONSE_OK_WITH_ERROR: &str =
  include_str!("../fixtures/invalid/response_ok_with_error.json");
const RESPONSE_WITHOUT_PAYLOAD: &str =
  include_str!("../fixtures/invalid/response_without_payload.json");
const WELCOME_MISSING_HEARTBEAT_FIELD: &str =
  include_str!("../fixtures/invalid/welcome_missing_heartbeat_field.json");
const EVENT_MISSING_SEQ: &str = include_str!("../fixtures/invalid/event_missing_seq.json");
const EVENT_NEGATIVE_SEQ: &str = include_str!("../fixtures/invalid/event_negative_seq.json");
const EVENT_BAD_LOST: &str = include_str!("../fixtures/invalid/event_bad_lost.json");
const CANCEL_MISSING_REASON: &str = include_str!("../fixtures/invalid/cancel_missing_reason.json");
const CANCEL_BAD_ID: &str = include_str!("../fixtures/invalid/cancel_bad_id.json");
const NOTIFY_MISSING_KIND: &str = include_str!("../fixtures/invalid/notify_missing_kind.json");
const NOTIFY_MISSING_DATA: &str = include_str!("../fixtures/invalid/notify_missing_data.json");
const BAD_JSON: &str = include_str!("../fixtures/invalid/bad_json.json");
const TRAILING_GARBAGE: &str = include_str!("../fixtures/invalid/trailing_garbage.json");

fn assert_rejected<T: DeserializeOwned + std::fmt::Debug>(name: &str, text: &str) {
  assert!(
    serde_json::from_str::<T>(text).is_err(),
    "fixture {name} must not deserialize"
  );
}

#[test]
fn hello_fixture_matches_the_handshake_contract() {
  let frame: WeavedToSigil = serde_json::from_str(HELLO).expect("hello parses");
  let WeavedToSigil::Hello(hello) = frame else {
    panic!("expected a hello frame");
  };
  assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
  assert_eq!(hello.node_id, "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
  assert_eq!(hello.name, "win-box");
  assert_eq!(
    hello.pubkey.to_string(),
    "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
  );
  assert_eq!(hello.os, "windows");
  assert_eq!(hello.arch, "x86_64");
  // This shared fixture deliberately carries no description: a node that
  // advertises none must still hand shake, with no prose.
  assert_eq!(hello.description, "");
  assert_eq!(hello.machine, "desk-1");
  // The agent state root is absolute and platform-defined, so a consumer can
  // address the node tier without knowing the node's account.
  assert_eq!(hello.agents_root.as_deref(), Some(r"C:\Users\dev\.agents"));
  assert_eq!(
    hello.result_retention,
    Some(ResultRetention {
      store_id: None,
      idle_ttl_ms: 3_600_000,
      max_lifetime_ms: 86_400_000,
    })
  );
  assert!(hello.capabilities.is_empty());
  assert_eq!(hello.shells.len(), 2);
  assert!(hello.shells["pwsh"].available);
  assert_eq!(
    hello.shells["pwsh"].path.as_deref(),
    Some("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
  );
  assert!(!hello.shells["bash"].available);
  assert_eq!(hello.shells["bash"].path, None);

  // `machine` is a report, not a requirement: a node that declares no grouping
  // omits it and still hands shakes, with an empty value.
  let mut value: Value = serde_json::from_str(HELLO).expect("hello json");
  value
    .as_object_mut()
    .expect("hello object")
    .remove("machine");
  let WeavedToSigil::Hello(without) = serde_json::from_value(value).expect("parses") else {
    panic!("expected a hello frame");
  };
  assert_eq!(without.machine, "");
}

#[test]
fn challenge_fixture_carries_32_raw_nonce_bytes() {
  let frame: SigilToWeaved = serde_json::from_str(CHALLENGE).expect("challenge parses");
  let SigilToWeaved::Challenge(challenge) = frame else {
    panic!("expected a challenge frame");
  };
  let expected: Vec<u8> = (0u8..32).collect();
  assert_eq!(challenge.nonce.as_bytes().to_vec(), expected);
  assert_eq!(
    challenge.nonce.to_base64(),
    "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
  );
}

#[test]
fn auth_fixture_carries_64_raw_signature_bytes() {
  let frame: WeavedToSigil = serde_json::from_str(AUTH).expect("auth parses");
  let WeavedToSigil::Auth(auth) = frame else {
    panic!("expected an auth frame");
  };
  let bytes = auth.signature.as_bytes();
  assert_eq!(bytes.len(), 64);
  assert_eq!(bytes[0], 0);
  assert_eq!(bytes[63], 63);
  assert_eq!(
    AuthSignature::parse(&auth.signature.to_base64()).expect("re-encodes"),
    auth.signature
  );
}

#[test]
fn welcome_fixture_advertises_the_heartbeat() {
  let frame: SigilToWeaved = serde_json::from_str(WELCOME).expect("welcome parses");
  let SigilToWeaved::Welcome(welcome) = frame else {
    panic!("expected a welcome frame");
  };
  assert_eq!(welcome.node_id, "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
  assert_eq!(welcome.protocol_version, PROTOCOL_VERSION);
  assert_eq!(welcome.heartbeat.ping_interval_ms, 20_000);
  assert_eq!(welcome.heartbeat.pong_timeout_ms, 45_000);
}

#[test]
fn request_fixtures_cover_optional_audit_labels() {
  let frame: SigilToWeaved = serde_json::from_str(REQUEST).expect("request parses");
  let SigilToWeaved::Request(request) = frame else {
    panic!("expected a request frame");
  };
  assert_eq!(request.id, "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(request.method, METHOD_NODE_PING);
  assert_eq!(request.params, serde_json::json!({}));
  assert_eq!(request.agent.as_deref(), Some("agent-7f3"));
  assert_eq!(request.session.as_deref(), Some("sess-2a1"));
  assert_eq!(request.deadline_ms, 5_000);

  let frame: SigilToWeaved = serde_json::from_str(REQUEST_MINIMAL).expect("request parses");
  let SigilToWeaved::Request(request) = frame else {
    panic!("expected a request frame");
  };
  assert_eq!(request.agent, None);
  assert_eq!(request.session, None);
  assert_eq!(request.deadline_ms, 5_000);
}

#[test]
fn shell_session_fixtures_name_a_bound_agent_and_report_reset_state() {
  let frame: SigilToWeaved = serde_json::from_str(REQUEST_SHELL_SESSION).expect("request parses");
  let SigilToWeaved::Request(request) = frame else {
    panic!("expected a request frame");
  };
  assert_eq!(request.method, METHOD_SHELL_RUN);
  assert_eq!(request.agent.as_deref(), Some("agent-7f3"));
  let binding = request.binding.expect("workspace identity is bound");
  assert_eq!(binding.registration.as_deref(), Some("registration-1"));
  let params: ShellRunParams = serde_json::from_value(request.params).expect("shell params parse");
  assert_eq!(params.workdir.as_deref(), Some("src"));
  assert_eq!(params.session.as_deref(), Some("incarnation-1"));
  assert!(!params.fresh);

  let frame: WeavedToSigil = serde_json::from_str(RESPONSE_SHELL_SESSION).expect("response parses");
  let WeavedToSigil::Response(Response::Ok { result, .. }) = frame else {
    panic!("expected a success response");
  };
  let result: ShellRunResult = serde_json::from_value(result).expect("shell result parses");
  assert_eq!(result.tail.stdout, "/work/proj/src\n");
  let session = result.session.expect("shell retained state");
  assert_eq!(session.workdir, "/work/proj/src");
  assert_eq!(
    session.reset.as_deref(),
    Some("workspace environment changed")
  );
}

#[test]
fn workspace_identity_fixtures_match_the_typed_payloads() {
  let frame: SigilToWeaved =
    serde_json::from_str(REQUEST_WORKSPACE_IDENTITY).expect("request parses");
  let SigilToWeaved::Request(request) = frame else {
    panic!("expected a request frame");
  };
  assert_eq!(request.method, METHOD_WORKSPACE_IDENTITY);
  let params: WorkspaceNameParams =
    serde_json::from_value(request.params).expect("identity params parse");
  assert_eq!(params.name, "proj");

  let frame: WeavedToSigil =
    serde_json::from_str(RESPONSE_WORKSPACE_IDENTITY).expect("response parses");
  let WeavedToSigil::Response(response) = frame else {
    panic!("expected a response frame");
  };
  let Response::Ok { result, .. } = response else {
    panic!("expected a success response");
  };
  let result: WorkspaceIdentityResult =
    serde_json::from_value(result).expect("identity result parses");
  assert_eq!(result.directory, "v1-2049-42");
  assert_eq!(result.remote.as_deref(), Some("github.com/Acme/Grimoire"));
  assert_eq!(result.ambiguous, None);
}

#[test]
fn success_response_fixture_is_a_node_ping_result() {
  let frame: WeavedToSigil = serde_json::from_str(RESPONSE_OK).expect("response parses");
  let WeavedToSigil::Response(response) = frame else {
    panic!("expected a response frame");
  };
  let Response::Ok { id, result } = response else {
    panic!("expected a success response");
  };
  assert_eq!(id, "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(result, serde_json::json!({}));
}

#[test]
fn failure_response_fixture_uses_upstream_error() {
  let frame: WeavedToSigil = serde_json::from_str(RESPONSE_ERR).expect("response parses");
  let WeavedToSigil::Response(response) = frame else {
    panic!("expected a response frame");
  };
  let Response::Err { id, error } = response else {
    panic!("expected a failure response");
  };
  assert_eq!(id, "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(error.code, ErrorCode::UpstreamError);
  assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
  assert_eq!(
    error.data,
    Some(serde_json::json!({ "reason": REASON_METHOD_UNKNOWN }))
  );
}

#[test]
fn event_fixtures_stream_one_request() {
  let frame: WeavedToSigil = serde_json::from_str(EVENT).expect("event parses");
  let WeavedToSigil::Event(event) = frame else {
    panic!("expected an event frame");
  };
  assert_eq!(event.id, "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(event.stream, "stdout");
  assert_eq!(event.seq, 12);
  assert_eq!(event.data, "pnpm build\n");
  assert_eq!(
    event.lost, None,
    "nothing was dropped, so nothing is claimed"
  );

  let frame: WeavedToSigil = serde_json::from_str(EVENT_LOST).expect("event parses");
  let WeavedToSigil::Event(event) = frame else {
    panic!("expected an event frame");
  };
  assert_eq!(event.id, "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(event.stream, "stderr");
  assert_eq!(event.seq, 13);
  assert_eq!(event.lost, Some(true));
  assert_eq!(event.data, "\u{fffd}");
}

#[test]
fn cancel_fixture_withdraws_a_request() {
  let frame: SigilToWeaved = serde_json::from_str(CANCEL).expect("cancel parses");
  let SigilToWeaved::Cancel(cancel) = frame else {
    panic!("expected a cancel frame");
  };
  assert_eq!(cancel.id, "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(cancel.reason, "cancelled");
}

#[test]
fn notify_fixture_names_the_server_it_reclaimed() {
  let frame: WeavedToSigil = serde_json::from_str(NOTIFY).expect("notify parses");
  let WeavedToSigil::Notify(notify) = frame else {
    panic!("expected a notify frame");
  };
  assert_eq!(notify.kind, NOTIFY_MCP_IDLE_STOPPED);
  assert_eq!(notify.data["workspace"], "proj");
  assert_eq!(notify.data["server"], "docs");
  assert_eq!(notify.data["idle_ms"], 900_000u64);

  // A notice answers no request, so it carries no request id to correlate.
  let value: Value = serde_json::from_str(NOTIFY).expect("valid JSON");
  assert!(value.get("id").is_none());
}

#[test]
fn auth_payload_fixture_matches_rust_construction() {
  let fixture: Value = serde_json::from_str(AUTH_PAYLOAD).expect("payload fixture parses");
  let nonce = Nonce::parse(fixture["nonce"].as_str().expect("nonce string")).expect("nonce");
  let node_id = fixture["node_id"].as_str().expect("node_id string");
  let version = fixture["protocol_version"]
    .as_str()
    .expect("version string");
  assert_eq!(version, PROTOCOL_VERSION);
  let expected_hex = fixture["payload_hex"].as_str().expect("payload_hex string");

  let payload = auth_payload(&nonce, node_id, version);
  assert_eq!(encode_lower_hex(&payload), expected_hex);
  assert_eq!(
    decode_lower_hex(expected_hex).expect("hex decodes"),
    payload
  );
  assert_eq!(payload.len(), 32 + node_id.len() + version.len());
}

#[test]
fn a_version_3_hello_is_refused_and_version_4_is_admitted() {
  let current: WeavedToSigil = serde_json::from_str(HELLO).expect("hello parses");
  let WeavedToSigil::Hello(current) = current else {
    panic!("expected a hello frame");
  };
  assert_eq!(current.protocol_version, "4");
  assert!(is_compatible_version(&current.protocol_version));

  let mut previous: Value = serde_json::from_str(HELLO).expect("hello json");
  previous["protocol_version"] = Value::from("3");
  let WeavedToSigil::Hello(previous) =
    serde_json::from_value(previous).expect("previous hello decodes as a frame")
  else {
    panic!("expected a hello frame");
  };
  assert_eq!(previous.protocol_version, "3");
  assert!(!is_compatible_version(&previous.protocol_version));
}

#[test]
fn invalid_handshake_fixtures_are_rejected() {
  assert_rejected::<WeavedToSigil>("hello_bad_pubkey", HELLO_BAD_PUBKEY);
  assert_rejected::<WeavedToSigil>("hello_missing_node_id", HELLO_MISSING_NODE_ID);
  assert_rejected::<SigilToWeaved>("challenge_bad_nonce", CHALLENGE_BAD_NONCE);
  assert_rejected::<WeavedToSigil>("auth_bad_signature", AUTH_BAD_SIGNATURE);
  assert_rejected::<SigilToWeaved>(
    "welcome_missing_heartbeat_field",
    WELCOME_MISSING_HEARTBEAT_FIELD,
  );
}

#[test]
fn invalid_frame_fixtures_are_rejected() {
  assert_rejected::<SigilToWeaved>("unknown_frame_type", UNKNOWN_FRAME_TYPE);
  assert_rejected::<SigilToWeaved>("request_missing_deadline", REQUEST_MISSING_DEADLINE);
  assert_rejected::<WeavedToSigil>("response_ok_with_error", RESPONSE_OK_WITH_ERROR);
  assert_rejected::<WeavedToSigil>("response_without_payload", RESPONSE_WITHOUT_PAYLOAD);
  assert_rejected::<WeavedToSigil>("bad_json", BAD_JSON);
  assert_rejected::<WeavedToSigil>("trailing_garbage", TRAILING_GARBAGE);
}

#[test]
fn invalid_streaming_fixtures_are_rejected() {
  assert_rejected::<WeavedToSigil>("event_missing_seq", EVENT_MISSING_SEQ);
  assert_rejected::<WeavedToSigil>("event_negative_seq", EVENT_NEGATIVE_SEQ);
  assert_rejected::<WeavedToSigil>("event_bad_lost", EVENT_BAD_LOST);
  assert_rejected::<SigilToWeaved>("cancel_missing_reason", CANCEL_MISSING_REASON);
  assert_rejected::<SigilToWeaved>("cancel_bad_id", CANCEL_BAD_ID);
}

#[test]
fn invalid_notice_fixtures_are_rejected() {
  // A notice names what happened and carries its payload; either half missing
  // is not a notice the sigil could deliver.
  assert_rejected::<WeavedToSigil>("notify_missing_kind", NOTIFY_MISSING_KIND);
  assert_rejected::<WeavedToSigil>("notify_missing_data", NOTIFY_MISSING_DATA);
  // A notice is only legal in the node direction.
  assert!(serde_json::from_str::<SigilToWeaved>(NOTIFY).is_err());
}

#[test]
fn unknown_frame_type_fixture_carries_no_known_tag() {
  // `event` and `cancel` are M1 frames now; the unknown-type case is a tag no
  // side sends, which must fail to deserialize in both directions.
  let value: Value = serde_json::from_str(UNKNOWN_FRAME_TYPE).expect("valid JSON");
  assert_eq!(value["type"], "telemetry");
  assert!(Direction::of_type_tag("telemetry").is_none());
  assert_rejected::<WeavedToSigil>("unknown_frame_type", UNKNOWN_FRAME_TYPE);
  assert_rejected::<SigilToWeaved>("unknown_frame_type", UNKNOWN_FRAME_TYPE);
}

#[test]
fn error_code_registry_covers_the_frozen_table() {
  let frame: WeavedToSigil = serde_json::from_str(RESPONSE_ERR).expect("response parses");
  let WeavedToSigil::Response(Response::Err { error, .. }) = frame else {
    panic!("expected a failure response");
  };
  assert!(ErrorCode::ALL.contains(&error.code));
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(
    ProtocolError::upstream(REASON_METHOD_UNKNOWN, "m").code,
    error.code
  );
}

/// Which direction one shared fixture is decoded in.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Direction {
  /// A frame the node sends, decoded as [`WeavedToSigil`].
  WeavedToSigil,
  /// A frame sigil sends, decoded as [`SigilToWeaved`].
  SigilToWeaved,
}

impl Direction {
  /// The direction a frame tag belongs to; `None` for a type no side sends.
  fn of_type_tag(tag: &str) -> Option<Self> {
    match tag {
      "hello" | "auth" | "response" | "event" | "notify" => Some(Direction::WeavedToSigil),
      "challenge" | "welcome" | "request" | "cancel" => Some(Direction::SigilToWeaved),
      _ => None,
    }
  }
}

/// One shared fixture and what decoding it must do.
struct Fixture {
  /// Path below `fixtures/`.
  path: &'static str,
  /// The direction enum it is decoded as.
  direction: Direction,
  /// Whether it must deserialize; `false` means it must be rejected.
  accepts: bool,
}

/// Every shared fixture with its direction and outcome.
///
/// `packages/sigil/test/sigil/protocol-fixtures.test.ts` keeps the same table
/// for the TypeScript gate, so a fixture added to one side alone fails a test.
const SHARED_FIXTURES: &[Fixture] = &[
  Fixture {
    path: "valid/hello.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/auth.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/response_ok.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/response_err.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/challenge.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "valid/welcome.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "valid/request.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "valid/request_minimal.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "valid/request_shell_session.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "valid/response_shell_session.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/request_workspace_identity.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "valid/response_workspace_identity.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/event.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/event_lost.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/notify.json",
    direction: Direction::WeavedToSigil,
    accepts: true,
  },
  Fixture {
    path: "valid/cancel.json",
    direction: Direction::SigilToWeaved,
    accepts: true,
  },
  Fixture {
    path: "invalid/hello_bad_pubkey.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/hello_missing_node_id.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/challenge_bad_nonce.json",
    direction: Direction::SigilToWeaved,
    accepts: false,
  },
  Fixture {
    path: "invalid/auth_bad_signature.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/unknown_frame_type.json",
    direction: Direction::SigilToWeaved,
    accepts: false,
  },
  Fixture {
    path: "invalid/request_missing_deadline.json",
    direction: Direction::SigilToWeaved,
    accepts: false,
  },
  Fixture {
    path: "invalid/response_ok_with_error.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/response_without_payload.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/welcome_missing_heartbeat_field.json",
    direction: Direction::SigilToWeaved,
    accepts: false,
  },
  Fixture {
    path: "invalid/bad_json.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/trailing_garbage.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/event_missing_seq.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/event_negative_seq.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/event_bad_lost.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/cancel_missing_reason.json",
    direction: Direction::SigilToWeaved,
    accepts: false,
  },
  Fixture {
    path: "invalid/cancel_bad_id.json",
    direction: Direction::SigilToWeaved,
    accepts: false,
  },
  Fixture {
    path: "invalid/notify_missing_kind.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
  Fixture {
    path: "invalid/notify_missing_data.json",
    direction: Direction::WeavedToSigil,
    accepts: false,
  },
];

/// The one `valid/` fixture that is not a frame: the bytes a node signs. It is
/// covered by `auth_payload_fixture_matches_rust_construction`.
const PAYLOAD_FIXTURE: &str = "valid/auth_payload.json";

fn fixture_dir() -> std::path::PathBuf {
  std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

/// Fixture paths below `fixtures/` for one group, sorted.
fn fixture_paths(group: &str) -> Vec<String> {
  let dir = fixture_dir().join(group);
  let mut paths: Vec<String> = std::fs::read_dir(&dir)
    .unwrap_or_else(|error| panic!("cannot list {}: {error}", dir.display()))
    .map(|entry| {
      let name = entry.expect("readable directory entry").file_name();
      format!(
        "{group}/{}",
        name.to_str().expect("fixture names are UTF-8")
      )
    })
    .collect();
  paths.sort_unstable();
  paths
}

#[test]
fn every_shared_fixture_has_a_declared_direction() {
  let mut covered: Vec<String> = SHARED_FIXTURES
    .iter()
    .map(|fixture| fixture.path.to_string())
    .collect();
  covered.push(PAYLOAD_FIXTURE.to_string());
  covered.sort_unstable();

  let mut on_disk = fixture_paths("valid");
  on_disk.extend(fixture_paths("invalid"));
  on_disk.sort_unstable();

  assert_eq!(covered, on_disk, "every fixture needs a declared outcome");
}

#[test]
fn declared_directions_and_outcomes_hold_for_every_fixture() {
  for fixture in SHARED_FIXTURES {
    let path = fixture_dir().join(fixture.path);
    let text = std::fs::read_to_string(&path)
      .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));

    // The frame tag is the protocol's own statement of direction, so it must
    // agree with the table even where the fixture must not deserialize.
    if let Ok(value) = serde_json::from_str::<Value>(&text) {
      let tag = value["type"]
        .as_str()
        .unwrap_or_else(|| panic!("{} carries no frame type", fixture.path));
      match Direction::of_type_tag(tag) {
        Some(direction) => assert_eq!(
          direction, fixture.direction,
          "{} declares the wrong direction",
          fixture.path
        ),
        // A tag no side sends can only be an invalid fixture; its
        // rejection is pinned by the table below.
        None => assert!(
          !fixture.accepts,
          "{} carries an unknown tag but is declared valid",
          fixture.path
        ),
      }
    }

    match (fixture.accepts, fixture.direction) {
      (true, Direction::WeavedToSigil) => {
        serde_json::from_str::<WeavedToSigil>(&text)
          .unwrap_or_else(|error| panic!("{} must parse: {error}", fixture.path));
      }
      (true, Direction::SigilToWeaved) => {
        serde_json::from_str::<SigilToWeaved>(&text)
          .unwrap_or_else(|error| panic!("{} must parse: {error}", fixture.path));
      }
      (false, Direction::WeavedToSigil) => {
        assert_rejected::<WeavedToSigil>(fixture.path, &text);
      }
      (false, Direction::SigilToWeaved) => {
        assert_rejected::<SigilToWeaved>(fixture.path, &text);
      }
    }
  }
}
