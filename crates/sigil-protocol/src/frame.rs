//! Wire frames: handshake, requests, streaming events, cancellation, terminal
//! responses, and unsolicited notices.
//!
//! Every frame is one JSON text message with a `type` discriminator. The
//! direction enums ([`WeavedToSigil`], [`SigilToWeaved`]) carry that discriminator
//! through serde's internal tagging, so a frame type that is unknown, mistyped or
//! invalid for the current phase simply fails to deserialize; the connection then
//! closes with [`crate::CLOSE_BAD_FRAME`].

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::Value;
use ts_rs::{Config, TS};

use crate::error::ProtocolError;
use crate::keys::PublicKey;
use crate::nonce::{AuthSignature, Nonce};

/// `type` value of a hello frame.
pub const FRAME_TYPE_HELLO: &str = "hello";
/// `type` value of a challenge frame.
pub const FRAME_TYPE_CHALLENGE: &str = "challenge";
/// `type` value of an auth frame.
pub const FRAME_TYPE_AUTH: &str = "auth";
/// `type` value of a welcome frame.
pub const FRAME_TYPE_WELCOME: &str = "welcome";
/// `type` value of a request frame.
pub const FRAME_TYPE_REQUEST: &str = "request";
/// `type` value of a response frame.
pub const FRAME_TYPE_RESPONSE: &str = "response";
/// `type` value of an event frame.
pub const FRAME_TYPE_EVENT: &str = "event";
/// `type` value of a cancel frame.
pub const FRAME_TYPE_CANCEL: &str = "cancel";
/// `type` value of an unsolicited notice frame.
pub const FRAME_TYPE_NOTIFY: &str = "notify";

/// `kind` of the notice a node sends when it ended one MCP server that stayed
/// idle past its `[mcp] idle_ms` threshold. `data` carries `workspace`, `server`
/// and `idle_ms`.
pub const NOTIFY_MCP_IDLE_STOPPED: &str = "mcp_idle_stopped";

/// `error.data.reason` returned for an unsupported method.
pub const REASON_METHOD_UNKNOWN: &str = "method_unknown";

/// One shell known to a node. M0a publishes an empty map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellInfo {
    pub available: bool,
    // Omitted, not null, when the node does not know the path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

/// Longest `hello.description` a node may advertise, in bytes. The node's own
/// config refuses a longer one, so no frame can carry a description sigil would
/// have to truncate.
pub const MAX_DESCRIPTION_BYTES: usize = 4096;

/// First frame from weaved: machine identity and its advertised surface.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Hello {
    pub protocol_version: String,
    pub node_id: String,
    pub name: String,
    /// Operator-written prose about this machine. Empty when the config has
    /// none; `default` keeps a node built before the field existed readable.
    #[serde(default)]
    pub description: String,
    /// Absolute path of this platform's agent state root: the directory whose
    /// `AGENTS.md` and `skills/` are the node tier of the instruction plane.
    ///
    /// The platform defines it — `$HOME/.agents` on Unix,
    /// `%USERPROFILE%\.agents` on Windows — and it is always absolute, so a
    /// consumer can address files below it without knowing the node's account.
    /// Absent means the platform has no writable agent state, and then the node
    /// tier does not exist at all rather than being empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agents_root: Option<String>,
    pub pubkey: PublicKey,
    pub os: String,
    pub arch: String,
    pub shells: BTreeMap<String, ShellInfo>,
    pub capabilities: Vec<String>,
}

/// Fresh nonce sigil asks the node to sign.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Challenge {
    pub nonce: Nonce,
}

/// Proof of private-key possession.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Auth {
    pub signature: AuthSignature,
}

/// Heartbeat budget advertised by sigil, in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Heartbeat {
    pub ping_interval_ms: u64,
    pub pong_timeout_ms: u64,
}

