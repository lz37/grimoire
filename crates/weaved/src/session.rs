//! Handshake and request/response state machine, kept free of I/O so it can be
//! tested without a socket.

use std::collections::BTreeMap;

use sigil_protocol::{
    Auth, CLOSE_BAD_FRAME, CLOSE_VERSION_MISMATCH, Hello, METHOD_NODE_PING, PROTOCOL_VERSION,
    ProtocolError, REASON_METHOD_UNKNOWN, Request, Response, SigilToWeaved, WeavedToSigil,
    is_compatible_version,
};

use crate::identity::Identity;

/// What the connection loop should do after feeding one frame in.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// Send this frame as one JSON text message.
    Send(Box<WeavedToSigil>),
    /// Close the socket with this code and stop.
    Close { code: u16 },
    /// Nothing to send.
    Idle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    AwaitChallenge,
    AwaitWelcome,
    Ready,
}

pub struct Session {
    identity: Identity,
    hello: Hello,
    phase: Phase,
}

impl Session {
    pub fn new(identity: Identity, node_id: String, name: String) -> Self {
        let hello = Hello {
            protocol_version: PROTOCOL_VERSION.to_string(),
            node_id,
            name,
            pubkey: identity.public_key(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            // M0a publishes no shells or capabilities: `node.ping` is baseline
            // protocol behavior, not a node capability.
            shells: BTreeMap::new(),
            capabilities: Vec::new(),
        };
        Self {
            identity,
            hello,
            phase: Phase::AwaitChallenge,
        }
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    /// First action of a connection: introduce ourselves.
    pub fn start(&self) -> Action {
        Action::Send(Box::new(WeavedToSigil::Hello(self.hello.clone())))
    }

    /// Feed a parsed inbound frame and get the reaction.
    pub fn on_frame(&mut self, frame: &SigilToWeaved) -> Action {
        match (self.phase, frame) {
            (Phase::AwaitChallenge, SigilToWeaved::Challenge(challenge)) => {
                let signature = self
                    .identity
                    .sign_auth(&challenge.nonce, &self.hello.node_id);
                self.phase = Phase::AwaitWelcome;
                Action::Send(Box::new(WeavedToSigil::Auth(Auth { signature })))
            }
            (Phase::AwaitWelcome, SigilToWeaved::Welcome(welcome)) => {
                if !is_compatible_version(&welcome.protocol_version) {
                    return Action::Close {
                        code: CLOSE_VERSION_MISMATCH,
                    };
                }
                if welcome.node_id != self.hello.node_id {
                    return Action::Close {
                        code: CLOSE_BAD_FRAME,
                    };
                }
                self.phase = Phase::Ready;
                Action::Idle
            }
            (Phase::Ready, SigilToWeaved::Request(request)) => {
                Action::Send(Box::new(WeavedToSigil::Response(handle_request(request))))
            }
            // Any other frame, including a handshake frame after `welcome`, is
            // invalid in this phase.
            _ => Action::Close {
                code: CLOSE_BAD_FRAME,
            },
        }
    }

    /// Feed one JSON text message. Malformed JSON is a bad frame, never a retry.
    pub fn on_text(&mut self, text: &str) -> Action {
        match serde_json::from_str::<SigilToWeaved>(text) {
            Ok(frame) => self.on_frame(&frame),
            Err(_) => Action::Close {
                code: CLOSE_BAD_FRAME,
            },
        }
    }
}

/// M0a RPC surface: `node.ping` succeeds with `{}`, everything else is
/// `upstream_error` with `data.reason = "method_unknown"`.
pub fn handle_request(request: &Request) -> Response {
    match request.method.as_str() {
        METHOD_NODE_PING => Response::ok(request.id.clone(), serde_json::json!({})),
        other => Response::err(
            request.id.clone(),
            ProtocolError::upstream(REASON_METHOD_UNKNOWN, format!("unknown method: {other}")),
        ),
    }
}

#[cfg(test)]
mod tests {
    use sigil_protocol::{
        CLOSE_BAD_FRAME, CLOSE_VERSION_MISMATCH, Challenge, HEARTBEAT_PING_INTERVAL_MS,
        HEARTBEAT_PONG_TIMEOUT_MS, Heartbeat, METHOD_NODE_PING, NONCE_BYTES, Nonce,
        PROTOCOL_VERSION, REASON_METHOD_UNKNOWN, Request, Response, SigilToWeaved, WeavedToSigil,
        Welcome, auth_payload_current,
    };

    use super::*;
    use crate::identity::{Identity, verify_auth};

    const NODE_ID: &str = "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f";
    const REQUEST_ID: &str = "01JBQ6Z3K8V7Q2N4M5X6P7R8S9";

    fn new_session() -> Session {
        Session::new(
            Identity::generate().expect("entropy available"),
            NODE_ID.to_string(),
            "win-box".to_string(),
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
            deadline_ms: 5_000,
        })
    }

    fn established() -> Session {
        let mut session = new_session();
        let auth = sent(session.on_frame(&challenge()));
        assert!(matches!(auth, WeavedToSigil::Auth(_)));
        assert_eq!(
            session.on_frame(&welcome(NODE_ID, PROTOCOL_VERSION)),
            Action::Idle
        );
        assert_eq!(session.phase(), Phase::Ready);
        session
    }

    #[test]
    fn start_emits_the_hello_identity() {
        let session = new_session();
        let WeavedToSigil::Hello(hello) = sent(session.start()) else {
            panic!("hello must be the first frame");
        };
        assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
        assert_eq!(hello.node_id, NODE_ID);
        assert_eq!(hello.name, "win-box");
        assert_eq!(hello.os, std::env::consts::OS);
        assert_eq!(hello.arch, std::env::consts::ARCH);
        assert!(hello.shells.is_empty(), "M0a publishes no shells");
        assert!(
            hello.capabilities.is_empty(),
            "node.ping is not a capability"
        );
    }

    #[test]
    fn challenge_produces_a_signature_over_the_contract_payload() {
        let mut session = new_session();
        let WeavedToSigil::Hello(hello) = sent(session.start()) else {
            panic!("hello");
        };
        let WeavedToSigil::Auth(auth) = sent(session.on_frame(&challenge())) else {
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
        let auth = sent(session.on_frame(&challenge()));
        assert!(matches!(auth, WeavedToSigil::Auth(_)));
        assert_eq!(
            session.on_frame(&welcome(NODE_ID, "1")),
            Action::Close {
                code: CLOSE_VERSION_MISMATCH
            }
        );
        assert_eq!(session.phase(), Phase::AwaitWelcome);

        assert_eq!(
            session.on_frame(&welcome(
                "00000000-0000-4000-8000-000000000000",
                PROTOCOL_VERSION
            )),
            Action::Close {
                code: CLOSE_BAD_FRAME
            }
        );
        assert_eq!(
            session.on_frame(&welcome(NODE_ID, PROTOCOL_VERSION)),
            Action::Idle
        );
    }

    #[test]
    fn node_ping_succeeds_with_an_empty_result() {
        let mut session = established();
        let WeavedToSigil::Response(response) = sent(session.on_frame(&request(METHOD_NODE_PING)))
        else {
            panic!("requests must be answered");
        };
        let Response::Ok { id, result } = response else {
            panic!("node.ping must succeed");
        };
        assert_eq!(id, REQUEST_ID);
        assert_eq!(result, serde_json::json!({}));
    }

    #[test]
    fn unknown_methods_return_upstream_error_with_a_reason() {
        let mut session = established();
        let WeavedToSigil::Response(response) = sent(session.on_frame(&request("fs.read"))) else {
            panic!("requests must be answered");
        };
        let Response::Err { id, error } = response else {
            panic!("unknown methods must fail");
        };
        assert_eq!(id, REQUEST_ID);
        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
        assert!(error.message.contains("fs.read"));
        // Still usable: one bad call does not close the connection.
        assert_eq!(session.phase(), Phase::Ready);
    }

    #[test]
    fn handshake_frames_are_rejected_when_out_of_order() {
        let mut session = new_session();
        assert_eq!(
            session.on_frame(&request(METHOD_NODE_PING)),
            Action::Close {
                code: CLOSE_BAD_FRAME
            }
        );

        let mut session = established();
        assert_eq!(
            session.on_frame(&challenge()),
            Action::Close {
                code: CLOSE_BAD_FRAME
            }
        );
        assert_eq!(
            session.on_frame(&welcome(NODE_ID, PROTOCOL_VERSION)),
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
        assert!(matches!(session.start(), Action::Send(_)));

        let challenge = serde_json::to_string(&challenge()).expect("serialises");
        assert!(matches!(session.on_text(&challenge), Action::Send(_)));

        let welcome =
            serde_json::to_string(&welcome(NODE_ID, PROTOCOL_VERSION)).expect("serialises");
        assert_eq!(session.on_text(&welcome), Action::Idle);

        let request = serde_json::to_string(&request(METHOD_NODE_PING)).expect("serialises");
        let WeavedToSigil::Response(Response::Ok { id, result }) = sent(session.on_text(&request))
        else {
            panic!("node.ping must succeed");
        };
        assert_eq!(id, REQUEST_ID);
        assert_eq!(result, serde_json::json!({}));
    }
}
