//! Handshake and frame routing, kept free of I/O so it can be tested without a
//! socket.
//!
//! One `Session` belongs to exactly one link. A reconnect builds a new one and
//! replays nothing, so no request can be answered twice after a dropped socket.
//!
//! Ready-state requests are not answered here: the session hands each one to the
//! connection loop, which runs it on the dispatcher and owns the terminal
//! frame. Cancels are handed over the same way, so "exactly one answer" lives in
//! one place.

use std::collections::BTreeMap;

use sigil_protocol::{
    Auth, CLOSE_BAD_FRAME, CLOSE_VERSION_MISMATCH, Cancel, HEARTBEAT_PING_INTERVAL_MS,
    HEARTBEAT_PONG_TIMEOUT_MS, Heartbeat, Hello, PROTOCOL_VERSION, Request, ShellInfo,
    SigilToWeaved, WeavedToSigil, is_compatible_version,
};

use crate::identity::Identity;

/// What the connection loop should do after feeding one frame in.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// Send this frame as one JSON text message.
    Send(Box<WeavedToSigil>),
    /// Run this request; the dispatcher owns its terminal frame.
    Request(Box<Request>),
    /// Withdraw this request, if it is still live.
    Cancel(Box<Cancel>),
    /// Close the socket with this code and stop.
    Close { code: u16 },
    /// Nothing to send.
    Idle,
}

/// What a node advertises in `hello` beyond its identity: the shells it can run
/// and the RPC methods it answers.
///
/// Both must be truthful: an advertised shell the node cannot start turns every
/// call into a late `upstream_error` instead of the `shell_unavailable` the
/// caller can act on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Surface {
    pub shells: BTreeMap<String, ShellInfo>,
    pub capabilities: Vec<String>,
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
    heartbeat: Heartbeat,
}

impl Session {
    /// `description` is the operator's prose from the config, advertised
    /// verbatim so sigil can answer `node.describe` for this node even while it
    /// is offline.
    ///
    /// `machine` is the operator's grouping, advertised so a listing can group
    /// several nodes of one physical machine. It routes nothing.
    ///
    /// `agents_root` is not an operator choice: it comes from
    /// [`crate::paths::agents_root`], the platform's own answer, and stays absent
    /// on a platform without writable agent state so no consumer invents a node
    /// tier that does not exist.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        identity: Identity,
        node_id: String,
        name: String,
        description: String,
        machine: String,
        surface: Surface,
    ) -> Self {
        let hello = Hello {
            protocol_version: PROTOCOL_VERSION.to_string(),
            node_id,
            name,
            description,
            machine,
            agents_root: crate::paths::agents_root().map(|root| crate::fs::path::display(&root)),
            pubkey: identity.public_key(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            shells: surface.shells,
            capabilities: surface.capabilities,
        };
        Self {
            identity,
            hello,
            phase: Phase::AwaitChallenge,
            // The protocol defaults stand in until `welcome` advertises the
            // budget the sigil actually runs with.
            heartbeat: Heartbeat {
                ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
                pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
            },
        }
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    /// The heartbeat budget the sigil advertised in `welcome`.
    ///
    /// weaved only answers pings (tungstenite does that on its own), so this is
    /// for the log line that tells an operator why a link went quiet.
    pub fn heartbeat(&self) -> Heartbeat {
        self.heartbeat
    }

    /// First frame of a connection: introduce ourselves.
    pub fn start(&self) -> WeavedToSigil {
        WeavedToSigil::Hello(self.hello.clone())
    }

    /// Feed a parsed inbound frame and get the reaction.
    pub fn on_frame(&mut self, frame: SigilToWeaved) -> Action {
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
                self.heartbeat = welcome.heartbeat;
                self.phase = Phase::Ready;
                Action::Idle
            }
            (Phase::Ready, SigilToWeaved::Request(request)) => Action::Request(Box::new(request)),
            // A cancel is legal at any point after `welcome`, and only the first
            // one for a live request answers.
            (Phase::Ready, SigilToWeaved::Cancel(cancel)) => Action::Cancel(Box::new(cancel)),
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
            Ok(frame) => self.on_frame(frame),
            Err(_) => Action::Close {
                code: CLOSE_BAD_FRAME,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use sigil_protocol::{
        CLOSE_BAD_FRAME, CLOSE_VERSION_MISMATCH, Cancel, Challenge, HEARTBEAT_PING_INTERVAL_MS,
        HEARTBEAT_PONG_TIMEOUT_MS, Heartbeat, METHOD_NODE_PING, NONCE_BYTES, Nonce,
        PROTOCOL_VERSION, Request, SigilToWeaved, WeavedToSigil, Welcome, auth_payload_current,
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
            String::new(),
            String::new(),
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
        };
        let session = Session::new(
            Identity::generate().expect("entropy available"),
            NODE_ID.to_string(),
            "win-box".to_string(),
            String::new(),
            String::new(),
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
            session.on_frame(welcome(NODE_ID, "1")),
            Action::Close {
                code: CLOSE_VERSION_MISMATCH
            }
        );
        assert_eq!(session.phase(), Phase::AwaitWelcome);
        assert_eq!(
            session.on_frame(welcome(NODE_ID, "3")),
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

        let welcome =
            serde_json::to_string(&welcome(NODE_ID, PROTOCOL_VERSION)).expect("serialises");
        assert_eq!(session.on_text(&welcome), Action::Idle);

        let request = serde_json::to_string(&request(METHOD_NODE_PING)).expect("serialises");
        let Action::Request(handed) = session.on_text(&request) else {
            panic!("a ready request must reach the dispatcher");
        };
        assert_eq!(handed.id, REQUEST_ID);
    }
}
