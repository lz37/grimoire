/**
 * The global layer resource: `res://global` and its two whitelisted file
 * shapes.
 *
 * `res://global` is the index — what this deployment actually stores — and the
 * files themselves are `res://global/AGENTS.md` and
 * `res://global/skills/<name>/SKILL.md`. Nothing here reads a process file: the
 * bytes come from the `grimoire.files` storage domain through the structural
 * seam in {@link storageGlobalStore}, so a deployment without that domain fails
 * closed instead of answering from the host.
 *
 * The selector is the shared read view's line selector, applied by
 * {@link windowText} exactly as it is for a document or a node description:
 * `:1-300`, `:raw`, and the rest of the grammar work unchanged, and `offset`
 * and `limit` stay the caller's own bounds.
 */
import { fail } from '#src/errors'
import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_PREFIX,
  GLOBAL_ROOT,
  GLOBAL_SKILL_FILE,
  GLOBAL_SKILLS_PREFIX,
  globalFilePath,
  globalStorageUnavailable,
  storageGlobalStore,
  type GlobalEntry,
} from '#src/storage/global'
import type {
  GlobalResourcePlan,
  ReadContext,
  ReadResource,
  ReadTarget,
  TextReadValue,
} from '#src/tools/read/types'
import { narrowText, windowText } from '#src/tools/read/window'

/** How many addresses one index lists before summarizing the rest. */
const INDEX_MAX_ENTRIES = 64

/** First line of the index: what this directory is, in one sentence. */
const INDEX_HEADER = `Global rules and skills, from the ${GLOBAL_FILES_DOMAIN} storage domain.`

/** Second line: how to address one file, since the index lists concrete ones. */
const INDEX_HINT = `Read one by address, e.g. ${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH} or ${GLOBAL_ROOT}/${GLOBAL_SKILLS_PREFIX}<name>/${GLOBAL_SKILL_FILE}.`

/**
 * Render the index: one address per stored file, with its exact byte length.
 *
 * The list is capped because this text enters a model's context; a deployment
 * with thousands of skills still answers in bounded lines and says how many it
 * did not show. Ordering comes from the store, so two reads of an unchanged
 * directory render identically.
 *
 * @param entries - every stored entry, sorted by path.
 * @returns the complete index text, before the caller's window applies.
 */
function renderIndex(entries: readonly GlobalEntry[]): string {
  const shown = entries.slice(0, INDEX_MAX_ENTRIES)
  const lines = [INDEX_HEADER, INDEX_HINT, '']
  if (shown.length === 0) {
    lines.push('(no global rules or skills are stored)')
  } else {
    for (const entry of shown) lines.push(`${GLOBAL_ROOT}/${entry.path}  (${entry.bytes} B)`)
    if (entries.length > shown.length) {
      lines.push(`(${entries.length - shown.length} more not listed; open one by address)`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** `res://global`, the index of the flat directory. */
function indexShape(target: ReadTarget): GlobalResourcePlan | undefined {
  if (target.base !== GLOBAL_ROOT) return undefined
  return {
    kind: 'global-index',
    uri: target.base,
    ...(target.selector === undefined ? {} : { selector: target.selector }),
    offset: target.offset,
    limit: target.limit,
  }
}

/** `res://global/<whitelisted path>`, one stored file. */
function fileShape(target: ReadTarget): GlobalResourcePlan | undefined {
  if (!target.base.startsWith(GLOBAL_PREFIX)) return undefined
  const path = globalFilePath(target.base.slice(GLOBAL_PREFIX.length))
  // A path outside the whitelist is not a different resource; it is an address
  // this root does not define, so the caller reports it as path_invalid.
  if (path === undefined) return undefined
  return {
    kind: 'global-file',
    path,
    uri: target.base,
    ...(target.selector === undefined ? {} : { selector: target.selector }),
    offset: target.offset,
    limit: target.limit,
  }
}

/** Every address shape this root answers. */
const SHAPES: readonly ((target: ReadTarget) => GlobalResourcePlan | undefined)[] = [
  indexShape,
  fileShape,
]

/** The global layer, served from the deployment's storage domain. */
export const globalReadResource: ReadResource<GlobalResourcePlan> = {
  root: GLOBAL_ROOT,
  parse(target: ReadTarget): GlobalResourcePlan | undefined {
    for (const shape of SHAPES) {
      const plan = shape(target)
      if (plan !== undefined) return plan
    }
    return undefined
  },
  async read(plan: GlobalResourcePlan, context: ReadContext): Promise<TextReadValue> {
    const store = storageGlobalStore(context.deps.ctx)
    if (store === undefined) throw globalStorageUnavailable(plan.uri)
    if (plan.kind === 'global-index') {
      return windowText(plan, renderIndex(await store.list('')), 'text/plain')
    }
    const file = await store.read(plan.path)
    if (file === undefined) {
      fail(
        'path_invalid',
        `${JSON.stringify(plan.uri)} is not stored in the global layer; read ${GLOBAL_ROOT} for the addresses that exist`,
      )
    }
    return windowText(plan, file.body, 'text/plain')
  },
  narrow(raw) {
    return narrowText(raw, 'text/plain')
  },
  selected(plan: GlobalResourcePlan): boolean {
    return plan.selector !== undefined
  },
}
