/**
 * Routing one protected refusal: reason, queue, seam, and the frozen outcomes.
 *
 * These tests call the real `write`, `edit` and `delete` definitions against a
 * recording stub node. What is asserted is the decision path: a blank reason
 * never parks anything, an identical subagent call parks exactly one request and
 * is told the same id, a root agent asks the seam once and maps its answer to the
 * frozen `path_denied` reasons, and an expiry is not a rejection. Ordinary
 * failures — a deny root, a stale precondition — take their existing path and
 * never touch the approval surface.
 */
import { describe, expect, it } from 'vitest'
import { SigilError } from 'sigil'
import { MODEL_TEXT_MAX, PREVIEW_TEXT_MAX } from '#src/approval/request'
import { createDeleteTool } from '#src/tools/fs/delete'
import { createEditTool } from '#src/tools/fs/edit'
import { createWriteTool } from '#src/tools/fs/write'
import {
  DISPLAY,
  MAIN,
  SUBAGENT,
  TARGET,
  TestApproval,
  approvalNode,
  contextWith,
  deleteResult,
  editResult,
  execFor,
  mutationDeps,
  nodeApplyOf,
  nodeLink,
  protectedRefusal,
  requestIdOf,
  seam,
  sigilData,
  statResult,
  writeResult,
} from './harness.js'

/** One write tool over a node that always refuses the target as protected. */
function refusingWrite(approval: TestApproval) {
  const planned = approvalNode(() => {
    throw protectedRefusal(DISPLAY)
  })
  return {
    planned,
    tool: createWriteTool(mutationDeps(planned, contextWith(), approval.surface)),
  }
}

