/**
 * The host result plane: what the plugin mounts when this deployment keeps its own
 * stored results, and what the adapter asks for a listing, a page or a live stream.
 *
 * Everything below the factory is internal: the core, the filesystem adapter and the
 * shared reading core are one implementation of the port, and a consumer that
 * imported them directly could page a result by hand. The exceptions are the
 * bridge, whose handle and close behaviour is worth its own tests, and the
 * trusted program-output helper the host uses to publish a produced body.
 */
export { createResultFileBridge } from '#dsh-grimoire/result/bridge'
export {
  PROGRAM_INLINE_BYTES,
  createHostResultProvider,
  storeProgramOutput,
} from '#dsh-grimoire/result/provider'

export type { ResultBridgeOptions, ResultFileBridge } from '#dsh-grimoire/result/bridge'
export type {
  ForegroundResult,
  ForegroundResultStream,
  HostResultProvider,
  HostResultProviderOptions,
  StoredProgramOutput,
} from '#dsh-grimoire/result/provider'
