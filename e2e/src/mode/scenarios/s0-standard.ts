import fs from 'node:fs'
import path from 'node:path'

import { readNdjson } from '../../harness/events.ts'
import { STANDARD_ROOT } from '../config.ts'

import type { ProviderEntry } from '../../harness/events.ts'
import type { Check, Scenario } from '../scenario.ts'

/** The tool names a request body declares, tolerating either wire shape. */
const namesOf = (body: Record<string, unknown>): string[] => {
  const tools = Array.isArray(body.tools) ? body.tools : []
  return tools.map((tool: unknown) => {
    if (typeof tool !== 'object' || tool === null) return ''
    const entry = tool as {
      readonly function?: { readonly name?: unknown }
      readonly name?: unknown
    }
    const name = entry.function?.name ?? entry.name
    return typeof name === 'string' ? name : ''
  })
}

export const s0Standard: Scenario = {
  id: 's0-standard',
  task: 'standard baseline',
  nodes: [],
  standard: true,
  steps: [
    { tool: 'read', args: { file_path: path.join(STANDARD_ROOT, 'hello.txt') } },
    { text: 'standard baseline complete' },
  ],
  check({ rows, logDir }) {
    const [read] = rows
    const checks: Check[] = []
    checks.push([
      read?.tool === 'read' &&
        read.status === 'completed' &&
        read.result.includes('standard baseline'),
      `local read returns the host file: ${read?.status} ${read?.result?.slice(0, 200)}`,
    ])
    const input = read?.input
    const inputRecord =
      typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : undefined
    checks.push([
      typeof inputRecord?.file_path === 'string' && inputRecord.path === undefined,
      `local read uses file_path, not the remote path field: ${JSON.stringify(read?.input)}`,
    ])

    const providerLog = path.join(logDir, 's0-standard-requests.ndjson')
    const requests = readNdjson<ProviderEntry>(providerLog)
    const first = requests.find((entry) => entry.kind === 'tool')
    let names: string[] = []
    let messages = ''
    if (first !== undefined) {
      const bodyPath = path.join(logDir, `s0-standard-request-${String(first.index)}.json`)
      if (fs.existsSync(bodyPath)) {
        const body = JSON.parse(fs.readFileSync(bodyPath, 'utf8')) as Record<string, unknown>
        names = namesOf(body)
        messages = JSON.stringify(body.messages ?? [])
      }
    }
    checks.push([names.includes('read'), `the standard prompt exposes read: ${names.join(', ')}`])
    checks.push([
      !names.includes('node') && !names.includes('workspace') && !names.includes('anchor'),
      `the standard prompt has no remote addressing tools: ${names.join(', ')}`,
    ])
    checks.push([
      !messages.includes('grimoire-workflow'),
      'the standard system prompt has no grimoire-workflow section',
    ])
    return checks
  },
}
