use sigil_protocol::auth::auth_payload_current;
use sigil_protocol::frame::{
  Cancel, Challenge, Heartbeat, Request, Response, ResultRetention, SigilToWeaved, WeavedToSigil,
  Welcome,
};
use sigil_protocol::nonce::{NONCE_BYTES, Nonce};
use sigil_protocol::rpc::methods::METHOD_NODE_PING;
use sigil_protocol::rpc::workspace::RequestBinding;
use sigil_protocol::version::{
  CLOSE_BAD_FRAME, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS, HEARTBEAT_PONG_TIMEOUT_MS,
  PROTOCOL_VERSION,
};

use super::*;
use crate::identity::{Identity, verify_auth};

const NODE_ID: &str = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";
const REQUEST_ID: &str = "01JBQ6Z3K8V7Q2N4M5X6P7R8S9";

fn retention() -> ResultRetention {
  ResultRetention {
    store_id: None,
    idle_ttl_ms: 3_600_000,
    max_lifetime_ms: 86_400_000,
  }
}

fn new_session() -> Session {
  Session::new(
    Identity::generate().expect("entropy available"),
    NODE_ID.to_string(),
    "win-box".to_string(),
    String::new(),
    String::new(),
    retention(),
    Surface::default(),
  )
}

/// Unwrap the single frame that an action asks us to send.
fn sent(action: Action) -> WeavedToSigil {
  match action {
    Action::Send(frame) => *frame,
    other => panic!("expected a frame to send, got {other:?}"),
  }
}

fn nonce() -> Nonce {
  Nonce::from_bytes([5u8; NONCE_BYTES])
}

fn challenge() -> SigilToWeaved {
  SigilToWeaved::Challenge(Challenge { nonce: nonce() })
}

fn welcome(node_id: &str, version: &str) -> SigilToWeaved {
  SigilToWeaved::Welcome(Welcome {
    node_id: node_id.to_string(),
    protocol_version: version.to_string(),
    heartbeat: Heartbeat {
      ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
      pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
    },
  })
}

fn request(method: &str) -> SigilToWeaved {
  SigilToWeaved::Request(Request {
    id: REQUEST_ID.to_string(),
    method: method.to_string(),
    params: serde_json::json!({}),
    agent: Some("agent-7f3".to_string()),
    session: Some("sess-2a1".to_string()),
    binding: None,
    deadline_ms: 5_000,
  })
}

fn bound_request(node_id: &str) -> SigilToWeaved {
  SigilToWeaved::Request(Request {
    id: REQUEST_ID.to_string(),
    method: METHOD_NODE_PING.to_string(),
    params: serde_json::json!({}),
    agent: Some("agent-7f3".to_string()),
    session: Some("sess-2a1".to_string()),
    binding: Some(RequestBinding {
      node_id: node_id.to_string(),
      workspace: None,
      registration: None,
    }),
    deadline_ms: 5_000,
  })
}

fn cancel() -> SigilToWeaved {
  SigilToWeaved::Cancel(Cancel {
    id: REQUEST_ID.to_string(),
    reason: "timeout".to_string(),
  })
}

fn established() -> Session {
  let mut session = new_session();
  let auth = sent(session.on_frame(challenge()));
  assert!(matches!(auth, WeavedToSigil::Auth(_)));
  assert_eq!(
    session.on_frame(welcome(NODE_ID, PROTOCOL_VERSION)),
    Action::Idle
  );
  assert_eq!(session.phase(), Phase::Ready);
  session
}

#[test]
fn start_emits_the_hello_identity() {
  let session = new_session();
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello must be the first frame");
  };
  assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
  assert_eq!(hello.node_id, NODE_ID);
  assert_eq!(hello.name, "win-box");
  assert_eq!(hello.os, std::env::consts::OS);
  assert_eq!(hello.arch, std::env::consts::ARCH);
  // The root is the platform's answer, not anything the caller passed in:
  // absent on a platform without writable agent state, absolute otherwise.
  assert_eq!(
    hello.agents_root,
    crate::paths::agents_root().map(|root| crate::fs::path::display(&root))
  );
  assert!(
    hello.shells.is_empty(),
    "an empty surface advertises nothing"
  );
  assert!(
    hello.capabilities.is_empty(),
    "node.ping is not a capability"
  );
  assert_eq!(hello.result_retention, Some(retention()));
}

#[test]
fn the_result_retention_reaches_hello() {
  let advertised = ResultRetention {
    store_id: None,
    idle_ttl_ms: 12_345,
    max_lifetime_ms: 67_890,
  };
  let session = Session::new(
    Identity::generate().expect("entropy available"),
    NODE_ID.to_string(),
    "win-box".to_string(),
    String::new(),
    String::new(),
    advertised.clone(),
    Surface::default(),
  );
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello must be the first frame");
  };
  assert_eq!(hello.result_retention, Some(advertised));
  let value = serde_json::to_value(&hello).expect("serialises");
  assert_eq!(
    value["result_retention"],
    serde_json::json!({ "idle_ttl_ms": 12_345, "max_lifetime_ms": 67_890 })
  );
}

