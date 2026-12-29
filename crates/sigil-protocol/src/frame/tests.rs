use super::*;
use crate::rpc::methods::METHOD_NODE_PING;
use crate::rpc::workspace::RequestBinding;
use crate::test_fixtures::public_key;
use crate::version::PROTOCOL_VERSION;

fn hello() -> Box<Hello> {
  let mut shells = BTreeMap::new();
  shells.insert(
    "bash".to_string(),
    ShellInfo {
      available: true,
      path: None,
    },
  );
  Box::new(Hello {
    protocol_version: PROTOCOL_VERSION.to_string(),
    node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
    name: "win-box".to_string(),
    description: "Windows build box".to_string(),
    machine: "desk-1".to_string(),
    agents_root: Some("C:\\Users\\dev\\.agents".to_string()),
    result_retention: Some(ResultRetention {
      store_id: None,
      idle_ttl_ms: 3_600_000,
      max_lifetime_ms: 86_400_000,
    }),
    pubkey: public_key(),
    os: "windows".to_string(),
    arch: "x86_64".to_string(),
    shells,
    default_workdir: None,
    shell_limits: None,
    capabilities: Vec::new(),
  })
}

#[test]
fn handshake_frames_carry_their_type_tag() {
  let hello = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
  assert_eq!(hello["type"], FRAME_TYPE_HELLO);
  assert_eq!(hello["protocol_version"], PROTOCOL_VERSION);
  assert_eq!(hello["agents_root"], "C:\\Users\\dev\\.agents");
  assert_eq!(
    hello["result_retention"],
    serde_json::json!({
        "idle_ttl_ms": 3_600_000,
        "max_lifetime_ms": 86_400_000,
    })
  );
  assert_eq!(hello["shells"]["bash"]["available"], true);
  assert!(hello["shells"]["bash"].get("path").is_none());

  let auth = serde_json::to_value(WeavedToSigil::Auth(Auth {
    signature: AuthSignature::from_bytes([7u8; crate::nonce::SIGNATURE_BYTES]),
  }))
  .expect("serialises");
  assert_eq!(auth["type"], FRAME_TYPE_AUTH);
  assert_eq!(
    auth["signature"].as_str().map(str::len),
    Some(88),
    "signature is standard padded base64"
  );

  let welcome = serde_json::to_value(SigilToWeaved::Welcome(Welcome {
    node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
    protocol_version: PROTOCOL_VERSION.to_string(),
    heartbeat: Heartbeat {
      ping_interval_ms: 20_000,
      pong_timeout_ms: 45_000,
    },
  }))
  .expect("serialises");
  assert_eq!(welcome["type"], FRAME_TYPE_WELCOME);
  assert_eq!(welcome["heartbeat"]["ping_interval_ms"], 20_000u64);

  let challenge = serde_json::to_value(SigilToWeaved::Challenge(Challenge {
    nonce: Nonce::from_bytes([1u8; crate::nonce::NONCE_BYTES]),
  }))
  .expect("serialises");
  assert_eq!(challenge["type"], FRAME_TYPE_CHALLENGE);
  assert_eq!(challenge["nonce"].as_str().map(str::len), Some(44));
}

#[test]
fn a_node_without_an_agent_state_root_omits_the_field() {
  let mut sample = hello();
  sample.agents_root = None;
  let frame = serde_json::to_value(WeavedToSigil::Hello(sample.clone())).expect("serialises");
  // Absence is an omission, never `null`: a consumer that sees no field
  // knows the platform has no node tier at all.
  assert!(
    frame.get("agents_root").is_none(),
    "an absent root must not be serialised"
  );
  let parsed: WeavedToSigil =
    serde_json::from_value(frame).expect("a frame without the field parses");
  assert_eq!(parsed, WeavedToSigil::Hello(sample));
}

#[test]
fn requests_omit_absent_audit_labels() {
  let request = Request {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    method: METHOD_NODE_PING.to_string(),
    params: serde_json::json!({}),
    agent: None,
    session: None,
    deadline_ms: 5_000,
    binding: None,
  };
  let value = serde_json::to_value(SigilToWeaved::Request(request.clone())).expect("serialises");
  assert_eq!(value["type"], FRAME_TYPE_REQUEST);
  assert_eq!(value["id"], request.id);
  assert_eq!(value["method"], METHOD_NODE_PING);
  assert_eq!(value["deadline_ms"], 5_000u64);
  assert!(value.get("agent").is_none());
  assert!(value.get("session").is_none());
  assert!(value.get("binding").is_none());

  let labelled = Request {
    agent: Some("agent-7f3".to_string()),
    session: Some("sess-2a1".to_string()),
    ..request
  };
  let value = serde_json::to_value(SigilToWeaved::Request(labelled)).expect("serialises");
  assert_eq!(value["agent"], "agent-7f3");
  assert_eq!(value["session"], "sess-2a1");
}

