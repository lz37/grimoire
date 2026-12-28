import { randomUUID } from 'node:crypto'

import { CoreError, resourceAddress, writeResourceDefinition } from 'arcanist'

import { webTarget } from '#dsh-grimoire/web/contract'
import { checkReference } from '#dsh-grimoire/web/tree'

import type { ResourceSelection } from 'arcanist'

import type {
  WebDefinition,
  WebDefinitionEntry,
  WebDiscovery,
  WebRequestOf,
} from '#dsh-grimoire/web/contract'
import type { WebSession } from '#dsh-grimoire/web/session'

interface Choice {
  readonly selection: ResourceSelection
  readonly description: string
}

const choices = new WeakMap<object, Map<string, Choice>>()
const PAGE = 50

function remember(session: WebSession, choice: Choice): WebDefinitionEntry {
  const { selection, description } = choice
  const entries = choices.get(session.state) ?? new Map<string, Choice>()
  choices.set(session.state, entries)
  const binding = randomUUID()
  if (entries.size >= 1024) {
    const oldest = entries.keys().next()
    if (!oldest.done) entries.delete(oldest.value)
  }
  entries.set(binding, choice)
  const { kind, name, target, root, path, source } = selection
  return {
    kind,
    name,
    target: webTarget.parse(target),
    ...(root === undefined ? {} : { root }),
    path,
    description,
    binding,
    ...(source.kind === 'directory' ? { canOpenAndUse: true } : {}),
  }
}

export function selected(session: WebSession, binding: string): Choice {
  const choice = choices.get(session.state)?.get(binding)
  if (!choice) throw new CoreError('precondition_failed', 'Expired selection; refresh the menu')
  return choice
}

async function directorySource(
  session: WebSession,
  { from, target }: WebRequestOf<'discover' | 'createDefinition'>,
) {
  if (from === undefined) return {}
  if (!from.target.startsWith('node:') || (target !== undefined && target !== from.target)) {
    throw new CoreError('target_invalid', 'Choose a directory on the selected node')
  }
  await checkReference(session, from)
  return { target: from.target, from: from.path }
}

export async function discover(
  session: WebSession,
  request: WebRequestOf<'discover'>,
): Promise<WebDiscovery> {
  const { target, kind, query, cursor } = request
  const result = await session.catalog.discover({
    target,
    kind,
    ...(await directorySource(session, request)),
    signal: session.signal,
  })
  const incomplete = result.incomplete
  const unavailable = new Set(result.unavailable.map((failure) => webTarget.parse(failure.target)))
  const entries: WebDefinitionEntry[] = []
  const start = Number(cursor ?? 0)
  if (!Number.isSafeInteger(start) || start < 0) throw new CoreError('path_invalid', 'Bad cursor')
  const search = query?.toLowerCase()
  let offset = 0
  for (const { name, selection, target: owner, description } of result.entries) {
    if (selection === undefined) {
      unavailable.add(webTarget.parse(owner))
      continue
    }
    if (search && !name.toLowerCase().includes(search)) continue
    if (offset++ < start) continue
    if (entries.length === PAGE) {
      return { entries, next: String(start + PAGE), incomplete, unavailable: [...unavailable] }
    }
    entries.push(remember(session, { selection, description }))
  }
  return { entries, incomplete, unavailable: [...unavailable] }
}

export async function editDefinition(
  session: WebSession,
  request: WebRequestOf<'readDefinition' | 'writeDefinition' | 'createDefinition'>,
): Promise<WebDefinition> {
  if (request.op === 'readDefinition') {
    const choice = selected(session, request.binding)
    const { body } = await session.catalog.load(choice.selection, session.signal)
    return { entry: remember(session, choice), version: choice.selection.version, text: body }
  }
  let choice: Choice | undefined
  if (request.op === 'writeDefinition') {
    choice = selected(session, request.binding)
    if (choice.selection.version !== request.version) {
      throw new CoreError('precondition_failed', 'Editor version changed; reload before saving')
    }
  }
  const address =
    request.op === 'createDefinition'
      ? resourceAddress(
          await session.catalog.source({
            target: request.target,
            ...(await directorySource(session, request)),
            signal: session.signal,
          }),
          request.kind,
          request.name,
        )
      : selected(session, request.binding).selection
  const { selection, text } = await writeResourceDefinition(
    session,
    address,
    request.text,
    choice?.selection.version ?? null,
    session.signal,
  )
  session.changed()
  const entry = remember(session, { selection, description: choice?.description ?? '' })
  return { entry, version: selection.version, text }
}