#[test]
fn the_surface_is_published_verbatim() {
  let surface = Surface {
    shells: BTreeMap::from([
      (
        "bash".to_string(),
        ShellInfo {
          available: true,
          path: Some("/bin/bash".to_string()),
        },
      ),
      (
        "pwsh".to_string(),
        ShellInfo {
          available: false,
          path: None,
        },
      ),
    ]),
    capabilities: vec!["fs".to_string(), "shell".to_string()],
    ..Surface::default()
  };
  let session = Session::new(
    Identity::generate().expect("entropy available"),
    NODE_ID.to_string(),
    "win-box".to_string(),
    String::new(),
    String::new(),
    retention(),
    surface.clone(),
  );
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello must be the first frame");
  };
  assert_eq!(hello.shells, surface.shells);
  assert_eq!(hello.capabilities, surface.capabilities);
}

#[test]
fn the_configured_machine_reaches_hello() {
  let session = Session::new(
    Identity::generate().expect("entropy available"),
    NODE_ID.to_string(),
    "win-box".to_string(),
    String::new(),
    "desk-1".to_string(),
    retention(),
    Surface::default(),
  );
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello must be the first frame");
  };
  assert_eq!(hello.machine, "desk-1");
  assert_eq!(
    serde_json::to_value(&hello).expect("serialises")["machine"],
    "desk-1"
  );
}

#[test]
fn the_configured_description_reaches_hello() {
  let session = Session::new(
    Identity::generate().expect("entropy available"),
    NODE_ID.to_string(),
    "win-box".to_string(),
    "Line one.\nLine two.".to_string(),
    String::new(),
    retention(),
    Surface::default(),
  );
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello must be the first frame");
  };
  assert_eq!(hello.description, "Line one.\nLine two.");
  assert_eq!(
    serde_json::to_value(&hello).expect("serialises")["description"],
    "Line one.\nLine two."
  );
}

#[test]
fn an_absent_description_serialises_as_an_empty_string() {
  let session = new_session();
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello must be the first frame");
  };
  assert_eq!(hello.description, "");
  assert_eq!(
    serde_json::to_value(&hello).expect("serialises")["description"],
    "",
    "sigil always sees the field, so it never has to infer an absent one"
  );
}

#[test]
fn an_unavailable_shell_serialises_without_a_path() {
  let info = ShellInfo {
    available: false,
    path: None,
  };
  assert_eq!(
    serde_json::to_value(&info).expect("serialises"),
    serde_json::json!({ "available": false })
  );
}

#[test]
fn challenge_produces_a_signature_over_the_contract_payload() {
  let mut session = new_session();
  let WeavedToSigil::Hello(hello) = session.start() else {
    panic!("hello");
  };
  let WeavedToSigil::Auth(auth) = sent(session.on_frame(challenge())) else {
    panic!("auth must answer a challenge");
  };
  verify_auth(&hello.pubkey, &nonce(), NODE_ID, &auth.signature).expect("signature verifies");

  // The signed bytes are exactly nonce || node_id || version.
  let payload_len = NONCE_BYTES + NODE_ID.len() + PROTOCOL_VERSION.len();
  assert_eq!(auth_payload_current(&nonce(), NODE_ID).len(), payload_len);
  assert_eq!(session.phase(), Phase::AwaitWelcome);
}

