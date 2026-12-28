import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { parseJsonObject, validateTransformResult } from '../harness/scripted.ts'
import { waitLog } from '../harness/wait.ts'

import type { ScriptedTransforms } from '../harness/scripted.ts'

export const transforms: ScriptedTransforms = {
  async web({ messages, request, delegated }) {
    const control = process.env.E2E_WEB_CONTROL
    if (control === undefined) throw new Error('Missing Web fixture control directory')
    const turns = parseJsonObject(fs.readFileSync(path.join(control, 'turns.json'), 'utf8'))
    // Match whole prompt lines; the provider may combine user text with injected notices.
    // Select by this history's assistant rounds, never by global request order.
    let round = 0
    let marker: string | undefined
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const { role, content } = messages[index]
      if (role === 'assistant') round += 1
      if (role !== 'user') continue
      const line = content.split(/\r?\n/u).findLast((part) => Object.hasOwn(turns, part.trim()))
      if (line !== undefined) {
        marker = line.trim()
        break
      }
    }
    if (marker === undefined) return { text: 'Web fixture captured the request.' }
    const steps = turns[marker]
    if (!Array.isArray(steps)) throw new Error('Each fixture turn must be a script array')
    const step: unknown = steps[round]
    if (step === undefined) return { text: 'Web fixture captured the request.' }
    const result = validateTransformResult(step)
    const gate = object(step) ? step.gate : undefined
    if (gate !== undefined) {
      if (typeof gate !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/u.test(gate)) {
        throw new Error('Invalid fixture gate name')
      }
      fs.appendFileSync(
        path.join(control, '..', 'evidence', 'gates.ndjson'),
        JSON.stringify({ request, delegated, marker, gate }) + '\n',
      )
      await waitLog(path.join(control, gate), 'go\n', gate, 90_000)
    }
    return result
  },
}
