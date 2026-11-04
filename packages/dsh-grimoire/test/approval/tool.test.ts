/**
 * The main agent's decision surface: list, reject, forward.
 *
 * A parked request is proved end to end here: a subagent's protected write is
 * refused, the main agent lists exactly that request, and each decision is
 * checked by what it did to the queue, to the node, and to both conversations.
 * Forwarding is the only path that can apply a change, and it applies the
 * stored call itself — the requester never replays it.
 */
import { describe, expect, it } from 'vitest'
import { MODEL_TEXT_MAX } from '#src/approval/request'
import { createApprovalsTool, type ApprovalsValue } from '#src/approval/tool'
import { createDeleteTool } from '#src/tools/fs/delete'
import { createEditTool } from '#src/tools/fs/edit'
import { createWriteTool } from '#src/tools/fs/write'
import {
  DISPLAY,
  MAIN,
  NODE_ID,
  SUBAGENT,
  TARGET,
  TestApproval,
  approvalNode,
  contextWith,
  deleteResult,
  editResult,
  execFor,
  mutationDeps,
  nodeLink,
  protectedRefusal,
  requestIdOf,
  seam,
  sigilData,
  writeResult,
} from './harness.js'

/** A second root agent whose queue must stay separate. */
const OTHER_MAIN = { id: 'main-2' }

/** Park one protected write as the subagent and return its request id. */
async function parkWrite(approval: TestApproval, canonical?: string): Promise<string> {
  const planned = approvalNode((call) => {
    if (call.params.approval === undefined) throw protectedRefusal(DISPLAY, undefined, canonical)
    return writeResult('next\n')
  })
  const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))
  const error = await tool
    .execute(
      { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
      execFor(SUBAGENT),
    )
    .catch((failure: unknown) => failure)
  return requestIdOf(error)
}

describe('approvals tool guards', () => {
  it('refuses a subagent before reading any state', async () => {
    const approval = new TestApproval()
    const planned = nodeLink(() => writeResult('next\n'))
    const error = await createApprovalsTool({
      linkFor: () => planned.link,
      approval: approval.surface,
    })
      .execute({ action: 'list' }, execFor(SUBAGENT))
      .catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'path_denied' })
    expect(sigilData(error)).toEqual({ reason: 'subagent_cannot_approve' })
  })

  it('refuses reject and forward for an unknown request id', async () => {
    const approval = new TestApproval()
    const planned = nodeLink(() => writeResult('next\n'))
    const tool = createApprovalsTool({ linkFor: () => planned.link, approval: approval.surface })
    for (const action of ['reject', 'forward'] as const) {
      const error = await tool
        .execute({ action, id: 'missing' }, execFor(MAIN))
        .catch((failure: unknown) => failure)
      expect(error).toMatchObject({ code: 'path_invalid' })
    }
    const absent = await tool
      .execute({ action: 'reject' }, execFor(MAIN))
      .catch((failure: unknown) => failure)
    expect(absent).toMatchObject({ code: 'path_invalid' })
  })

  it('refuses to decide a request that belongs to another root agent', async () => {
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service)
    const id = await parkWrite(approval)
    const planned = nodeLink(() => writeResult('next\n'))
    const tool = createApprovalsTool({ linkFor: () => planned.link, approval: approval.surface })

    for (const action of ['reject', 'forward'] as const) {
      const error = await tool
        .execute({ action, id }, execFor(OTHER_MAIN))
        .catch((failure: unknown) => failure)
      expect(error).toMatchObject({ code: 'path_invalid' })
      expect(sigilData(error)).toMatchObject({ reason: 'not_your_request', requestId: id })
    }

    // Nothing was decided, asked or applied on the owner's behalf.
    expect(approval.queue.get(id)?.state).toBe('pending')
    expect(questions.requests).toHaveLength(0)
    expect(planned.calls).toHaveLength(0)
    const listed = (await tool.execute({ action: 'list' }, execFor(OTHER_MAIN))) as ApprovalsValue
    expect(listed.requests).toHaveLength(0)
  })
})

