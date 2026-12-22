/**
 * The host plane's MCP runtime: configured network servers, their tools, resources,
 * descriptions and lifecycle.
 *
 * This entry exports the runtime and the port the core's `global` MCP
 * operations drive. Everything a caller handles is plain data — statuses, tool
 * and resource JSON, page DTOs, call results, coded failures — so the MCP SDK
 * never enters arcanist's port or source shapes.
 */
export {
  createHostMcpRuntime,
  MCP_CLIENT_INFO,
  REASON_MCP_CALL_FAILED,
  REASON_MCP_CLOSE_FAILED,
  REASON_MCP_LIST_FAILED,
  REASON_MCP_RELOAD_IN_PROGRESS,
  REASON_MCP_RESOURCES_FAILED,
  REASON_MCP_RESOURCE_FAILED,
  REASON_MCP_START_FAILED,
  REASON_MCP_STOPPED,
  REASON_MCP_UNKNOWN_TOOL,
  REASON_MCP_UNSUPPORTED,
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
  McpConfigChange,
  McpFailure,
  McpReloadAction,
  McpReloadOptions,
  McpReloadOutcome,
  McpResourceListing,
  McpServerStatus,
  McpTool,
} from '#dsh-grimoire/mcp/runtime'

export type {
  HostMcpAdapter,
  HostMcpAdapterOptions,
  HostMcpReloadOptions,
  HostMcpToolDescription,
  HostMcpToolSchema,
} from '#dsh-grimoire/mcp/host'

export type { McpServerConfig, McpServerConfigEntry } from '#dsh-grimoire/mcp/config'
