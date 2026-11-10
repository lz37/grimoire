use super::*;

use sigil_protocol::{WorkspaceNameParams, WorkspaceOpenParams};

use crate::workspace::mcp::config::REASON_MCP_ENV_MISSING;

use crate::workspace::mcp::test_server::{
    Fixture, Fixtures, Harness, eventually, project, project_with,
};

use serde_json::json;

mod calls;
mod catalog;
mod idle;
mod process;
mod registration;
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

/// Ask until the answer is the error a caller would get, so a test never
/// depends on the exact moment a notification reaches the handler.
async fn describe_error(
    runtime: &McpRuntime,
    workspace: &McpWorkspace,
    server: &McpServer,
    tool: &str,
) -> ProtocolError {
    for _ in 0..400 {
        match runtime.describe(workspace, server, tool).await {
            Err(error) => return error,
            Ok(_) => tokio::time::sleep(Duration::from_millis(5)).await,
        }
    }
    panic!("describe kept answering after the catalog was invalidated");
}
