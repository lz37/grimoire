import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { waitLog } from '../harness/wait.ts'

import { localRecall, reference } from './memory-evidence.ts'

import type { ScriptedTransforms } from '../harness/scripted.ts'

export const transforms: ScriptedTransforms = {
  withReference({ results, input }) {
    const { from, tool, args, text } = input as {
      from: 'retain' | 'recall' | 'memory_edit'
      tool: string
      args: Record<string, unknown>
      text?: string
    }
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
  forceWrites({ latest, input }) {
    const target = String(input)
    assert.equal(latest[0]?.tool, 'recall')
    const ref = reference(localRecall(latest[0].content)[0])
    return {
      calls: [
        { tool: 'retain', args: { target, text: 'child write must not persist' } },
        { tool: 'memory_edit', args: { target, ...ref, text: 'child edit must not persist' } },
        { tool: 'forget', args: { target, ...ref } },
        { tool: 'memory_delete', args: { target, ...ref, scope: 'source' } },
      ],
    }
  },
  waitForBranch({ results, input }) {
    const { index, release } = input as { index: number; release?: string }
    const started = results.filter(({ tool }) => tool === 'subagent')
    const id = /started subagent ([\w.-]+)/u.exec(started[index]?.content ?? '')?.[1]
    assert(id, `missing actual delegation receipt ${index}`)
    if (release) fs.writeFileSync(release, 'released\n')
    return { tool: 'wait', args: { subagents: [id], timeout: 15_000 } }
  },
  async reportAfterGate({ input }) {
    const { gate, report } = input as { gate: string; report: string }
    await waitLog(gate, 'released', 'delegation gate', 20_000)
    return { text: report }
  },
  driftRemote({ input }) {
    const { root, remote, target } = input as { root: string; remote: string; target: string }
    fs.writeFileSync(path.join(root, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`)
    return { tool: 'recall', args: { target, selector: ['raw'] } }
  },
  swapCheckout({ input }) {
    const { root, replacement, node, name } = input as {
      root: string
      replacement: string
      node: string
      name: string
    }
    fs.renameSync(root, `${replacement}-original`)
    fs.renameSync(replacement, root)
    return { tool: 'ws_open', args: { target: node, path: root, name } }
  },
  nodeInfoPage({ latest, input }) {
    assert.equal(latest[0]?.tool, 'node_info')
    const selector = /^next: node_info \{[^\n]*selector: (\[[^\n]+\]) \}$/mu.exec(
      latest[0].content,
    )?.[1]
    assert(selector, 'node_info did not supply a continuation')
    return { tool: 'node_info', args: { target: input, selector: JSON.parse(selector) } }
  },
}
