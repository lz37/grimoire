use super::*;
use crate::rpc::METHOD_NODE_PING;

#[test]
fn frame_discriminants_match_serde_and_their_declarations() {
    let module = protocol_ts();
    let heartbeat = Heartbeat {
        ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
        pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
    };
    let cases: [(&str, Value, &str); 9] = [
        (
            "Hello",
            to_json(WeavedToSigil::Hello(hello())),
            FRAME_TYPE_HELLO,
        ),
        (
            "Challenge",
            to_json(SigilToWeaved::Challenge(Challenge {
                nonce: Nonce::from_bytes([9u8; NONCE_BYTES]),
            })),
            FRAME_TYPE_CHALLENGE,
        ),
        (
            "Auth",
            to_json(WeavedToSigil::Auth(Auth {
                signature: AuthSignature::from_bytes([4u8; SIGNATURE_BYTES]),
            })),
            FRAME_TYPE_AUTH,
        ),
        (
            "Welcome",
            to_json(SigilToWeaved::Welcome(Welcome {
                node_id: NODE_ID.to_string(),
                protocol_version: PROTOCOL_VERSION.to_string(),
                heartbeat,
            })),
            FRAME_TYPE_WELCOME,
        ),
        (
            "Request",
            to_json(SigilToWeaved::Request(Request {
                id: REQUEST_ID.to_string(),
                method: METHOD_NODE_PING.to_string(),
                params: serde_json::json!({}),
                agent: None,
                session: None,
                deadline_ms: 5_000,
            })),
            FRAME_TYPE_REQUEST,
        ),
        (
            "ResponseOk",
            to_json(WeavedToSigil::Response(Response::ok(
                REQUEST_ID,
                serde_json::json!({}),
            ))),
            FRAME_TYPE_RESPONSE,
        ),
        (
            "ResponseErr",
            to_json(WeavedToSigil::Response(Response::err(
                REQUEST_ID,
                ProtocolError::new(ErrorCode::Timeout, "deadline exceeded"),
            ))),
            FRAME_TYPE_RESPONSE,
        ),
        (
            "Event",
            to_json(WeavedToSigil::Event(Event {
                id: REQUEST_ID.to_string(),
                stream: "stdout".to_string(),
                seq: 12,
                data: "pnpm build\n".to_string(),
                lost: None,
            })),
            FRAME_TYPE_EVENT,
        ),
        (
            "Notify",
            to_json(WeavedToSigil::Notify(Notify {
                kind: NOTIFY_MCP_IDLE_STOPPED.to_string(),
                data: serde_json::json!({ "server": "docs" }),
            })),
            FRAME_TYPE_NOTIFY,
        ),
    ];
    for (name, json, frame_type) in cases {
        assert_eq!(
            json.get("type").and_then(Value::as_str),
            Some(frame_type),
            "{name} serialises with the wrong discriminant"
        );
        let decl = declaration(&module, name);
        assert!(
            decl.contains(&format!("\"type\": {}", ts_string_literal(frame_type))),
            "{name} does not declare its `type` discriminant: {decl}"
        );
    }
    assert_eq!(
        to_json(SigilToWeaved::Cancel(Cancel {
            id: REQUEST_ID.to_string(),
            reason: "timeout".to_string(),
        }))["type"],
        Value::String(FRAME_TYPE_CANCEL.to_string())
    );

    let weaved = declaration(&module, "WeavedToSigil");
    for member in ["Hello", "Auth", "Response", "Event", "Notify"] {
        assert!(
            weaved.contains(member),
            "WeavedToSigil does not name {member}: {weaved}"
        );
    }
    let sigil = declaration(&module, "SigilToWeaved");
    for member in ["Challenge", "Welcome", "Request", "Cancel"] {
        assert!(
            sigil.contains(member),
            "SigilToWeaved does not name {member}: {sigil}"
        );
    }
    assert_eq!(
        declaration(&module, "Frame"),
        "type Frame = WeavedToSigil | SigilToWeaved"
    );
    assert_eq!(
        declaration(&module, "Response"),
        "type Response = ResponseOk | ResponseErr"
    );
}

#[test]
fn encoded_values_are_declared_as_strings() {
    let module = protocol_ts();
    for name in ["PublicKey", "PrivateKey", "Nonce", "AuthSignature"] {
        assert_eq!(
            declaration(&module, name),
            format!("type {name} = string"),
            "{name} is a string on the wire"
        );
    }
    assert!(to_json(public_key()).is_string());
    assert!(
        to_json(PrivateKey::from_bytes([1u8; ED25519_KEY_BYTES])).is_string(),
        "a private key serialises as its encoded string"
    );
    assert!(to_json(Nonce::from_bytes([1u8; NONCE_BYTES])).is_string());
    assert!(to_json(AuthSignature::from_bytes([1u8; SIGNATURE_BYTES])).is_string());
    assert!(
        to_json(SigilToWeaved::Challenge(Challenge {
            nonce: Nonce::from_bytes([1u8; NONCE_BYTES]),
        }))
        .get("nonce")
        .is_some_and(Value::is_string)
    );
}
