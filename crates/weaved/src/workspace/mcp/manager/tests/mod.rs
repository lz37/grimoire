use serde_json::json;
use sigil_protocol::rpc::workspace::{WorkspaceNameParams, WorkspaceOpenParams};

use super::*;
use crate::workspace::mcp::config::REASON_MCP_ENV_MISSING;
use crate::workspace::mcp::test_server::{
  Fixture, Fixtures, Harness, eventually, project, project_with,
};

mod calls;
mod catalog;
mod close;
mod idle;
mod network;
mod process;
mod registration;
mod reload;
mod status;

fn state(server: &str, status: WorkspaceStatus) -> McpServerState {
  McpServerState {
    server: server.to_string(),
    status,
    error: None,
  }
}

fn arguments(pairs: &[(&str, Value)]) -> Map<String, Value> {
  pairs
    .iter()
    .map(|(key, value)| ((*key).to_string(), value.clone()))
    .collect()
}

/// A tool with a field this crate has never heard of, as a server may publish.
fn tool_with_extras() -> Fixture {
  Fixture {
    tools: vec![json!({
        "name": "echo",
        "description": "echoes its input",
        "inputSchema": {
            "type": "object",
            "properties": { "text": { "type": "string" } },
        },
        "x-native": { "keep": true },
    })],
    ..Fixture::default()
  }
}