#[test]
fn requests_carry_an_optional_binding() {
  let request = Request {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    method: METHOD_NODE_PING.to_string(),
    params: serde_json::json!({}),
    agent: None,
    session: None,
    deadline_ms: 5_000,
    binding: None,
  };

  // A legacy frame written before bindings existed still parses, with no
  // binding attached.
  let legacy = serde_json::json!({
    "type": "request",
    "id": "01JBQ6Z3K8V7Q2N4M5X6P7R8S9",
    "method": METHOD_NODE_PING,
    "params": {},
    "deadline_ms": 5_000,
  });
  let decoded: SigilToWeaved = serde_json::from_value(legacy).expect("legacy request parses");
  assert_eq!(decoded, SigilToWeaved::Request(request.clone()));

  // A node-only binding omits the absent workspace and registration fields.
  let node_bound = Request {
    binding: Some(RequestBinding {
      node_id: "node-1".to_string(),
      workspace: None,
      registration: None,
    }),
    ..request.clone()
  };
  let value = serde_json::to_value(SigilToWeaved::Request(node_bound.clone())).expect("serialises");
  assert_eq!(value["binding"], serde_json::json!({ "node_id": "node-1" }));
  assert!(value["binding"].get("workspace").is_none());
  assert!(value["binding"].get("registration").is_none());
  let decoded: SigilToWeaved = serde_json::from_value(value).expect("parses");
  assert_eq!(decoded, SigilToWeaved::Request(node_bound));

  // A workspace binding carries the alias and the durable registration token.
  let workspace_bound = Request {
    binding: Some(RequestBinding {
      node_id: "node-1".to_string(),
      workspace: Some("proj".to_string()),
      registration: Some("reg-1".to_string()),
    }),
    ..request
  };
  let value =
    serde_json::to_value(SigilToWeaved::Request(workspace_bound.clone())).expect("serialises");
  assert_eq!(
    value["binding"],
    serde_json::json!({
      "node_id": "node-1",
      "workspace": "proj",
      "registration": "reg-1",
    })
  );
  let decoded: SigilToWeaved = serde_json::from_value(value).expect("parses");
  assert_eq!(decoded, SigilToWeaved::Request(workspace_bound));
}

/// Every notice kind is one exact spelling, and no two share it: a consumer
/// ignores a kind it does not know, so a typo would be a silent no-op.
#[test]
fn notice_kinds_are_distinct_and_spelled_as_documented() {
  let kinds = [
    NOTIFY_MCP_IDLE_STOPPED,
    NOTIFY_LSP_EXITED,
    NOTIFY_MCP_CATALOG_CHANGED,
    NOTIFY_JOB_FINISHED,
  ];
  assert_eq!(
    kinds,
    [
      "mcp_idle_stopped",
      "lsp_exited",
      "mcp_catalog_changed",
      "job_finished"
    ]
  );
  let mut sorted = kinds.to_vec();
  sorted.sort_unstable();
  let mut unique = sorted.clone();
  unique.dedup();
  assert_eq!(unique, sorted, "two notice kinds share a spelling");
}

#[test]
fn hello_carries_the_description_verbatim() {
  let mut with_prose = hello();
  with_prose.description = "Line one.\n\nLine three — ünïcode.".to_string();
  let value = serde_json::to_value(WeavedToSigil::Hello(with_prose.clone())).expect("serialises");
  assert_eq!(value["description"], "Line one.\n\nLine three — ünïcode.");

  let text = serde_json::to_string(&WeavedToSigil::Hello(with_prose.clone())).expect("serialises");
  let decoded: WeavedToSigil = serde_json::from_str(&text).expect("parses");
  assert_eq!(decoded, WeavedToSigil::Hello(with_prose));

  let bare = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
  assert_eq!(bare["description"], "Windows build box");
}

