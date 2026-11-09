/**
 * The dsh attachment service as the core's image store port.
 *
 * The lookup is deliberately structural: `attachments` is a deployment service,
 * not a package dependency, and a composition without it must reach the core's
 * refusal rather than fail to load.
 */
import type { ImageAttachmentStore } from 'arcanist'

/** Resolve the mounted attachment store, when this deployment has one. */
export function dshImageStore(ctx: unknown): ImageAttachmentStore | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  if (!('get' in ctx)) return undefined
  const { get } = ctx
  if (typeof get !== 'function') return undefined
  const lookup = get as (name: string) => unknown
  return lookup.call(ctx, 'attachments') as ImageAttachmentStore | undefined
}