/// Acceptance frame; the connection is authenticated afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Welcome {
    pub node_id: String,
    pub protocol_version: String,
    pub heartbeat: Heartbeat,
}

/// A capability that starts a process, separate from path grants.
///
/// A grant that only names roots may read and write files, but starting a shell,
/// a language server, or an MCP server is a different permission: each of those
/// can perform work the path grant does not describe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProcessCapability {
    Shell,
    Lsp,
    Mcp,
}

impl ProcessCapability {
    pub const ALL: [Self; 3] = [Self::Shell, Self::Lsp, Self::Mcp];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shell => "shell",
            Self::Lsp => "lsp",
            Self::Mcp => "mcp",
        }
    }
}

/// One call from sigil. `deadline_ms` is relative to receipt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Request {
    pub id: String,
    pub method: String,
    /// Method parameters; the method's payload type says what they are.
    #[ts(type = "unknown")]
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session: Option<String>,
    /// Grant roots this call is confined to, as the caller declared them. The
    /// node resolves them and refuses a target that lies outside every one. On a
    /// path-bearing method (`fs.*`, `search.*`, `workspace.open`,
    /// `workspace.reload`, `shell.*`, `lsp.diagnostics`) an omitted list is
    /// treated as an empty grant: no path is allowed. Name-addressed methods may
    /// omit it because they carry no path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub grant_roots: Option<Vec<String>>,
    /// Process-start capabilities granted for this call. Omitted means none:
    /// a name-addressed call cannot start a shell, language server, or MCP
    /// server by implication from its path roots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub grant_capabilities: Option<Vec<ProcessCapability>>,
    pub deadline_ms: u64,
}

/// One streaming fragment of the request `id`. `seq` is monotonically
/// increasing within one `(id, stream)` pair; `lost` marks output the node had
/// to drop or could not decode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Event {
    pub id: String,
    pub stream: String,
    pub seq: u64,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub lost: Option<bool>,
}

/// Sigil withdrawing request `id`. A node answers the first cancel for a live
/// request with a terminal `cancelled` response; repeating one is not an error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Cancel {
    pub id: String,
    pub reason: String,
}

/// One unsolicited notice from weaved, about something the node did on its own.
///
/// A notice answers no request and carries no request id, so it can never be
/// mistaken for a `response`: `kind` names the notice and `data` carries its
/// payload, whose shape that kind owns. Notices are best-effort — one emitted
/// while no link exists is not replayed to the next link.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Notify {
    pub kind: String,
    /// The notice's payload; the kind's own contract says what it holds.
    #[ts(type = "unknown")]
    pub data: Value,
}

/// Terminal answer to exactly one request: success carries `result`, failure
/// carries `error`.
///
/// `type` is added by [`WeavedToSigil`], which is the only way a response reaches
/// the wire, so this type serialises the payload alone.
#[derive(Debug, Clone, PartialEq)]
pub enum Response {
    Ok { id: String, result: Value },
    Err { id: String, error: ProtocolError },
}

impl Response {
    pub fn ok(id: impl Into<String>, result: Value) -> Self {
        Response::Ok {
            id: id.into(),
            result,
        }
    }

    pub fn err(id: impl Into<String>, error: ProtocolError) -> Self {
        Response::Err {
            id: id.into(),
            error,
        }
    }

    pub fn id(&self) -> &str {
        match self {
            Response::Ok { id, .. } | Response::Err { id, .. } => id,
        }
    }

    pub fn is_ok(&self) -> bool {
        matches!(self, Response::Ok { .. })
    }
}

/// Successful terminal answer to one request.
#[derive(Serialize, TS)]
#[ts(rename = "ResponseOk")]
pub(crate) struct ResponseOkRef<'a> {
    id: &'a str,
    // Wire form: the literal `true`, not any boolean.
    #[ts(type = "true")]
    ok: bool,
    #[ts(type = "unknown")]
    result: &'a Value,
}