#[test]
fn a_hello_without_result_retention_omits_the_field() {
  let mut bare = hello();
  bare.result_retention = None;
  let frame = serde_json::to_value(WeavedToSigil::Hello(bare.clone())).expect("serialises");
  assert!(
    frame.get("result_retention").is_none(),
    "an absent retention policy must not be serialised: {frame}"
  );
  let parsed: WeavedToSigil =
    serde_json::from_value(frame).expect("a frame without the field parses");
  assert_eq!(parsed, WeavedToSigil::Hello(bare));

  let mut malformed = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
  malformed["result_retention"] = serde_json::json!({ "idle_ttl_ms": 1 });
  assert!(
    serde_json::from_value::<WeavedToSigil>(malformed).is_err(),
    "both retention limits are required when the policy is advertised"
  );
  let mut negative = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
  negative["result_retention"]["max_lifetime_ms"] = serde_json::json!(-1);
  assert!(serde_json::from_value::<WeavedToSigil>(negative).is_err());
}

#[test]
fn a_hello_without_a_description_deserialises_with_an_empty_one() {
  // The frame a node built before descriptions existed sends.
  let mut legacy = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
  legacy
    .as_object_mut()
    .expect("object")
    .remove("description");
  let decoded: WeavedToSigil = serde_json::from_value(legacy).expect("parses");
  let WeavedToSigil::Hello(decoded) = decoded else {
    panic!("hello must stay a hello");
  };
  assert_eq!(decoded.description, "");
  assert_eq!(decoded.name, "win-box");
}

#[test]
fn responses_are_discriminated_by_ok() {
  let ok = serde_json::to_value(WeavedToSigil::Response(Response::ok(
    "01JBQ6Z3K8V7Q2N4M5X6P7R8S9",
    serde_json::json!({}),
  )))
  .expect("serialises");
  assert_eq!(ok["type"], FRAME_TYPE_RESPONSE);
  assert_eq!(ok["ok"], true);
  assert_eq!(ok["result"], serde_json::json!({}));
  assert!(ok.get("error").is_none());

  let err = serde_json::to_value(WeavedToSigil::Response(Response::err(
    "01JBQ6Z3K8V7Q2N4M5X6P7R8S9",
    ProtocolError::upstream(REASON_METHOD_UNKNOWN, "unknown method"),
  )))
  .expect("serialises");
  assert_eq!(err["ok"], false);
  assert_eq!(err["error"]["code"], "upstream_error");
  assert_eq!(err["error"]["data"]["reason"], "method_unknown");
  assert!(err.get("result").is_none());
}

#[test]
fn responses_round_trip_through_the_direction_enum() {
  let original = WeavedToSigil::Response(Response::err(
    "01JBQ6Z3K8V7Q2N4M5X6P7R8S9",
    ProtocolError::upstream(REASON_METHOD_UNKNOWN, "unknown method"),
  ));
  let text = serde_json::to_string(&original).expect("serialises");
  assert_eq!(
    text.matches("\"type\"").count(),
    1,
    "the tag is emitted once"
  );
  let decoded: WeavedToSigil = serde_json::from_str(&text).expect("parses");
  assert_eq!(decoded, original);
}

