//! Fixture-driven coverage of the M0a wire contract.
//!
//! The same JSON files are meant for the TypeScript side, so every fixture is a
//! complete frame (or the canonical auth payload) rather than an inline literal.

use serde::de::DeserializeOwned;
use serde_json::Value;
use sigil_protocol::{
    AuthSignature, ErrorCode, METHOD_NODE_PING, Nonce, ProtocolError, REASON_METHOD_UNKNOWN,
    Response, SigilToWeaved, WeavedToSigil, auth_payload, decode_lower_hex, encode_lower_hex,
};

const HELLO: &str = include_str!("../fixtures/valid/hello.json");
const CHALLENGE: &str = include_str!("../fixtures/valid/challenge.json");
const AUTH: &str = include_str!("../fixtures/valid/auth.json");
const WELCOME: &str = include_str!("../fixtures/valid/welcome.json");
const REQUEST: &str = include_str!("../fixtures/valid/request.json");
const REQUEST_MINIMAL: &str = include_str!("../fixtures/valid/request_minimal.json");
const RESPONSE_OK: &str = include_str!("../fixtures/valid/response_ok.json");
const RESPONSE_ERR: &str = include_str!("../fixtures/valid/response_err.json");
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
    assert_eq!(hello.protocol_version, "0");
    assert_eq!(hello.node_id, "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f");
    assert_eq!(hello.name, "win-box");
    assert_eq!(
        hello.pubkey.to_string(),
        "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
    );
    assert_eq!(hello.os, "windows");
    assert_eq!(hello.arch, "x86_64");
    assert!(hello.capabilities.is_empty());
    assert_eq!(hello.shells.len(), 2);
    assert!(hello.shells["pwsh"].available);
    assert_eq!(
        hello.shells["pwsh"].path.as_deref(),
        Some("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
    );
    assert!(!hello.shells["bash"].available);
    assert_eq!(hello.shells["bash"].path, None);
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
    assert_eq!(welcome.protocol_version, "0");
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
fn auth_payload_fixture_matches_rust_construction() {
    let fixture: Value = serde_json::from_str(AUTH_PAYLOAD).expect("payload fixture parses");
    let nonce = Nonce::parse(fixture["nonce"].as_str().expect("nonce string")).expect("nonce");
    let node_id = fixture["node_id"].as_str().expect("node_id string");
    let version = fixture["protocol_version"]
        .as_str()
        .expect("version string");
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
fn unknown_frame_type_fixture_is_a_later_slice_frame() {
    // `cancel` exists in the long-term design but is not an M0a frame, so it must
    // fail to deserialize rather than be silently ignored.
    let value: Value = serde_json::from_str(UNKNOWN_FRAME_TYPE).expect("valid JSON");
    assert_eq!(value["type"], "cancel");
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
