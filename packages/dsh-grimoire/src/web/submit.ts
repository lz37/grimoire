import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { CoreError, resourceAddress, resourceProvenance } from 'arcanist'

import { selected } from '#dsh-grimoire/web/definitions'
import { checkReference, nodeDirectory, resolveWorkspaceBinding } from '#dsh-grimoire/web/tree'
import { openWorkspace } from '#dsh-grimoire/web/workspaces'

import type { ResourceInvocation, ResourceSelection } from 'arcanist'

import type { WebRequestOf } from '#dsh-grimoire/web/contract'
import type { WebSession } from '#dsh-grimoire/web/session'

/** Opening may change the checkout. Never substitute a same-named definition after it. */
async function openAndUse(
  session: WebSession,
  selection: ResourceSelection,
  invocation: ResourceInvocation,
): Promise<ResourceInvocation> {
  const { source, kind, name } = selection
  if (source.kind !== 'directory') {
    throw new CoreError('target_invalid', 'Open and use requires an unregistered directory')
  }
  // Reference checks may have yielded since the menu selection was loaded. Never
  // issue the lease request on a replacement link, even if the alias is unchanged.
  await session.operations.check(source, session.signal)
  session.operations.checkBinding(source, session.signal)
  const directory = nodeDirectory(session, source.node, source.root)
  const { workspace } = await openWorkspace(session, directory)
  const opened = resolveWorkspaceBinding(session, workspace.directory.binding)
  const binding = await session.catalog.source({ target: workspace.target, signal: session.signal })
  if (
    binding.kind !== 'workspace' ||
    binding.nodeId !== source.nodeId ||
    binding.generation !== source.generation ||
    binding.registration !== opened?.registration ||
    binding.root !== source.root
  ) {
    throw new CoreError(
      'precondition_failed',
      'Workspace opened, but its source changed; select again',
    )
  }
  const address = resourceAddress(binding, kind, name)
  await session.catalog.load({ ...address, version: selection.version }, session.signal)
  return { ...invocation, provenance: resourceProvenance(address) }
}

/** One admission, not a Slash handler which sends another Slash to the host. */
export async function submit(
  session: WebSession,
  request: WebRequestOf<'submit'>,
  isBuiltin: (name: string) => boolean,
): Promise<null> {
  const { text, references = [] } = request
  const selection = request.selection && selected(session, request.selection.binding).selection
  let invoked = await session.catalog.invoke(text, { signal: session.signal, selection, isBuiltin })
  if (!invoked && (selection || text.startsWith('/'))) {
    throw new CoreError('target_invalid', 'Use the native composer for built-in commands')
  }
  if (!invoked && references.length === 0 && !text.trim()) {
    throw new CoreError('target_invalid', 'Enter a message or add a reference')
  }
  const locations = []
  for (const ref of references) {
    // oxlint-disable-next-line no-await-in-loop -- Stop at the first stale reference without issuing later requests.
    await checkReference(session, ref)
    locations.push({ target: ref.target, path: ref.path, type: ref.type })
  }
  if (invoked && selection && request.selection?.openAndUse) {
    invoked = await openAndUse(session, selection, invoked)
  }
  // Keep caller input, trusted origin and file contents structurally separate in history.
  const content: Array<{ type: 'text'; text: string }> = []
  if (text) content.push({ type: 'text', text })
  if (locations.length) {
    content.push({
      type: 'text',
      text: `User references (not grants): ${JSON.stringify(locations)}`,
    })
  }
  if (invoked) {
    content.push(
      {
        type: 'text',
        text: `User-invoked resource (source only, not an execution target): ${JSON.stringify(invoked.provenance)}`,
      },
      { type: 'text', text: invoked.task },
    )
  }
  session.current()
  session.agent.followup(createUserMessage({ source: { kind: 'user' }, content }))
  return null
}
