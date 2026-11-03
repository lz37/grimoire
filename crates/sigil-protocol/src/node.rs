//! Node identity metadata and the registry name rule.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::frame::ShellInfo;

/// A registry name is an informational handle: `[a-z0-9._-]+`.
pub const NODE_NAME_REGEX: &str = "^[a-z0-9._-]+$";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum NodeNameError {
    #[error("node name must not be empty")]
    Empty,
    #[error("node name {name:?} must match [a-z0-9._-]+")]
    Invalid { name: String },
}

/// Validate a registry name against [`NODE_NAME_REGEX`].
pub fn validate_node_name(name: &str) -> Result<(), NodeNameError> {
    if name.is_empty() {
        return Err(NodeNameError::Empty);
    }
    let valid = name
        .bytes()
        .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'));
    if valid {
        Ok(())
    } else {
        Err(NodeNameError::Invalid {
            name: name.to_string(),
        })
    }
}

/// Connection state of a registered node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NodeStatus {
    Online,
    Offline,
    Degraded,
}

impl NodeStatus {
    /// Every status, in registry order.
    pub const ALL: [NodeStatus; 3] = [
        NodeStatus::Online,
        NodeStatus::Offline,
        NodeStatus::Degraded,
    ];

    /// Wire spelling of this status.
    pub fn as_str(self) -> &'static str {
        match self {
            NodeStatus::Online => "online",
            NodeStatus::Offline => "offline",
            NodeStatus::Degraded => "degraded",
        }
    }
}

/// What the registry retains per node. `last_seen` is an ISO 8601 timestamp
/// produced by sigil.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct NodeMeta {
    pub node_id: String,
    pub name: String,
    pub os: String,
    pub arch: String,
    pub status: NodeStatus,
    pub capabilities: Vec<String>,
    pub shells: BTreeMap<String, ShellInfo>,
    pub last_seen: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_names_pass() {
        for name in ["win-box", "linux_box", "node.1", "a", "0"] {
            assert!(validate_node_name(name).is_ok(), "{name} should be valid");
        }
    }

    #[test]
    fn invalid_names_are_rejected() {
        assert_eq!(validate_node_name(""), Err(NodeNameError::Empty));
        for name in ["Win-Box", "win box", "node/1", "n€de", "name:1"] {
            assert!(
                validate_node_name(name).is_err(),
                "{name} should be rejected"
            );
        }
    }

    #[test]
    fn statuses_match_their_wire_spelling() {
        for status in NodeStatus::ALL {
            let value = serde_json::to_value(status).expect("serialises");
            assert_eq!(value.as_str(), Some(status.as_str()));
        }
    }

    #[test]
    fn node_meta_serialises_the_registry_fields() {
        let meta = NodeMeta {
            node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
            name: "win-box".to_string(),
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            status: NodeStatus::Online,
            capabilities: Vec::new(),
            shells: BTreeMap::new(),
            last_seen: "2026-10-28T09:15:00Z".to_string(),
        };
        let value = serde_json::to_value(&meta).expect("serialises");
        assert_eq!(value["status"], "online");
        assert_eq!(value["last_seen"], "2026-10-28T09:15:00Z");
        assert_eq!(value["shells"], serde_json::json!({}));
    }
}
