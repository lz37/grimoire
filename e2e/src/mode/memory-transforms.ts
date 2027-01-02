import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { waitLog } from '../harness/wait.ts'

import { localRecall, reference } from './memory-evidence.ts'

import type { ScriptedTransforms } from '../harness/scripted.ts'

export const transforms: ScriptedTransforms = {
  withReference({ results, input }) {
    assert(object(input), 'withReference needs an input object')
    const { from, tool, args, text } = input
    assert(
      from === 'retain' || from === 'recall' || from === 'memory_edit',
      'invalid reference source',
    )
    assert(typeof tool === 'string' && object(args), 'invalid reference call')
    assert(text === undefined || typeof text === 'string', 'invalid reference text')
    for (let index = results.length - 1; index >= 0; index--) {
      const result = results[index]
      if (result.tool !== from) continue
      const receipt =
        from === 'recall'
          ? localRecall(result.content).find((item) => text === undefined || item.text === text)
          : result.json
      if (receipt) return { tool, args: { ...args, ...reference(receipt) } }
    }
    throw new Error(`missing ${from} memory reference`)
  },
  forceWrites({ latest, input: target }) {
    assert(typeof target === 'string', 'forced memory calls need a target')
    assert.equal(latest[0]?.tool, 'recall')
    const ref = reference(localRecall(latest[0].content)[0])
    const targets = [target]
    return {
      calls: [
        { tool: 'retain', args: { targets, text: 'child write must not persist' } },
        { tool: 'memory_edit', args: { targets, ...ref, text: 'child edit must not persist' } },
        { tool: 'forget', args: { targets, ...ref } },
        { tool: 'memory_delete', args: { targets, ...ref } },
      ],
    }
  },
  waitForBranch({ results, input }) {
    assert(object(input), 'waitForBranch needs an input object')
    const { index, release } = input
    assert(
      typeof index === 'number' && Number.isInteger(index) && index >= 0,
      'invalid branch index',
    )
    assert(release === undefined || typeof release === 'string', 'invalid branch release path')
    const started = results.filter(({ tool }) => tool === 'subagent')
    const id = /started subagent ([\w.-]+)/u.exec(started[index]?.content ?? '')?.[1]
    assert(id, `missing actual delegation receipt ${index}`)
    if (release) fs.writeFileSync(release, 'released\n')
    return { tool: 'wait', args: { subagents: [id], timeout_ms: 15_000 } }
  },
  async reportAfterGate({ input }) {
    assert(object(input), 'reportAfterGate needs an input object')
    const { gate, report } = input
    assert(
      typeof gate === 'string' && typeof report === 'string',
      'invalid delegation gate or report',
    )
    await waitLog(gate, 'released', 'delegation gate', 20_000)
    return { text: report }
  },
  driftRemote({ input }) {
    assert(object(input), 'driftRemote needs an input object')
    const { root, remote, target } = input
    assert(
      typeof root === 'string' && typeof remote === 'string' && typeof target === 'string',
      'invalid checkout path, remote or recall target',
    )
    fs.writeFileSync(path.join(root, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`)
    return { tool: 'recall', args: { targets: [target], selector: ['raw'] } }
  },
  swapCheckout({ input }) {
    assert(object(input), 'swapCheckout needs an input object')
    const { root, replacement, node, name } = input
    assert(
      typeof root === 'string' &&
        typeof replacement === 'string' &&
        typeof node === 'string' &&
        typeof name === 'string',
      'invalid replacement checkout or workspace target',
    )
    fs.renameSync(root, `${replacement}-original`)
    fs.renameSync(replacement, root)
    return { tool: 'ws_open', args: { target: node, path: root, name } }
  },
  nodeInfoPage({ latest, input: target }) {
    assert(typeof target === 'string', 'node_info continuation needs a target')
    assert.equal(latest[0]?.tool, 'node_info')
    const selector = /^next: node_info \{[^\n]*selector: (\[[^\n]+\]) \}$/mu.exec(
      latest[0].content,
    )?.[1]
    assert(selector, 'node_info did not supply a continuation')
    const page: unknown = JSON.parse(selector)
    assert(
      Array.isArray(page) && page.every((part: unknown) => typeof part === 'string'),
      'node_info continuation selector must be an array of strings',
    )
    return { tool: 'node_info', args: { target, selector: page } }
  },
}