#[test]
fn welcome_must_match_version_and_node_id() {
  let mut session = new_session();
  let auth = sent(session.on_frame(challenge()));
  assert!(matches!(auth, WeavedToSigil::Auth(_)));
  // The previous version is refused rather than served a frame shape this
  // build no longer honours.
  assert_eq!(
    session.on_frame(welcome(NODE_ID, "3")),
    Action::Close {
      code: CLOSE_VERSION_MISMATCH
    }
  );
  assert_eq!(session.phase(), Phase::AwaitWelcome);
  assert_eq!(
    session.on_frame(welcome(NODE_ID, "4")),
    Action::Close {
      code: CLOSE_VERSION_MISMATCH
    }
  );
  assert_eq!(session.phase(), Phase::AwaitWelcome);

  assert_eq!(
    session.on_frame(welcome(
      "00000000-0000-4000-8000-000000000000",
      PROTOCOL_VERSION
    )),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
  assert_eq!(
    session.on_frame(welcome(NODE_ID, PROTOCOL_VERSION)),
    Action::Idle
  );
}

#[test]
fn the_welcome_budget_replaces_the_protocol_defaults() {
  let mut session = new_session();
  assert_eq!(
    session.heartbeat(),
    Heartbeat {
      ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
      pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
    },
    "the defaults stand in until welcome"
  );

  let auth = sent(session.on_frame(challenge()));
  assert!(matches!(auth, WeavedToSigil::Auth(_)));
  let advertised = SigilToWeaved::Welcome(Welcome {
    node_id: NODE_ID.to_string(),
    protocol_version: PROTOCOL_VERSION.to_string(),
    heartbeat: Heartbeat {
      ping_interval_ms: 5_000,
      pong_timeout_ms: 12_000,
    },
  });
  assert_eq!(session.on_frame(advertised), Action::Idle);
  assert_eq!(
    session.heartbeat(),
    Heartbeat {
      ping_interval_ms: 5_000,
      pong_timeout_ms: 12_000,
    }
  );
}

#[test]
fn a_ready_request_is_handed_to_the_loop_unanswered() {
  let mut session = established();
  let action = session.on_frame(request(METHOD_NODE_PING));
  let Action::Request(request) = action else {
    panic!("a ready request must go to the dispatcher, got {action:?}");
  };
  assert_eq!(request.id, REQUEST_ID);
  assert_eq!(request.method, METHOD_NODE_PING);
  assert_eq!(request.deadline_ms, 5_000);
  assert_eq!(session.phase(), Phase::Ready);
}

#[test]
fn a_ready_cancel_is_handed_to_the_loop_as_often_as_it_arrives() {
  let mut session = established();
  for _ in 0..3 {
    let action = session.on_frame(cancel());
    let Action::Cancel(cancel) = action else {
      panic!("a cancel must reach the dispatcher, got {action:?}");
    };
    assert_eq!(cancel.id, REQUEST_ID);
    assert_eq!(cancel.reason, "timeout");
  }
  assert_eq!(session.phase(), Phase::Ready);
  // The link still serves requests afterwards.
  assert!(matches!(
    session.on_frame(request(METHOD_NODE_PING)),
    Action::Request(_)
  ));
}

#[test]
fn handshake_frames_are_rejected_when_out_of_order() {
  let mut session = new_session();
  assert_eq!(
    session.on_frame(request(METHOD_NODE_PING)),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );

  let mut session = established();
  assert_eq!(
    session.on_frame(challenge()),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
  assert_eq!(
    session.on_frame(welcome(NODE_ID, PROTOCOL_VERSION)),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
}

#[test]
fn malformed_text_closes_with_bad_frame() {
  let mut session = established();
  assert_eq!(
    session.on_text("{"),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
  assert_eq!(
    session.on_text(r#"{"type":"cancel","id":"01JBQ6Z3K8V7Q2N4M5X6P7R8S9"}"#),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
  assert_eq!(
    session.on_text(r#"{"type":"request","id":"x","method":"node.ping","params":{}}"#),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
  // A weaved-direction frame is not something weaved should receive.
  assert_eq!(
    session.on_text(r#"{"type":"auth","signature":"AA=="}"#),
    Action::Close {
      code: CLOSE_BAD_FRAME
    }
  );
}

#[test]
fn text_frames_drive_the_whole_handshake() {
  let mut session = new_session();
  assert!(matches!(session.start(), WeavedToSigil::Hello(_)));

  let challenge = serde_json::to_string(&challenge()).expect("serialises");
  assert!(matches!(session.on_text(&challenge), Action::Send(_)));

  let welcome = serde_json::to_string(&welcome(NODE_ID, PROTOCOL_VERSION)).expect("serialises");
  assert_eq!(session.on_text(&welcome), Action::Idle);

  let request = serde_json::to_string(&request(METHOD_NODE_PING)).expect("serialises");
  let Action::Request(handed) = session.on_text(&request) else {
    panic!("a ready request must reach the dispatcher");
  };
  assert_eq!(handed.id, REQUEST_ID);
}

#[test]
fn a_request_bound_to_another_node_is_rejected_before_dispatch() {
  let mut session = established();
  let action = session.on_frame(bound_request("00000000-0000-0000-0000-000000000000"));
  let Action::Send(frame) = action else {
    panic!("a stale node binding must be answered, not dispatched: {action:?}");
  };
  let WeavedToSigil::Response(Response::Err { id, error }) = *frame else {
    panic!("a rejected request answers with an error response");
  };
  assert_eq!(id, REQUEST_ID);
  assert_eq!(error.code.as_str(), "precondition_failed");
  assert_eq!(error.reason(), Some(crate::exec::REASON_STALE_NODE));
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "stale_node");
  assert!(
    data.get("node_id").is_none(),
    "the refusal never echoes a node identity"
  );
}

#[test]
fn a_request_bound_to_this_node_or_unbound_reaches_the_dispatcher() {
  let mut session = established();
  for frame in [bound_request(NODE_ID), request(METHOD_NODE_PING)] {
    let Action::Request(handed) = session.on_frame(frame) else {
      panic!("a current or unbound request must reach the dispatcher");
    };
    assert_eq!(handed.id, REQUEST_ID);
  }
}