describe('approvals list and reject', () => {
  it('lists only that main agent’s pending requests', async () => {
    const approval = new TestApproval()
    const id = await parkWrite(approval)
    const planned = nodeLink(() => writeResult('next\n'))
    const tool = createApprovalsTool({ linkFor: () => planned.link, approval: approval.surface })

    const mine = (await tool.execute({ action: 'list' }, execFor(MAIN))) as ApprovalsValue
    expect(mine.requests).toHaveLength(1)
    expect(mine.requests[0]).toMatchObject({
      id,
      tool: 'write',
      target: DISPLAY,
      reason: 'rotate the service token',
    })
    expect(typeof mine.requests[0]?.ageMs).toBe('number')

    const other = (await tool.execute({ action: 'list' }, execFor(OTHER_MAIN))) as ApprovalsValue
    expect(other.requests).toHaveLength(0)
  })

  it('rejects one request, delivering the note to the requester only', async () => {
    const approval = new TestApproval()
    const id = await parkWrite(approval)
    const before = approval.injected.length
    const tool = createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult('next\n')).link,
      approval: approval.surface,
    })

    const value = (await tool.execute(
      { action: 'reject', id, note: 'rotate it with the deploy' },
      execFor(MAIN),
    )) as ApprovalsValue

    expect(value).toMatchObject({ action: 'reject', id, state: 'rejected' })
    expect(approval.queue.size).toBe(0)
    const delivered = approval.injected.slice(before)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.agentId).toBe(SUBAGENT.id)
    expect(delivered[0]?.text.startsWith('[protected change rejected]')).toBe(true)
    expect(delivered[0]?.text).toContain('rotate it with the deploy')
    expect(delivered[0]?.text).toContain(id)
  })

  it('caps a 200k-character rejection note before it is delivered', async () => {
    const approval = new TestApproval()
    const id = await parkWrite(approval)
    const before = approval.injected.length
    const tool = createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult('next\n')).link,
      approval: approval.surface,
    })
    const note = 'n'.repeat(200_000)

    await tool.execute({ action: 'reject', id, note }, execFor(MAIN))

    const delivered = approval.injected.slice(before)
    expect(delivered).toHaveLength(1)
    const text = delivered[0]?.text ?? ''
    // The requester reads the first MODEL_TEXT_MAX characters and is told the
    // rest was cut, so the note cannot become a payload in that conversation.
    expect(text).toContain(`Note: ${'n'.repeat(MODEL_TEXT_MAX)}`)
    expect(text).toContain('truncated 198000 chars')
    expect(text.length).toBeLessThan(MODEL_TEXT_MAX + 256)
  })
})

