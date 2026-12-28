use super::*;

#[test]
fn method_names_are_the_frozen_rpc_surface() {
  assert_eq!(METHOD_NODE_PING, "node.ping");
  assert_eq!(METHOD_FS_STAT, "fs.stat");
  assert_eq!(METHOD_FS_READ, "fs.read");
  assert_eq!(METHOD_FS_WRITE, "fs.write");
  assert_eq!(METHOD_FS_EDIT, "fs.edit");
  assert_eq!(METHOD_FS_DELETE, "fs.delete");
  assert_eq!(METHOD_FS_DELETE_GUARDED, "fs.delete_guarded");
  assert_eq!(METHOD_SHELL_RUN, "shell.run");
  assert_eq!(METHOD_SHELL_RELEASE, "shell.release");
  assert_eq!(METHOD_WORKSPACE_OPEN, "workspace.open");
  assert_eq!(METHOD_WORKSPACE_CLOSE, "workspace.close");
  assert_eq!(METHOD_WORKSPACE_RELOAD, "workspace.reload");
  assert_eq!(METHOD_WORKSPACE_STATUS, "workspace.status");
  assert_eq!(METHOD_WORKSPACE_IDENTITY, "workspace.identity");
  assert_eq!(METHOD_WORKSPACE_LIST, "workspace.list");
  assert_eq!(METHOD_SEARCH_GLOB, "search.glob");
  assert_eq!(METHOD_SEARCH_GREP, "search.grep");
  assert_eq!(METHOD_LSP_DIAGNOSTICS, "lsp.diagnostics");
  assert_eq!(METHOD_MCP_START, "mcp.start");
  assert_eq!(METHOD_MCP_STOP, "mcp.stop");
  assert_eq!(METHOD_MCP_RESTART, "mcp.restart");
  assert_eq!(METHOD_MCP_LIST, "mcp.list");
  assert_eq!(METHOD_MCP_DESCRIBE, "mcp.describe");
  assert_eq!(METHOD_MCP_CALL, "mcp.call");
  assert_eq!(MAX_SEARCH_RESULTS, 1_000);
}

#[test]
fn job_result_and_image_methods_and_limits_are_frozen() {
  assert_eq!(METHOD_SHELL_START, "shell.start");
  assert_eq!(METHOD_JOB_LIST, "job.list");
  assert_eq!(METHOD_JOB_GET, "job.get");
  assert_eq!(METHOD_JOB_KILL, "job.kill");
  assert_eq!(METHOD_JOB_WAIT, "job.wait");
  assert_eq!(METHOD_RESULT_READ, "result.read");
  assert_eq!(METHOD_RESULT_LIST, "result.list");
  assert_eq!(METHOD_RESULT_RELEASE, "result.release");
  assert_eq!(METHOD_FS_IMAGE, "fs.image");
  assert_eq!(MAX_RETAINED_JOBS, 64);
  assert_eq!(MAX_IMAGE_BYTES, 8_388_608);
  assert_eq!(IMAGE_CHUNK_BYTES, 262_144);
  assert_eq!(DEFAULT_RESULT_BYTES, 50 * 1024);
}