/// Failed terminal answer to one request.
#[derive(Serialize, TS)]
#[ts(rename = "ResponseErr")]
pub(crate) struct ResponseErrRef<'a> {
    id: &'a str,
    // Wire form: the literal `false`, not any boolean.
    #[ts(type = "false")]
    ok: bool,
    error: &'a ProtocolError,
}

/// The response body is hand-written (above), so its TypeScript declaration is
/// hand-written too: the two serialisation shapes this module actually emits.
/// Every field still comes from [`ResponseOkRef`] and [`ResponseErrRef`], so the
/// declaration cannot describe a body the serialiser does not produce.
impl TS for Response {
    type WithoutGenerics = Self;
    type OptionInnerType = Self;

    fn docs() -> Option<String> {
        Some(ts_rs::format_docs(&[
            " Terminal answer to exactly one request: success carries `result`, failure carries \
             `error`.",
        ]))
    }

    fn name(_: &Config) -> String {
        "Response".to_owned()
    }

    fn decl(cfg: &Config) -> String {
        format!("type Response = {};", Self::inline(cfg))
    }

    fn inline(cfg: &Config) -> String {
        format!(
            "{} | {}",
            <ResponseOkRef<'static> as TS>::name(cfg),
            <ResponseErrRef<'static> as TS>::name(cfg)
        )
    }
}

impl Serialize for Response {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Response::Ok { id, result } => ResponseOkRef {
                id,
                ok: true,
                result,
            }
            .serialize(serializer),
            Response::Err { id, error } => ResponseErrRef {
                id,
                ok: false,
                error,
            }
            .serialize(serializer),
        }
    }
}

#[derive(Deserialize)]
struct RawResponse {
    id: String,
    ok: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<ProtocolError>,
    /// Present only when a response is deserialised on its own, outside a
    /// direction enum.
    #[serde(rename = "type", default)]
    frame_type: Option<String>,
}

impl<'de> Deserialize<'de> for Response {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = RawResponse::deserialize(deserializer)?;
        if let Some(frame_type) = raw.frame_type.as_deref()
            && frame_type != FRAME_TYPE_RESPONSE
        {
            return Err(de::Error::custom(format!(
                "expected frame type `{}`, found `{frame_type}`",
                FRAME_TYPE_RESPONSE
            )));
        }
        match (raw.ok, raw.result, raw.error) {
            (true, Some(result), None) => Ok(Response::Ok { id: raw.id, result }),
            (false, None, Some(error)) => Ok(Response::Err { id: raw.id, error }),
            _ => Err(de::Error::custom(
                "response must carry `result` when ok and `error` when not ok",
            )),
        }
    }
}

/// Frames weaved sends to sigil.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WeavedToSigil {
    Hello(Hello),
    Auth(Auth),
    Response(Response),
    Event(Event),
    Notify(Notify),
}