describe('protected write routing', () => {
  it('requires a reason before anything is parked or injected', async () => {
    const approval = new TestApproval()
    const { planned, tool } = refusingWrite(approval)

    const error = await tool
      .execute({ file_path: DISPLAY, content: 'next\n' }, execFor(SUBAGENT))
      .catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(SigilError)
    expect(error).toMatchObject({ code: 'reason_required' })
    expect(sigilData(error)).toEqual({
      reason: 'reason_required',
      protected: DISPLAY,
      tool: 'write',
    })
    // The node was asked once; nothing reached the human or the queue.
    expect(planned.calls).toHaveLength(1)
    expect(approval.queue.size).toBe(0)
    expect(approval.injected).toHaveLength(0)
  })

  it('parks one request for identical subagent calls and names the same id', async () => {
    const approval = new TestApproval()
    const { planned, tool } = refusingWrite(approval)
    const args = { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' }

    const first = await tool.execute(args, execFor(SUBAGENT)).catch((failure: unknown) => failure)
    const second = await tool.execute(args, execFor(SUBAGENT)).catch((failure: unknown) => failure)

    expect(first).toMatchObject({ code: 'approval_pending' })
    expect(second).toMatchObject({ code: 'approval_pending' })
    const firstId = requestIdOf(first)
    const secondId = requestIdOf(second)
    expect(firstId).toBe(secondId)
    // Each attempt is one refused write plus the stat that binds it; the second
    // attempt re-sends nothing else and is told the same id.
    expect(planned.calls.map((call) => call.method)).toEqual([
      'fs.write',
      'fs.stat',
      'fs.write',
      'fs.stat',
    ])

    const pending = approval.queue.list(MAIN.id)
    expect(pending).toHaveLength(1)
    const [record] = pending
    expect(record?.id).toBe(firstId)
    expect(record?.tool).toBe('write')
    expect(record?.displayPath).toBe(DISPLAY)
    expect(record?.canonicalPath).toBe(DISPLAY)
    expect(record?.requesterAgentId).toBe(SUBAGENT.id)
    expect(record?.mainAgentId).toBe(MAIN.id)
    expect(record?.reason).toBe('rotate the service token')
    // The parked call is the exact wire call, without an approval id, plus the
    // version the approval will be held to.
    expect(nodeApplyOf(record).params).toEqual({
      path: TARGET,
      content: 'next\n',
      precondition: { kind: 'version', version: 'v1' },
    })
    expect(nodeApplyOf(record).grantRoots).toEqual(['/'])
    expect(record?.preview).toEqual({
      target: DISPLAY,
      bytes: 5,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    })

    expect(approval.injected).toHaveLength(1)
    expect(approval.injected[0]?.agentId).toBe(MAIN.id)
    expect(approval.injected[0]?.text.startsWith('[protected change request]')).toBe(true)
    expect(approval.injected[0]?.text).toContain(firstId)
  })

  it('parks an edit with the replacement as its preview', async () => {
    const approval = new TestApproval()
    const planned = approvalNode(() => {
      throw protectedRefusal(DISPLAY)
    })
    const tool = createEditTool(mutationDeps(planned, contextWith(), approval.surface))

    await tool
      .execute(
        {
          file_path: DISPLAY,
          old_string: 'alpha',
          new_string: 'beta',
          replace_all: true,
          reason: 'rename the flag',
        },
        execFor(SUBAGENT),
      )
      .catch(() => undefined)

    const [record] = approval.queue.all()
    expect(record?.tool).toBe('edit')
    expect(nodeApplyOf(record).method).toBe('fs.edit')
    expect(nodeApplyOf(record).params).toMatchObject({
      precondition: { kind: 'version', version: 'v1' },
      old_string: 'alpha',
      new_string: 'beta',
    })
    expect(record?.preview).toEqual({
      target: DISPLAY,
      oldString: 'alpha',
      newString: 'beta',
      replaceAll: true,
    })
  })

  it('keeps the node preview of a recursive delete, and falls back to the request itself', async () => {
    const planned = nodeLink(() => {
      throw protectedRefusal(DISPLAY, {
        entries: [{ path: TARGET, kind: 'file', bytes: 12 }],
        count: 1,
        sha256: 'abc',
      })
    })
    const withPreview = new TestApproval()
    await createDeleteTool(mutationDeps(planned, contextWith(), withPreview.surface))
      .execute({ file_path: DISPLAY, recursive: true, reason: 'drop the app' }, execFor(SUBAGENT))
      .catch(() => undefined)
    expect(withPreview.queue.all()[0]?.preview).toEqual({
      entries: [{ path: TARGET, kind: 'file', bytes: 12 }],
      count: 1,
      sha256: 'abc',
    })
    // The approved removal is bound to exactly that plan.
    expect(nodeApplyOf(withPreview.queue.all()[0]).params).toEqual({
      path: TARGET,
      recursive: true,
      expected: 'abc',
    })

    const bare = nodeLink(() => {
      throw protectedRefusal(DISPLAY)
    })
    const withoutPreview = new TestApproval()
    await createDeleteTool(mutationDeps(bare, contextWith(), withoutPreview.surface))
      .execute({ file_path: DISPLAY, reason: 'drop the app' }, execFor(SUBAGENT))
      .catch(() => undefined)
    expect(withoutPreview.queue.all()[0]?.preview).toEqual({ target: DISPLAY, recursive: false })
    // Nothing to bind: the refusal carried no plan, so no digest is invented.
    expect(nodeApplyOf(withoutPreview.queue.all()[0]).params).toEqual({ path: TARGET })
  })

  it('caps a 200k-character reason before it is stored and notified', async () => {
    const approval = new TestApproval()
    const { tool } = refusingWrite(approval)
    const reason = 'x'.repeat(200_000)

    const error = await tool
      .execute({ file_path: DISPLAY, content: 'next\n', reason }, execFor(SUBAGENT))
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'approval_pending' })
    const [record, ...others] = approval.queue.all()
    expect(others).toHaveLength(0)
    const capped = record?.reason ?? ''
    // The whole 200k characters are not the record: the first MODEL_TEXT_MAX
    // survive, and the cut is marked so nobody reads it as the model's argument.
    expect(capped.startsWith('x'.repeat(MODEL_TEXT_MAX))).toBe(true)
    expect(capped).toContain('truncated 198000 chars')
    expect(capped.length).toBeLessThan(MODEL_TEXT_MAX + 64)
    // The notice the main agent reads carries that same capped sentence.
    expect(approval.injected).toHaveLength(1)
    expect(approval.injected[0]?.text).toContain(capped)
    expect(approval.injected[0]?.text.length).toBeLessThan(MODEL_TEXT_MAX + 400)
  })
})

