/**
 * dsh-grimoire host entry.
 *
 * The host plane owns the hub, the one runtime, storage, and Agent lifetime
 * facts. The grimoire preset's tool/prompt plane is the separate
 * `dsh-grimoire/mode` entry; a standard Agent never loads it.
 */
export { name, inject, Config, apply } from '#dsh-grimoire/host/plugin'
export type { GrimoireHost } from '#dsh-grimoire/contract'
