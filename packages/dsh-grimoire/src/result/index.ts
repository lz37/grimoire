/**
 * The host result plane: what the plugin mounts when this deployment keeps its own
 * stored results, and what the adapter asks for a listing, a page or a live stream.
 *
 * Everything below the factory is internal: the core, the filesystem adapter and the
 * shared reading core are one implementation of the port, and a consumer that
 * imported them directly could page a result by hand. The one exception is the
 * bridge, whose handle and close behaviour is worth its own tests.
 */
export { createResultFileBridge } from '#dsh-grimoire/result/bridge'
export { createHostResultProvider } from '#dsh-grimoire/result/provider'

export type { ResultBridgeOptions, ResultFileBridge } from '#dsh-grimoire/result/bridge'
export type {
  ForegroundResult,
  ForegroundResultStream,
  HostResultProvider,
  HostResultProviderOptions,
} from '#dsh-grimoire/result/provider'