describe('protected write at the root agent', () => {
  it('maps every closed seam outcome to its frozen reason', async () => {
    const cases = [
      ['rejected', 'approval_rejected'],
      ['cancelled', 'approval_cancelled'],
      ['unavailable', 'approval_unavailable'],
    ] as const
    for (const [answer, expected] of cases) {
      const approval = new TestApproval(seam(answer).service)
      const { tool } = refusingWrite(approval)
      const error = await tool
        .execute(
          { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
          execFor(MAIN),
        )
        .catch((failure: unknown) => failure)

      expect(error).toMatchObject({ code: 'path_denied' })
      expect(sigilData(error)).toMatchObject({
        reason: expected,
        target: DISPLAY,
        requestId: expect.any(String),
      })
      // A root agent never parks anything: the seam is the decision.
      expect(approval.queue.size).toBe(0)
    }
  })

  it('reports approval_unavailable when no seam is mounted', async () => {
    const approval = new TestApproval()
    const { tool } = refusingWrite(approval)
    const error = await tool
      .execute(
        { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)
    expect(sigilData(error)).toMatchObject({
      reason: 'approval_unavailable',
      target: DISPLAY,
      requestId: expect.any(String),
    })
  })

  it('retries exactly the refused call with the approval id and returns its result', async () => {
    const questions = seam('allowed-once')
    const approval = new TestApproval(questions.service)
    const planned = approvalNode((call) => {
      if (call.params.approval === undefined) throw protectedRefusal(DISPLAY)
      return writeResult('next\n')
    })
    const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))

    const value = (await tool.execute(
      { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
      execFor(MAIN),
    )) as { path: string; operation: string; after: string }

    expect(value).toMatchObject({ path: TARGET, operation: 'update', after: 'next\n' })
    // Refused write, the stat that binds the commitment, then the approved retry.
    expect(planned.calls.map((call) => call.method)).toEqual(['fs.write', 'fs.stat', 'fs.write'])
    expect(planned.calls[0]?.params).toEqual({ path: TARGET, content: 'next\n' })
    const second = planned.calls[2]?.params
    expect(second).toEqual({
      path: TARGET,
      content: 'next\n',
      precondition: { kind: 'version', version: 'v1' },
      approval: expect.stringMatching(/^[\w-]{16}$/),
    })
    expect(approval.queue.size).toBe(0)

    const question = questions.requests[0]
    expect(question?.toolName).toBe('write')
    expect(question?.reason).toBe(`protected write: ${DISPLAY}`)
    expect(question?.displayReason.en).toContain('rotate the service token')
    // The human sees the change, not just the model's sentence about it.
    expect(question?.displayReason.en).toContain('next\n')
    expect(question?.displayReason.en).toContain('Writes 5 bytes')
    expect(question?.agent).toBe(MAIN)
  })

  it('holds the approval to the version the human was shown', async () => {
    let version = 'v1'
    const questions = seam(() => {
      // The file changes while the question is open.
      version = 'v2'
      return Promise.resolve('allowed-once')
    })
    const approval = new TestApproval(questions.service)
    const planned = nodeLink((call) => {
      if (call.method === 'fs.stat') return statResult(version)
      const precondition = call.params.precondition
      if (call.params.approval === undefined) throw protectedRefusal(DISPLAY)
      if (
        typeof precondition !== 'object' ||
        precondition === null ||
        Reflect.get(precondition, 'version') !== version
      ) {
        throw new SigilError('precondition_failed', 'the file changed', {
          data: { reason: 'stale_version' },
        })
      }
      return writeResult('next\n')
    })
    const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))

    const error = await tool
      .execute(
        { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)

    // The approval covered v1; the retry must not overwrite v2.
    expect(error).toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(planned.calls.map((call) => call.method)).toEqual(['fs.write', 'fs.stat', 'fs.write'])
    expect(planned.calls[2]?.params).toMatchObject({
      precondition: { kind: 'version', version: 'v1' },
    })
    expect(approval.queue.size).toBe(0)
  })

  it('refuses to ask when no version can be observed, and parks nothing', async () => {
    const approval = new TestApproval(seam('allowed-once').service)
    const planned = nodeLink((call) => {
      if (call.method === 'fs.stat') {
        throw new SigilError('timeout', 'the node did not answer', {})
      }
      throw protectedRefusal(DISPLAY)
    })
    const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))

    for (const agent of [MAIN, SUBAGENT]) {
      const error = await tool
        .execute(
          { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
          execFor(agent),
        )
        .catch((failure: unknown) => failure)
      expect(error).toMatchObject({ code: 'upstream_error' })
      expect(sigilData(error)).toMatchObject({ reason: 'commitment_unbound', tool: 'write' })
    }
    expect(approval.queue.size).toBe(0)
    expect(approval.injected).toHaveLength(0)
  })

  it('surfaces an authority refusal from fs.stat instead of a commitment failure', async () => {
    const refusals = [
      new SigilError('grant_denied', 'the grant does not cover this root', {
        data: { node: 'alpha', reason: 'root_denied' },
      }),
      new SigilError('path_denied', `${TARGET} is outside the deny roots`, {
        data: { reason: 'deny_root' },
      }),
      new SigilError('path_denied', `${TARGET} is protected configuration`, {
        data: { reason: 'protected_config' },
      }),
    ]
    for (const refusal of refusals) {
      const approval = new TestApproval(seam('allowed-once').service)
      const planned = nodeLink((call) => {
        if (call.method === 'fs.stat') throw refusal
        throw protectedRefusal(DISPLAY)
      })
      const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))

      const error = await tool
        .execute(
          { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
          execFor(MAIN),
        )
        .catch((failure: unknown) => failure)

      // The model sees the authority answer: no approval can repair it, and
      // renaming it a failed commitment would name the wrong repair.
      expect(error).toBe(refusal)
      expect(sigilData(error)).not.toMatchObject({ reason: 'commitment_unbound' })
      expect(approval.queue.size).toBe(0)
      expect(approval.injected).toHaveLength(0)
    }
  })

  it('asks the human with the capped reason counted inside the question budget', async () => {
    const questions = seam('rejected')
    const approval = new TestApproval(questions.service)
    const { tool } = refusingWrite(approval)
    const reason = 'y'.repeat(200_000)

    const error = await tool
      .execute({ file_path: DISPLAY, content: 'next\n', reason }, execFor(MAIN))
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'path_denied' })
    const question = questions.requests[0]
    const text = question?.displayReason.en ?? ''
    // The justification is capped, not dropped, and the change itself is still
    // described inside the same 4000-character question.
    expect(text).toContain('y'.repeat(MODEL_TEXT_MAX))
    expect(text).toContain('truncated 198000 chars')
    expect(text).toContain('Writes 5 bytes')
    expect(text.length).toBeLessThanOrEqual(PREVIEW_TEXT_MAX)
  })

  it('maps an expired prompt to approval_expired, which is not a rejection', async () => {
    const approval = new TestApproval(seam(() => new Promise(() => undefined)).service, 5)
    const { tool } = refusingWrite(approval)
    const error = await tool
      .execute(
        { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'path_denied' })
    expect(sigilData(error)).toMatchObject({
      reason: 'approval_expired',
      target: DISPLAY,
    })
    expect(approval.queue.size).toBe(0)
    // The root path queued nothing, so the message must not claim a request is
    // still pending: the call has to be made again.
    const message = error instanceof Error ? error.message : ''
    expect(message).toContain('no request is queued')
    expect(message).toContain('ask again')
    expect(message).not.toContain('still pending')
  })
})

