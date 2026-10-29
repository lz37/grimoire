//! The workspace's `.mcp.json`, read for the server names it lists.
//!
//! Both spellings of the file being present is ambiguous rather than a
//! precedence question, so this module refuses the pair instead of picking one.
//! MCP configuration has no per-entry switch: an entry that is present but not
//! started is still worth naming, and `stopped` says so.

use std::path::Path;

use sigil_protocol::{ProtocolError, WorkspaceService, WorkspaceStatus};

use super::{ConfigFile, invalid, servers};
use crate::fs::path::DenyRoots;

/// MCP configuration file names, most specific first.
pub const MCP_CONFIG_FILES: [&str; 2] = [".mcp.json", "mcp.json"];

/// The stopped MCP servers `root` configures, ordered by name.
///
/// No configuration file is an empty list rather than an error; a file that
/// cannot be read, or a second spelling that makes the choice ambiguous, is a
/// report, because an unusable configuration must never look like a workspace
/// with no servers.
pub(super) fn discover(
    root: &Path,
    deny: &DenyRoots,
) -> Result<Vec<WorkspaceService>, ProtocolError> {
    let Some(config) = ConfigFile::find_exclusive(root, &MCP_CONFIG_FILES, deny)? else {
        return Ok(Vec::new());
    };
    let Some(entries) = servers(&config, "mcpServers")? else {
        return Ok(Vec::new());
    };
    let mut services = Vec::with_capacity(entries.len());
    for (server, entry) in entries {
        entry.as_object().ok_or_else(|| {
            invalid(
                &config.path,
                format!("MCP server `{server}` must be an object"),
            )
        })?;
        services.push(WorkspaceService {
            server: server.clone(),
            status: WorkspaceStatus::Stopped,
        });
    }
    services.sort_by(|left, right| left.server.cmp(&right.server));
    Ok(services)
}