#[test]
fn streaming_and_cancel_frames_carry_their_type_tag() {
  let event = serde_json::to_value(WeavedToSigil::Event(Event {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    stream: "stdout".to_string(),
    seq: 12,
    data: "pnpm build\n".to_string(),
    lost: None,
  }))
  .expect("serialises");
  assert_eq!(event["type"], FRAME_TYPE_EVENT);
  assert_eq!(event["id"], "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(event["stream"], "stdout");
  assert_eq!(event["seq"], 12u64);
  assert_eq!(event["data"], "pnpm build\n");
  assert!(
    event.get("lost").is_none(),
    "a fragment nobody dropped must not claim anything was lost"
  );

  let lost = serde_json::to_value(WeavedToSigil::Event(Event {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    stream: "stdout".to_string(),
    seq: 13,
    data: "\u{fffd}".to_string(),
    lost: Some(true),
  }))
  .expect("serialises");
  assert_eq!(lost["lost"], true);

  let cancel = serde_json::to_value(SigilToWeaved::Cancel(Cancel {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    reason: "timeout".to_string(),
  }))
  .expect("serialises");
  assert_eq!(cancel["type"], FRAME_TYPE_CANCEL);
  assert_eq!(cancel["id"], "01JBQ6Z3K8V7Q2N4M5X6P7R8S9");
  assert_eq!(cancel["reason"], "timeout");
}

#[test]
fn event_and_cancel_round_trip_through_the_direction_enum() {
  let original = WeavedToSigil::Event(Event {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    stream: "stderr".to_string(),
    seq: 1,
    data: "warning\n".to_string(),
    lost: Some(false),
  });
  let decoded: WeavedToSigil =
    serde_json::from_str(&serde_json::to_string(&original).expect("serialises")).expect("parses");
  assert_eq!(decoded, original);

  let cancel = SigilToWeaved::Cancel(Cancel {
    id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
    reason: "cancelled".to_string(),
  });
  let decoded: SigilToWeaved =
    serde_json::from_str(&serde_json::to_string(&cancel).expect("serialises")).expect("parses");
  assert_eq!(decoded, cancel);
}

#[test]
fn notices_carry_a_kind_and_a_payload_without_a_request_id() {
  let original = WeavedToSigil::Notify(Notify {
    kind: NOTIFY_MCP_IDLE_STOPPED.to_string(),
    data: serde_json::json!({
        "workspace": "proj",
        "server": "docs",
        "idle_ms": 900_000,
    }),
  });
  let value = serde_json::to_value(&original).expect("serialises");
  assert_eq!(value["type"], FRAME_TYPE_NOTIFY);
  assert_eq!(value["kind"], NOTIFY_MCP_IDLE_STOPPED);
  assert_eq!(value["data"]["server"], "docs");
  assert_eq!(value["data"]["idle_ms"], 900_000);
  assert!(
    value.get("id").is_none(),
    "a notice answers no request, so it must not look like one"
  );

  let decoded: WeavedToSigil =
    serde_json::from_str(&serde_json::to_string(&original).expect("serialises")).expect("parses");
  assert_eq!(decoded, original);
}

#[test]
fn malformed_frames_are_rejected() {
  // Unknown frame type.
  assert!(serde_json::from_str::<SigilToWeaved>(r#"{"type":"telemetry","id":"x"}"#).is_err());
  // A frame is only legal in its own direction.
  assert!(
    serde_json::from_str::<SigilToWeaved>(
      r#"{"type":"event","id":"x","stream":"stdout","seq":1,"data":""}"#
    )
    .is_err()
  );
  assert!(
    serde_json::from_str::<WeavedToSigil>(r#"{"type":"cancel","id":"x","reason":"timeout"}"#)
      .is_err()
  );
  // A notice is a node-direction frame, and both halves are required.
  assert!(
    serde_json::from_str::<SigilToWeaved>(
      r#"{"type":"notify","kind":"mcp_idle_stopped","data":{}}"#
    )
    .is_err()
  );
  assert!(serde_json::from_str::<WeavedToSigil>(r#"{"type":"notify","data":{}}"#).is_err());
  assert!(
    serde_json::from_str::<WeavedToSigil>(r#"{"type":"notify","kind":"mcp_idle_stopped"}"#)
      .is_err()
  );
  // A weaved-direction frame is not a valid sigil-direction frame.
  assert!(
    serde_json::from_str::<SigilToWeaved>(
      &serde_json::to_string(&WeavedToSigil::Hello(hello())).expect("serialises")
    )
    .is_err()
  );
  // Missing required fields.
  assert!(serde_json::from_str::<SigilToWeaved>(r#"{"type":"request","id":"x"}"#).is_err());
  assert!(serde_json::from_str::<SigilToWeaved>(r#"{"type":"cancel","id":"x"}"#).is_err());
  assert!(
    serde_json::from_str::<WeavedToSigil>(r#"{"type":"event","id":"x","stream":"stdout","seq":1}"#)
      .is_err()
  );
  // Invalid key encoding.
  let bad_key = serde_json::to_string(&WeavedToSigil::Hello(hello()))
    .expect("serialises")
    .replace("ed25519:", "ed25519:zz");
  assert!(serde_json::from_str::<WeavedToSigil>(&bad_key).is_err());
  // `seq` is an unsigned integer and `lost` is a boolean.
  assert!(
    serde_json::from_str::<WeavedToSigil>(
      r#"{"type":"event","id":"x","stream":"stdout","seq":-1,"data":""}"#
    )
    .is_err()
  );
  assert!(
    serde_json::from_str::<WeavedToSigil>(
      r#"{"type":"event","id":"x","stream":"stdout","seq":1,"data":"","lost":"yes"}"#
    )
    .is_err()
  );
  // ok/result/error must agree.
  assert!(
        serde_json::from_str::<WeavedToSigil>(
            r#"{"type":"response","id":"x","ok":true,"result":{},"error":{"code":"timeout","message":"m"}}"#
        )
        .is_err()
    );
  assert!(
    serde_json::from_str::<WeavedToSigil>(r#"{"type":"response","id":"x","ok":false}"#).is_err()
  );
  // Trailing garbage.
  assert!(serde_json::from_str::<SigilToWeaved>(r#"{"type":"welcome"} trailing"#).is_err());
}