/// Frames sigil sends to weaved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SigilToWeaved {
    Challenge(Challenge),
    Welcome(Welcome),
    Request(Request),
    Cancel(Cancel),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::{METHOD_FS_READ, METHOD_NODE_PING};
    use crate::version::PROTOCOL_VERSION;

    fn public_key() -> PublicKey {
        PublicKey::parse("ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
            .expect("valid key")
    }

    fn hello() -> Hello {
        let mut shells = BTreeMap::new();
        shells.insert(
            "bash".to_string(),
            ShellInfo {
                available: true,
                path: None,
            },
        );
        Hello {
            protocol_version: PROTOCOL_VERSION.to_string(),
            node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
            name: "win-box".to_string(),
            description: "Windows build box".to_string(),
            agents_root: Some("C:\\Users\\dev\\.agents".to_string()),
            pubkey: public_key(),
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            shells,
            capabilities: Vec::new(),
        }
    }

    #[test]
    fn handshake_frames_carry_their_type_tag() {
        let hello = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
        assert_eq!(hello["type"], FRAME_TYPE_HELLO);
        assert_eq!(hello["protocol_version"], PROTOCOL_VERSION);
        assert_eq!(hello["agents_root"], "C:\\Users\\dev\\.agents");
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
            grant_roots: None,
            grant_capabilities: None,
            deadline_ms: 5_000,
        };
        let value =
            serde_json::to_value(SigilToWeaved::Request(request.clone())).expect("serialises");
        assert_eq!(value["type"], FRAME_TYPE_REQUEST);
        assert_eq!(value["id"], request.id);
        assert_eq!(value["method"], METHOD_NODE_PING);
        assert_eq!(value["deadline_ms"], 5_000u64);
        assert!(value.get("agent").is_none());
        assert!(value.get("session").is_none());
        assert!(
            value.get("grant_roots").is_none(),
            "a request without grants must not claim any"
        );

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
    fn requests_carry_grant_roots_when_they_have_them() {
        let request = Request {
            id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
            method: METHOD_FS_READ.to_string(),
            params: serde_json::json!({}),
            agent: Some("agent-7f3".to_string()),
            session: None,
            grant_roots: Some(vec!["/srv/work".to_string(), "/srv/lib".to_string()]),
            grant_capabilities: Some(vec![ProcessCapability::Shell, ProcessCapability::Lsp]),
            deadline_ms: 5_000,
        };
        let value =
            serde_json::to_value(SigilToWeaved::Request(request.clone())).expect("serialises");
        assert_eq!(
            value["grant_roots"],
            serde_json::json!(["/srv/work", "/srv/lib"])
        );
        assert_eq!(
            value["grant_capabilities"],
            serde_json::json!(["shell", "lsp"])
        );
        let decoded: SigilToWeaved = serde_json::from_value(value).expect("grant roots round trip");
        assert_eq!(decoded, SigilToWeaved::Request(request));
    }

    #[test]
    fn hello_carries_the_description_verbatim() {
        let mut with_prose = hello();
        with_prose.description = "Line one.\n\nLine three — ünïcode.".to_string();
        let value =
            serde_json::to_value(WeavedToSigil::Hello(with_prose.clone())).expect("serialises");
        assert_eq!(value["description"], "Line one.\n\nLine three — ünïcode.");

        let text =
            serde_json::to_string(&WeavedToSigil::Hello(with_prose.clone())).expect("serialises");
        let decoded: WeavedToSigil = serde_json::from_str(&text).expect("parses");
        assert_eq!(decoded, WeavedToSigil::Hello(with_prose));

        let bare = serde_json::to_value(WeavedToSigil::Hello(hello())).expect("serialises");
        assert_eq!(bare["description"], "Windows build box");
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
            serde_json::from_str(&serde_json::to_string(&original).expect("serialises"))
                .expect("parses");
        assert_eq!(decoded, original);

        let cancel = SigilToWeaved::Cancel(Cancel {
            id: "01JBQ6Z3K8V7Q2N4M5X6P7R8S9".to_string(),
            reason: "cancelled".to_string(),
        });
        let decoded: SigilToWeaved =
            serde_json::from_str(&serde_json::to_string(&cancel).expect("serialises"))
                .expect("parses");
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
            serde_json::from_str(&serde_json::to_string(&original).expect("serialises"))
                .expect("parses");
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
            serde_json::from_str::<WeavedToSigil>(
                r#"{"type":"cancel","id":"x","reason":"timeout"}"#
            )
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
            serde_json::from_str::<WeavedToSigil>(
                r#"{"type":"event","id":"x","stream":"stdout","seq":1}"#
            )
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
            serde_json::from_str::<WeavedToSigil>(r#"{"type":"response","id":"x","ok":false}"#)
                .is_err()
        );
        // Trailing garbage.
        assert!(serde_json::from_str::<SigilToWeaved>(r#"{"type":"welcome"} trailing"#).is_err());
    }
}