describe('approvals forward', () => {
  it('applies the stored call and tells both conversations', async () => {
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service)
    const planned = approvalNode((call) => {
      if (call.params.approval === undefined) throw protectedRefusal(DISPLAY)
      return writeResult('next\n')
    })
    const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))
    const parked = await tool
      .execute(
        { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
        execFor(SUBAGENT),
      )
      .catch((failure: unknown) => failure)
    const id = requestIdOf(parked)
    const before = approval.injected.length

    const value = (await createApprovalsTool({
      linkFor: () => planned.link,
      approval: approval.surface,
    }).execute({ action: 'forward', id }, execFor(MAIN))) as ApprovalsValue

    expect(value).toMatchObject({ action: 'forward', id, state: 'applied' })
    expect(approval.queue.size).toBe(0)
    // The queue re-issued the exact stored call with the approval id, held to
    // the version the human saw.
    expect(planned.calls.map((call) => call.method)).toEqual(['fs.write', 'fs.stat', 'fs.write'])
    expect(planned.calls[2]).toMatchObject({
      method: 'fs.write',
      params: {
        path: TARGET,
        content: 'next\n',
        precondition: { kind: 'version', version: 'v1' },
        approval: id,
      },
      grantRoots: ['/'],
    })
    // The applied call is the requester's, not the decision maker's.
    expect(planned.calls[2]?.agent).toBe(SUBAGENT.id)
    const delivered = approval.injected.slice(before)
    expect(delivered.map((message) => message.agentId).sort()).toEqual(
      [MAIN.id, SUBAGENT.id].sort(),
    )
    for (const message of delivered) {
      expect(message.text.startsWith('[protected change applied]')).toBe(true)
      expect(message.text).toContain(id)
    }
    // The human was asked with a system reason and the model's justification.
    expect(questions.requests[0]?.toolName).toBe('write')
    expect(questions.requests[0]?.reason).toBe(`protected write: ${DISPLAY}`)
    expect(questions.requests[0]?.displayReason.en).toContain('rotate the service token')
  })

  it('maps a rejected seam answer to a rejection and drops the request', async () => {
    const approval = new TestApproval(seam('rejected').service)
    const id = await parkWrite(approval)
    const before = approval.injected.length
    const tool = createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult('next\n')).link,
      approval: approval.surface,
    })

    const value = (await tool.execute({ action: 'forward', id }, execFor(MAIN))) as ApprovalsValue
    expect(value).toMatchObject({ action: 'forward', id, state: 'rejected', detail: 'rejected' })
    expect(approval.queue.size).toBe(0)
    const delivered = approval.injected.slice(before)
    expect(delivered).toHaveLength(2)
    for (const message of delivered) {
      expect(message.text.startsWith('[protected change rejected]')).toBe(true)
    }
  })

  it('keeps the request pending when the prompt expires', async () => {
    const approval = new TestApproval(seam(() => new Promise(() => undefined)).service, 5)
    const id = await parkWrite(approval)
    const tool = createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult('next\n')).link,
      approval: approval.surface,
    })

    const error = await tool
      .execute({ action: 'forward', id }, execFor(MAIN))
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'path_denied' })
    expect(sigilData(error)).toMatchObject({
      reason: 'approval_expired',
      requestId: id,
      target: DISPLAY,
    })
    // Expiry is neither approval nor rejection.
    expect(approval.queue.size).toBe(1)
    expect(approval.queue.get(id)?.state).toBe('pending')
    // This path parked the request, so its message still says it is pending.
    const message = error instanceof Error ? error.message : ''
    expect(message).toContain('still pending')
    expect(message).not.toContain('no request is queued')
  })

  it('reports a node that went away instead of replaying the approval', async () => {
    const approval = new TestApproval(seam('allowed-once').service)
    const id = await parkWrite(approval)
    const tool = createApprovalsTool({ linkFor: () => undefined, approval: approval.surface })

    const error = await tool
      .execute({ action: 'forward', id }, execFor(MAIN))
      .catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'node_offline' })
  })

  it('applies through the recorded node identity, not the alias alone', async () => {
    const approval = new TestApproval(seam('allowed-once').service)
    const planned = nodeLink(() => writeResult('next\n'))
    await parkWrite(approval)
    const ids: string[] = []
    const tool = createApprovalsTool({
      linkFor: (nodeId: string) => {
        ids.push(nodeId)
        return planned.link
      },
      approval: approval.surface,
    })
    const [record] = approval.queue.all()
    if (record === undefined) throw new Error('expected one parked request')
    await tool.execute({ action: 'forward', id: record.id }, execFor(MAIN))
    expect(ids).toEqual([NODE_ID])
  })

  it('leaves the request pending when no approval service can be asked', async () => {
    const approval = new TestApproval()
    const id = await parkWrite(approval)
    const before = approval.injected.length
    const tool = createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult('next\n')).link,
      approval: approval.surface,
    })

    const value = (await tool.execute({ action: 'forward', id }, execFor(MAIN))) as ApprovalsValue

    // No human answered, so this is not a decision: the request survives, and
    // nobody is told the change was rejected.
    expect(value).toMatchObject({
      action: 'forward',
      id,
      state: 'pending',
      detail: 'approval_unavailable',
    })
    expect(approval.queue.get(id)?.state).toBe('pending')
    expect(approval.injected.slice(before)).toHaveLength(0)

    // The model reads the reason, and can forward again later.
    const blocks = tool.output.render({ action: 'forward', id }, value as never)
    const text = blocks.map((block) => ('text' in block ? block.text : '')).join('\n')
    expect(text).toContain('still pending')
    expect(text).not.toContain('rejected')
  })

  it('binds an approved removal to the plan the human saw', async () => {
    const approval = new TestApproval(seam('allowed-once').service)
    const plan = {
      entries: [{ path: TARGET, kind: 'file', bytes: 12 }],
      count: 1,
      sha256: 'abc',
    }
    const planned = nodeLink((call) => {
      if (call.params.approval === undefined) throw protectedRefusal(DISPLAY, plan)
      return deleteResult()
    })
    await createDeleteTool(mutationDeps(planned, contextWith(), approval.surface))
      .execute({ file_path: DISPLAY, recursive: true, reason: 'drop the app' }, execFor(SUBAGENT))
      .catch(() => undefined)
    const [record] = approval.queue.all()
    if (record === undefined) throw new Error('expected one parked removal')

    const tool = createApprovalsTool({ linkFor: () => planned.link, approval: approval.surface })
    await tool.execute({ action: 'forward', id: record.id }, execFor(MAIN))

    const applied = planned.calls.at(-1)
    expect(applied).toMatchObject({
      method: 'fs.delete',
      params: {
        path: TARGET,
        recursive: true,
        expected: plan.sha256,
        approval: record.id,
      },
      agent: SUBAGENT.id,
    })
  })

  it('shows the change itself in the question, bounded per tool', async () => {
    // A write longer than one snippet: the human sees the head of it and knows
    // the rest was cut.
    const content = 'x'.repeat(900)
    const writeQuestions = seam('rejected')
    const write = new TestApproval(writeQuestions.service)
    await createWriteTool(
      mutationDeps(
        approvalNode(() => {
          throw protectedRefusal(DISPLAY)
        }),
        contextWith(),
        write.surface,
      ),
    )
      .execute(
        { file_path: DISPLAY, content, reason: 'rotate the service token' },
        execFor(SUBAGENT),
      )
      .catch(() => undefined)
    const [writeRecord] = write.queue.all()
    if (writeRecord === undefined) throw new Error('expected one parked write')
    await createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult(content)).link,
      approval: write.surface,
    }).execute({ action: 'forward', id: writeRecord.id }, execFor(MAIN))
    const writeText = writeQuestions.requests[0]?.displayReason.en ?? ''
    expect(writeText).toContain(writeRecord.canonicalPath)
    expect(writeText).toContain('Writes 900 bytes')
    expect(writeText).toContain('x'.repeat(100))
    expect(writeText).toContain('[truncated')
    // The rendering belongs to the question, never to a conversation.
    for (const message of write.injected) expect(message.text).not.toContain('Content:')

    // An edit shows both halves of the pair.
    const editQuestions = seam('rejected')
    const edit = new TestApproval(editQuestions.service)
    await createEditTool(
      mutationDeps(
        approvalNode(() => {
          throw protectedRefusal(DISPLAY)
        }),
        contextWith(),
        edit.surface,
      ),
    )
      .execute(
        { file_path: DISPLAY, old_string: 'alpha', new_string: 'beta', reason: 'rename the flag' },
        execFor(SUBAGENT),
      )
      .catch(() => undefined)
    const [editRecord] = edit.queue.all()
    if (editRecord === undefined) throw new Error('expected one parked edit')
    await createApprovalsTool({
      linkFor: () => nodeLink(() => editResult('alpha', 'beta')).link,
      approval: edit.surface,
    }).execute({ action: 'forward', id: editRecord.id }, execFor(MAIN))
    const editText = editQuestions.requests[0]?.displayReason.en ?? ''
    expect(editText).toContain('alpha')
    expect(editText).toContain('beta')

    // A removal lists its members and summarizes the rest.
    const entries = Array.from({ length: 25 }, (_, index) => ({
      path: `/srv/app/file-${index}.json`,
      kind: 'file',
      bytes: 1,
    }))
    const deleteQuestions = seam('rejected')
    const removing = new TestApproval(deleteQuestions.service)
    await createDeleteTool(
      mutationDeps(
        nodeLink(() => {
          throw protectedRefusal(DISPLAY, { entries, count: entries.length, sha256: 'abc' })
        }),
        contextWith(),
        removing.surface,
      ),
    )
      .execute({ file_path: DISPLAY, recursive: true, reason: 'drop the app' }, execFor(SUBAGENT))
      .catch(() => undefined)
    const [deleteRecord] = removing.queue.all()
    if (deleteRecord === undefined) throw new Error('expected one parked removal')
    await createApprovalsTool({
      linkFor: () => nodeLink(() => deleteResult()).link,
      approval: removing.surface,
    }).execute({ action: 'forward', id: deleteRecord.id }, execFor(MAIN))
    const deleteText = deleteQuestions.requests[0]?.displayReason.en ?? ''
    expect(deleteText).toContain('Removes 25 entries')
    expect(deleteText).toContain('/srv/app/file-0.json')
    expect(deleteText).toContain('/srv/app/file-19.json')
    expect(deleteText).not.toContain('/srv/app/file-20.json')
    expect(deleteText).toContain('+5 more')
  })

  it('names the canonical target the node resolved, not just the address', async () => {
    const canonical = '/srv/app/real-config.json'
    const questions = seam('rejected')
    const approval = new TestApproval(questions.service)
    const id = await parkWrite(approval, canonical)
    const tool = createApprovalsTool({
      linkFor: () => nodeLink(() => writeResult('next\n')).link,
      approval: approval.surface,
    })
    const before = approval.injected.length

    await tool.execute({ action: 'forward', id }, execFor(MAIN))

    expect(approval.queue.get(id)).toBeUndefined()
    expect(questions.requests[0]?.reason).toBe(`protected write: ${canonical}`)
    const delivered = approval.injected.slice(before)
    expect(delivered.length).toBeGreaterThan(0)
    for (const message of delivered) expect(message.text).toContain(canonical)
  })
})