describe('ordinary failures keep their own route', () => {
  it('passes a deny-root refusal through untouched', async () => {
    const approval = new TestApproval(seam('rejected').service)
    const planned = nodeLink(() => {
      throw new SigilError('path_denied', 'outside the deny roots', {
        data: { reason: 'deny_root' },
      })
    })
    const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))

    const error = await tool
      .execute(
        { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
        execFor(MAIN),
      )
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ code: 'path_denied' })
    expect(sigilData(error)).toEqual({ reason: 'deny_root' })
    expect(approval.queue.size).toBe(0)
    expect(approval.injected).toHaveLength(0)
    expect(planned.calls).toHaveLength(1)
  })

  it('still retags a stale precondition as FS_STALE_VERSION', async () => {
    const approval = new TestApproval()
    const planned = nodeLink(() => {
      throw new SigilError('precondition_failed', 'the file changed', {
        data: { reason: 'stale_version' },
      })
    })
    const tool = createWriteTool(mutationDeps(planned, contextWith(), approval.surface))
    const error = await tool
      .execute({ file_path: DISPLAY, content: 'next\n' }, execFor(MAIN))
      .catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'FS_STALE_VERSION' })
  })

  it('keeps delete and edit failures as they were', async () => {
    const approval = new TestApproval()
    const deleting = createDeleteTool(
      mutationDeps(
        nodeLink(() => {
          throw new SigilError('path_invalid', 'not empty', { data: { reason: 'not_empty' } })
        }),
        contextWith(),
        approval.surface,
      ),
    )
    const missing = await deleting
      .execute({ file_path: DISPLAY }, execFor(MAIN))
      .catch((failure: unknown) => failure)
    expect(missing).toMatchObject({ code: 'path_invalid' })

    const editing = createEditTool(
      mutationDeps(
        nodeLink(() => {
          throw new SigilError('edit_no_match', 'no match', {})
        }),
        contextWith(),
        approval.surface,
      ),
    )
    const noMatch = await editing
      .execute({ file_path: DISPLAY, old_string: 'alpha', new_string: 'beta' }, execFor(MAIN))
      .catch((failure: unknown) => failure)
    expect(noMatch).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })

    // Nothing in these paths parks or injects.
    expect(approval.queue.size).toBe(0)
    expect(approval.injected).toHaveLength(0)
  })

  it('applies a successful unprotected edit and delete unchanged', async () => {
    const planned = nodeLink((call) =>
      call.method === 'fs.edit' ? editResult('alpha', 'beta') : deleteResult(),
    )
    const editing = createEditTool(mutationDeps(planned, contextWith()))
    const deleting = createDeleteTool(mutationDeps(planned, contextWith()))

    const edited = await editing.execute(
      { file_path: DISPLAY, old_string: 'alpha', new_string: 'beta' },
      execFor(MAIN),
    )
    expect(edited).toMatchObject({ path: TARGET, before: '# alpha\n', after: '# beta\n' })

    const deleted = await deleting.execute({ file_path: DISPLAY }, execFor(MAIN))
    expect(deleted).toMatchObject({ path: TARGET, count: 1 })
  })
})
