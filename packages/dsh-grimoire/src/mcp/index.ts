/**
 * The host plane's MCP runtime: configured stdio servers and their tools.
 *
 * This entry exports the runtime and the port the core's `global` MCP
 * operations drive. Everything a caller handles is plain data — statuses, tool
 * JSON, call results, coded failures — so the MCP SDK never enters arcanist's
 * port or source shapes.
 */
export {
  createHostMcpRuntime,
  MCP_CLIENT_INFO,
  REASON_MCP_CALL_FAILED,
  REASON_MCP_CLOSE_FAILED,
  REASON_MCP_LIST_FAILED,
  REASON_MCP_START_FAILED,
  REASON_MCP_STOPPED,
} from '#dsh-grimoire/mcp/runtime'

export {
  normalizeMcpConfig,
  REASON_MCP_ENV_MISSING,
  REASON_MCP_INVALID_CONFIG,
} from '#dsh-grimoire/mcp/config'

export { createHostMcpPort } from '#dsh-grimoire/mcp/host'

export type {
  HostMcpOptions,
  HostMcpRuntime,
  McpCallOptions,
  McpFailure,
  McpServerStatus,
  McpTool,
} from '#dsh-grimoire/mcp/runtime'

export type { HostMcpAdapter, HostMcpAdapterOptions } from '#dsh-grimoire/mcp/host'

export type { McpServerConfig, McpServerConfigEntry } from '#dsh-grimoire/mcp/config'
