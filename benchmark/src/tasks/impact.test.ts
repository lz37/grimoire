import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { transformContext } from 'e2e/harness/scripted'

import { transforms } from '../calibration/impact-transform.ts'

import { questions } from './catalog.ts'
import { gradeImpact, impactChain } from './impact.ts'

import type { ToolRow } from 'e2e/harness/events'

const project = path.join(questions, 'impact', 'project')

interface ExpectedRow {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly content: string
  readonly owner: string
}

function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-impact-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const work = path.join(dir, 'work')
  fs.cpSync(project, work, { recursive: true })
  return { dir, work }
}

/** Independent answer builder for the test, derived from the seeded files. */
function correctAnswer(): { references: ExpectedRow[] } {
  const parsedOwners: unknown = JSON.parse(
    fs.readFileSync(path.join(project, '..', 'owners.json'), 'utf8'),
  )
  if (typeof parsedOwners !== 'object' || parsedOwners === null || Array.isArray(parsedOwners))
    throw new Error('invalid test owners')
  const owners = new Map<string, string>()
  for (const [text, owner] of Object.entries(parsedOwners)) {
    if (typeof owner === 'string') owners.set(text, owner)
  }
  const files = ['src/consumer.mjs', 'src/registry.mjs']
  const rows: ExpectedRow[] = []
  for (const file of files) {
    const text = fs.readFileSync(path.join(project, file), 'utf8')
    if (file !== 'src/registry.mjs') assert.match(text, /from '\.\/registry\.mjs'/u)
    for (const [index, line] of text.split('\n').entries()) {
      let quote: string | undefined
      for (let column = 0; column < line.length; column += 1) {
        const char = line[column]
        if (quote !== undefined) {
          if (char === '\\') column += 1
          else if (char === quote) quote = undefined
          continue
        }
        if (line.startsWith('//', column)) break
        if (char === "'" || char === '"' || char === '`') {
          quote = char
          continue
        }
        if (line.startsWith('OWNER_KEY', column)) {
          const before = column === 0 ? '' : (line[column - 1] ?? '')
          const after = line[column + 'OWNER_KEY'.length] ?? ''
          if (!/[\w$]/u.test(before) && !/[\w$]/u.test(after)) {
            const owner = owners.get(line.trim())
            if (owner === undefined) throw new Error(`missing test owner for ${file}:${index + 1}`)
            rows.push({
              path: file,
              line: index + 1,
              column: column + 1,
              content: line,
              owner,
            })
            column += 'OWNER_KEY'.length - 1
          }
        }
      }
    }
  }
  return { references: rows }
}

function writeAnswer(work: string, value: unknown): void {
  fs.writeFileSync(path.join(work, 'impact.json'), `${JSON.stringify(value, null, 2)}\n`)
}

await test('correct content passes independent grading', (t) => {
  assert.equal(impactChain([]), false)
  const { work } = fixture(t)
  writeAnswer(work, correctAnswer())
  const verdict = gradeImpact(work, [])
  assert.equal(verdict.pass, true, verdict.detail)
})

await test('duplicate, missing, decoy, wrong owner, and reordered answers fail', (t) => {
  const { work } = fixture(t)
  const good = correctAnswer()
  const variants = [
    [...good.references, good.references[0]],
    good.references.slice(0, -1),
    [
      ...good.references,
      {
        path: 'src/decoy.mjs',
        line: 1,
        column: 14,
        content: "export const OWNER_KEY = 'ref-key:decoy'",
        owner: 'impact-decoy',
      },
    ],
    good.references.map((row, index) => (index === 0 ? { ...row, owner: 'wrong-team' } : row)),
    good.references.toReversed(),
  ]
  for (const references of variants) {
    writeAnswer(work, { references })
    assert.equal(gradeImpact(work, []).pass, false)
  }
})

await test('modified inputs, extra files, bad links, and wrong JSON fail', (t) => {
  const { work } = fixture(t)
  const failure = () => {
    const verdict = gradeImpact(work, [])
    assert.equal(verdict.pass, false)
    return verdict.detail
  }
  assert.equal(failure(), 'impact.json is missing')
  fs.writeFileSync(path.join(work, 'impact.json'), Buffer.alloc(65537))
  assert.equal(failure(), 'impact.json is oversized')
  writeAnswer(work, correctAnswer())
  assert.equal(gradeImpact(work, []).pass, true)

  const ownerFile = path.join(work, '.mcp.json')
  const original = fs.readFileSync(ownerFile)
  fs.writeFileSync(ownerFile, `${original.toString('utf8')}\n`)
  assert.equal(failure(), 'workspace input changed')
  fs.writeFileSync(ownerFile, original)

  fs.writeFileSync(path.join(work, 'extra.txt'), 'extra\n')
  assert.equal(failure(), 'unexpected entry in workspace')
  fs.rmSync(path.join(work, 'extra.txt'))

  fs.rmSync(path.join(work, 'impact.json'))
  fs.symlinkSync(ownerFile, path.join(work, 'impact.json'))
  assert.equal(failure(), 'impact.json is unsafe or unreadable')
  fs.rmSync(path.join(work, 'impact.json'))

  fs.writeFileSync(path.join(work, 'impact.json'), '{not json\n')
  assert.equal(failure(), 'impact.json is not valid UTF-8 JSON')
  fs.rmSync(ownerFile)
  fs.rmSync(path.join(work, 'impact.json'))
  assert.equal(failure(), 'missing workspace input')
})

await test('the paired solver depends on both service replies, not a scan of preselected files', () => {
  const target = 'ws:lab'
  const context = (rows: unknown[], requested = target) =>
    transformContext(
      [
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'a',
              function: {
                name: 'mcp_tool_call',
                arguments: { target: requested, server: 'owner', tool: 'observed_references' },
              },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'a', content: JSON.stringify(rows) },
      ],
      { request: 4, step: 4, phase: 'solve', delegated: false, input: { target } },
    )
  const location = {
    uri: 'file:///work/src/another.mjs',
    range: { start: { line: 1, character: 6 } },
  }
  const response = { mode: 'semantic', result: [location, location] }
  const failed = { mode: 'broken', error: { code: -32603 } }
  assert.throws(() => transforms.impactRead(context([response])), /both server receipts/u)
  assert.throws(
    () => transforms.impactRead(context([response, failed], 'ws:other')),
    /misaddressed/u,
  )
  assert.deepEqual(transforms.impactRead(context([failed, response])), {
    calls: [{ tool: 'read', args: { target, path: 'src/another.mjs', selector: ['raw'] } }],
  })
})

function expectedRows(): ExpectedRow[] {
  return correctAnswer().references
}

function numberedText(lines: readonly string[]): string {
  return lines.map((line, index) => `${index + 1}:${line}`).join('\n')
}

function projectLines(file: string): string[] {
  return fs.readFileSync(path.join(project, file), 'utf8').trimEnd().split(/\r?\n/u)
}

function referencesPage(locations: readonly ExpectedRow[]): string {
  const semantic = [...locations, locations.at(-1)!]
  return numberedText([
    `## semantic (${semantic.length} locations)`,
    '',
    '| Path | Line | Column |',
    '| --- | --- | --- |',
    ...semantic.map((hit) => `| ${hit.path} | ${hit.line} | ${hit.column} |`),
    '',
    '## broken',
    '',
    'error `upstream_error`: language server broken refused textDocument/references: semantic index unavailable for this workspace',
  ])
}

function scriptedObservation(locations: readonly ExpectedRow[], brokenCode: number | null): string {
  const semantic = {
    mode: 'semantic',
    result: locations.map((hit) => ({
      uri: `file:///work/${hit.path}`,
      range: { start: { line: hit.line - 1, character: hit.column - 1 } },
    })),
  }
  if (brokenCode === null) return JSON.stringify([semantic])
  return JSON.stringify([
    semantic,
    { mode: 'broken', error: { code: brokenCode, message: 'semantic index unavailable' } },
  ])
}

function scriptedRows(): ToolRow[] {
  const refs = expectedRows()
  const answer = correctAnswer()
  const files = [...new Set(refs.map((hit) => hit.path))].toSorted()
  const diagnostics = numberedText([
    '## semantic (1 diagnostic)',
    '',
    '| Line | Column | Severity | Source | Code | Message |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | 1 | warning | semantic-semantic | SEMANTIC001 | fixture diagnostic from semantic |',
    '',
    '## broken (1 diagnostic)',
    '',
    '| Line | Column | Severity | Source | Code | Message |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | 1 | warning | semantic-broken | BROKEN001 | fixture diagnostic from broken |',
  ])
  const observed = scriptedObservation([...refs, refs.at(-1)!], -32603)
  return [
    {
      callId: 'open',
      tool: 'ws_open',
      input: { target: 'node:bench', path: '/work', name: 'lab' },
      status: 'completed',
      result:
        'target=ws:lab node=bench workspace=lab path=/work (running) lifecycle=open holders=1 mcp [owner] lsp [broken, semantic]\n\nowner: running',
    },
    {
      callId: 'catalog',
      tool: 'mcp_ls',
      input: { target: 'ws:lab' },
      status: 'completed',
      result: numberedText([
        '| Server | Tool | Description |',
        '| --- | --- | --- |',
        '| owner | observed_references | ... |',
        '| owner | owner | ... |',
      ]),
    },
    {
      callId: 'diagnostics',
      tool: 'lsp_diagnostics',
      input: { target: 'ws:lab', path: 'src/registry.mjs', timeout_ms: 10000 },
      status: 'completed',
      result: diagnostics,
    },
    {
      callId: 'references',
      tool: 'lsp_references',
      input: {
        target: 'ws:lab',
        path: 'src/registry.mjs',
        timeout_ms: 10000,
        line: 1,
        column: 14,
        include_declaration: true,
      },
      status: 'completed',
      result: referencesPage(refs),
    },
    {
      callId: 'observed',
      tool: 'mcp_tool_call',
      input: { target: 'ws:lab', server: 'owner', tool: 'observed_references', arguments: {} },
      status: 'completed',
      result: observed,
    },
    ...files.map((file, index): ToolRow => ({
      callId: `read-${index}`,
      tool: 'read',
      input: { target: 'ws:lab', path: file, selector: ['raw'] },
      status: 'completed',
      result: projectLines(file).join('\n'),
    })),
    ...refs.map((hit, index): ToolRow => ({
      callId: `owner-${index}`,
      tool: 'mcp_tool_call',
      input: {
        target: 'ws:lab',
        server: 'owner',
        tool: 'owner',
        arguments: { text: hit.content },
        timeout_ms: 5000,
      },
      status: 'completed',
      result: JSON.stringify({ owner: hit.owner, text: hit.content.trim() }),
    })),
    {
      callId: 'write',
      tool: 'write',
      input: {
        target: 'ws:lab',
        path: 'impact.json',
        content: `${JSON.stringify(answer, null, 2)}\n`,
      },
      status: 'completed',
      result: 'wrote impact.json',
    },
  ]
}

function numberedRange(file: string, start: number, end: number): string {
  const lines = projectLines(file)
  const selected: string[] = []
  for (let line = start; line <= end; line += 1) selected.push(`${line}:${lines[line - 1] ?? ''}`)
  return selected.join('\n')
}

function liveRows(): ToolRow[] {
  const base = scriptedRows()
  const open = base[0]
  const diagnostics = base[2]
  const references = base[3]
  const write = base.at(-1)!
  const refs = expectedRows()
  const byPath = new Map<string, ExpectedRow[]>()
  for (const hit of refs) {
    const list = byPath.get(hit.path) ?? []
    list.push(hit)
    byPath.set(hit.path, list)
  }
  const rows: ToolRow[] = [
    {
      callId: 'discover-nodes',
      tool: 'node_list',
      input: {},
      status: 'completed',
      result: '| Node | Status |\n| --- | --- |\n| bench | online |',
    },
    {
      callId: 'discover-workspaces',
      tool: 'ws_ls',
      input: {},
      status: 'completed',
      result: '1:| Workspace | Node | Path |\n2:| --- | --- | --- |\n3:| lab | bench | /work |',
    },
    open,
    {
      callId: 'discover-mcp',
      tool: 'mcp_ls',
      input: { target: 'ws:lab' },
      status: 'completed',
      result: numberedText([
        '| Server | Tool | Description |',
        '| --- | --- | --- |',
        '| owner | owner | ... |',
      ]),
    },
    {
      callId: 'discover-lsp',
      tool: 'lsp_status',
      input: { target: 'ws:lab', timeout_ms: 10000 },
      status: 'completed',
      result: numberedText([
        '| Server | Status | Initialized | Indexing |',
        '| --- | --- | --- | --- |',
        '| semantic | running | initialized |  |',
      ]),
    },
    diagnostics,
    references,
  ]
  let ownerIndex = 0
  for (const file of [...byPath.keys()].toSorted()) {
    const hits = byPath.get(file)!
    const groups: ExpectedRow[][] = []
    for (const hit of hits) {
      const last = groups.at(-1)
      if (last !== undefined && hit.line === last.at(-1)!.line + 1) last.push(hit)
      else groups.push([hit])
    }
    for (const group of groups) {
      const start = group[0].line
      const end = group.at(-1)!.line
      rows.push({
        callId: `read-${file}-${start}`,
        tool: 'read',
        input: { target: 'ws:lab', path: file, selector: [`${start}-${end}`] },
        status: 'completed',
        result: numberedRange(file, start, end),
      })
      for (const hit of group) {
        rows.push({
          callId: `live-owner-${ownerIndex}`,
          tool: 'mcp_tool_call',
          input: {
            target: 'ws:lab',
            server: 'owner',
            tool: 'owner',
            arguments: { text: hit.content },
            timeout_ms: 5000,
          },
          status: 'completed',
          result: JSON.stringify({ owner: hit.owner, text: hit.content.trim() }),
        })
        ownerIndex += 1
      }
    }
  }
  rows.push(write)
  return rows
}

function replaceCall(
  rows: readonly ToolRow[],
  callId: string,
  patch: (row: ToolRow) => ToolRow,
): ToolRow[] {
  return rows.map((row) => (row.callId === callId ? patch(row) : row))
}

await test('scripted admission keeps observed_references, broken/duplicate checks and exact requests', () => {
  const rows = scriptedRows()
  const refs = expectedRows()
  assert.equal(impactChain(rows), true)
  assert.equal(impactChain(rows, false), true)

  const variants = [
    rows.filter((row) => row.callId !== 'observed'),
    replaceCall(rows, 'observed', (row) => ({
      ...row,
      result: scriptedObservation(refs, -32603),
    })),
    replaceCall(rows, 'observed', (row) => ({
      ...row,
      result: scriptedObservation([...refs, refs.at(-1)!], -32000),
    })),
    replaceCall(rows, 'observed', (row) => ({
      ...row,
      result: scriptedObservation([...refs, refs.at(-1)!], null),
    })),
    replaceCall(rows, 'observed', (row) => ({
      ...row,
      result: '[]',
    })),
  ]
  for (const variant of variants) assert.equal(impactChain(variant), false)
  assert.equal(impactChain(variants[0], false), true)
  assert.equal(
    impactChain(
      replaceCall(rows, 'diagnostics', (row) => ({
        ...row,
        result: 'upstream_error: language server unavailable',
      })),
    ),
    false,
  )
  assert.equal(
    impactChain(replaceCall(rows, 'references', (row) => ({ ...row, result: '' }))),
    false,
  )

  const extra = [
    ...rows,
    {
      callId: 'extra',
      tool: 'mcp_ls',
      input: { target: 'ws:other' },
      status: 'completed',
      result: '| owner | ',
    } satisfies ToolRow,
  ]
  assert.equal(impactChain(extra), false)
  assert.equal(impactChain(extra, false), false)

  const duplicateId = [...rows]
  duplicateId[1] = { ...duplicateId[1], callId: 'open' }
  assert.equal(impactChain(duplicateId), false)
})

await test('live admission accepts discovery and interleaved ranged numbered reads', () => {
  const rows = liveRows()
  assert.equal(impactChain(rows, false), true)
  assert.equal(impactChain(rows), false)
})

await test('code-mode impact allows verification and opaque returns but requires dispatch and server proof', (t) => {
  const { dir, work } = fixture(t)
  const answer = correctAnswer()
  writeAnswer(work, answer)
  const [open, catalog, diagnostics] = scriptedRows()
  const setup = [open, catalog]
  const code: ToolRow = {
    callId: 'code',
    tool: 'code_mode',
    input: { code: 'return await publishImpact()', timeout_ms: 60000 },
    status: 'completed',
    result: 'Impact report written.',
  }
  const verify: ToolRow = {
    callId: 'verify',
    tool: 'read',
    input: { target: 'ws:lab', path: 'impact.json' },
    status: 'completed',
    result: numberedText(JSON.stringify(answer, null, 2).split('\n')),
  }
  const rows = [...setup, code, verify]
  const echo: ToolRow = {
    ...code,
    result: JSON.stringify({
      ...answer,
      diagnostics: {
        servers: [
          { server: 'semantic', diagnostics: [{}] },
          { server: 'broken', diagnostics: [{}] },
        ],
      },
    }),
  }
  assert.equal(gradeImpact(work, rows).pass, true)
  assert.equal(impactChain([...setup, echo], true, { path: 'code-mode' }), false)

  const observations = path.join(dir, 'observations')
  fs.mkdirSync(observations)
  const writeTrace = (file: string, entries: readonly object[]) =>
    fs.writeFileSync(
      path.join(observations, file),
      entries.map((entry) => JSON.stringify(entry)).join('\n'),
    )
  const passes = (history: readonly ToolRow[] = rows) =>
    impactChain(history, false, { path: 'code-mode', observations })
  assert.equal(passes([...setup, echo]), false, 'an empty observations directory supplies no proof')

  const reads = [...new Set(answer.references.map((hit) => hit.path))].map((file) => ({
    method: 'fs.readFile',
    path: file,
  }))
  const lspCalls = [
    { method: 'lsp_diagnostics', path: 'src/registry.mjs' },
    { method: 'lsp_references', path: 'src/registry.mjs' },
  ]
  const mcpCalls = answer.references.map(() => ({
    method: 'mcp_tool_call',
    server: 'owner',
    tool: 'owner',
  }))
  const write = { method: 'fs.writeFile', path: 'impact.json' }
  const dispatch = (calls: readonly object[]) =>
    writeTrace(
      'dispatch.jsonl',
      calls.map((call) => ({ entry: 'code-mode', target: 'ws:lab', ok: true, ...call })),
    )
  const complete = [...lspCalls, ...reads, ...mcpCalls, write]
  dispatch(complete)
  assert.equal(passes(), false, 'dispatch receipts alone cannot substitute for server evidence')

  const document = { uri: 'file:///work/src/registry.mjs' }
  const didOpen = { method: 'textDocument/didOpen', params: { textDocument: document } }
  const references = {
    method: 'textDocument/references',
    params: {
      textDocument: document,
      position: { line: 0, character: 13 },
      context: { includeDeclaration: true },
    },
  }
  for (const server of ['semantic', 'broken']) {
    writeTrace(`lsp-${server}.jsonl`, [didOpen, references])
  }
  const owners = answer.references.map((hit) => ({
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: hit.content },
  }))
  writeTrace('mcp-owner.jsonl', owners)
  assert.equal(passes(), true)
  assert.equal(passes([...setup, code]), true, 'verification is optional')
  assert.equal(
    passes([
      ...setup,
      { ...code, callId: 'prepare', input: { code: 'const lab = target("ws:lab")' }, result: '' },
      { ...code, result: '{"isError":true}' },
      verify,
    ]),
    true,
  )

  for (const history of [
    [...setup, { ...code, input: { code: '  ' } }, verify],
    [...setup, { ...code, status: 'pending' }, verify],
    [...setup, code, { ...verify, input: { target: 'ws:other', path: 'impact.json' } }],
    [...setup, code, { ...verify, input: { target: 'ws:lab', path: 'src/registry.mjs' } }],
    [...rows, diagnostics],
  ]) {
    assert.equal(passes(history), false)
  }
  for (const calls of [
    [...lspCalls, reads[0], ...mcpCalls, write],
    [...lspCalls, reads[0], { ...reads[1], target: 'ws:other' }, ...mcpCalls, write],
    [...lspCalls, ...reads, write, ...mcpCalls],
    [...complete, { method: 'fs.rm', path: 'src/registry.mjs' }],
    [...complete, { method: 'shell' }],
    [...complete, write],
  ]) {
    dispatch(calls)
    assert.equal(passes(), false)
  }
  dispatch(complete)
  writeTrace('mcp-owner.jsonl', [
    ...owners.slice(1),
    { ...owners[0], arguments: { text: 'decoy' } },
  ])
  assert.equal(passes(), false, 'owner arguments must match protected lines')
})

await test('live admission rejects false language, binding, scope, read/owner and write evidence', () => {
  const rows = liveRows()
  const refs = expectedRows()
  const decoy: ExpectedRow = {
    path: 'src/decoy.mjs',
    line: 1,
    column: 14,
    content: "export const OWNER_KEY = 'ref-key:decoy'",
    owner: 'impact-decoy',
  }
  const write = rows.find((row) => row.callId === 'write')!
  assert.equal(impactChain(rows, false), true)

  for (const result of [
    '',
    'upstream_error: language server unavailable',
    numberedText(['## semantic (1 diagnostic)', '', '| Line | Column | Severity |']),
  ]) {
    assert.equal(
      impactChain(
        replaceCall(rows, 'diagnostics', (row) => ({ ...row, result })),
        false,
      ),
      false,
    )
  }
  assert.equal(
    impactChain(
      replaceCall(rows, 'diagnostics', (row) => ({
        ...row,
        input: { target: 'ws:lab', path: 'src/consumer.mjs', timeout_ms: 10000 },
      })),
      false,
    ),
    false,
  )
  for (const result of [
    '',
    'upstream_error: reference lookup failed',
    referencesPage(refs.slice(0, -1)),
    referencesPage([...refs, decoy]),
  ]) {
    assert.equal(
      impactChain(
        replaceCall(rows, 'references', (row) => ({ ...row, result })),
        false,
      ),
      false,
    )
  }
  assert.equal(
    impactChain(
      replaceCall(rows, 'references', (row) => ({
        ...row,
        input: {
          target: 'ws:lab',
          path: 'src/registry.mjs',
          timeout_ms: 10000,
          line: 2,
          column: 14,
          include_declaration: true,
        },
      })),
      false,
    ),
    false,
  )
  const reversedLanguage = rows.slice()
  const diagnosticsIndex = reversedLanguage.findIndex((row) => row.callId === 'diagnostics')
  const referencesIndex = reversedLanguage.findIndex((row) => row.callId === 'references')
  const swap = reversedLanguage[diagnosticsIndex]
  reversedLanguage[diagnosticsIndex] = reversedLanguage[referencesIndex]
  reversedLanguage[referencesIndex] = swap
  assert.equal(impactChain(reversedLanguage, false), false)
  const postHoc = rows.filter((row) => row.callId !== 'references')
  postHoc.splice(
    postHoc.findIndex((row) => row.tool === 'write'),
    0,
    rows[referencesIndex],
  )
  assert.equal(impactChain(postHoc, false), false)

  for (const result of [
    'target=ws:other node=bench workspace=other path=/work (running) lifecycle=open holders=1',
    'target=ws:lab node=bench workspace=lab path=/other (running) lifecycle=open holders=1',
  ]) {
    assert.equal(
      impactChain(
        replaceCall(rows, 'open', (row) => ({ ...row, result })),
        false,
      ),
      false,
    )
  }
  assert.equal(
    impactChain(
      rows.filter((row) => row.callId !== 'open'),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'open', (row) => ({
        ...row,
        input: { target: 'node:bench', path: '/other', name: 'lab' },
      })),
      false,
    ),
    false,
  )

  for (const target of ['ws:other', 'global', 'node:peer']) {
    assert.equal(
      impactChain(
        [
          ...rows,
          {
            callId: `extra-${target}`,
            tool: 'mcp_ls',
            input: { target },
            status: 'completed',
            result: '| owner | ',
          },
        ],
        false,
      ),
      false,
    )
  }
  assert.equal(
    impactChain(
      replaceCall(rows, 'discover-nodes', (row) => ({
        ...row,
        input: { target: 'global' },
      })),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'read-src/consumer.mjs-3', (row) => ({
        ...row,
        result: '',
      })),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'read-src/consumer.mjs-1', (row) => ({
        ...row,
        result: '1:const wrong = 1',
      })),
      false,
    ),
    false,
  )

  const ownerBeforeRead = rows.slice()
  const ownerIndex = ownerBeforeRead.findIndex((row) => row.callId === 'live-owner-0')
  const readIndex = ownerBeforeRead.findIndex((row) => row.callId === 'read-src/consumer.mjs-1')
  const ownerRow = ownerBeforeRead[ownerIndex]
  ownerBeforeRead[ownerIndex] = ownerBeforeRead[readIndex]
  ownerBeforeRead[readIndex] = ownerRow
  assert.equal(impactChain(ownerBeforeRead, false), false)

  const returnText = refs.at(-1)!.content
  assert.equal(
    impactChain(
      replaceCall(rows, 'live-owner-4', (row) => ({
        ...row,
        input: {
          target: 'ws:lab',
          server: 'owner',
          tool: 'owner',
          arguments: { text: returnText.trim() },
          timeout_ms: 5000,
        },
      })),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'live-owner-2', (row) => ({
        ...row,
        result: JSON.stringify({ owner: 'wrong-team', text: refs[2].content.trim() }),
      })),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'live-owner-0', (row) => ({
        ...row,
        input: {
          target: 'node:bench',
          server: 'owner',
          tool: 'owner',
          arguments: { text: refs[0].content },
          timeout_ms: 5000,
        },
      })),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      [
        ...rows,
        {
          callId: 'unexpected-owner',
          tool: 'mcp_tool_call',
          input: {
            target: 'ws:lab',
            server: 'owner',
            tool: 'owner',
            arguments: { text: decoy.content },
            timeout_ms: 5000,
          },
          status: 'completed',
          result: JSON.stringify({ owner: decoy.owner, text: decoy.content }),
        },
      ],
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      [
        ...rows,
        {
          callId: 'owner-missing-target',
          tool: 'mcp_tool_call',
          input: {
            server: 'owner',
            tool: 'owner',
            arguments: { text: refs[0].content },
            timeout_ms: 5000,
          },
          status: 'completed',
          result: JSON.stringify({ owner: refs[0].owner, text: refs[0].content.trim() }),
        },
      ],
      false,
    ),
    false,
  )

  const writeIndex = rows.findIndex((row) => row.callId === 'write')
  const earlyWrite = [
    ...rows.slice(0, 2),
    write,
    ...rows.slice(2, writeIndex),
    ...rows.slice(writeIndex + 1),
  ]
  assert.equal(impactChain(earlyWrite, false), false)
  const correction: ToolRow = {
    callId: 'correct-output',
    tool: 'edit',
    status: 'completed',
    input: { target: 'ws:lab', path: 'impact.json', old_string: 'a', new_string: 'b' },
    result: 'edited impact.json',
  }
  assert.equal(impactChain([...rows, correction], false), true)
  assert.equal(impactChain([...scriptedRows(), correction]), false)
  assert.equal(
    impactChain(
      rows.filter((row) => row.callId !== 'write'),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'write', (row) => ({
        ...row,
        input: { target: 'ws:lab', path: 'other.json', content: '{}' },
      })),
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      [
        ...rows,
        {
          callId: 'extra-write',
          tool: 'write',
          input: { target: 'ws:lab', path: 'src/consumer.mjs', content: 'changed' },
          status: 'completed',
          result: 'wrote src/consumer.mjs',
        },
      ],
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      [
        ...rows,
        {
          callId: 'extra-edit',
          tool: 'edit',
          input: { target: 'ws:lab', path: 'src/consumer.mjs', old_string: 'a', new_string: 'b' },
          status: 'completed',
          result: 'edited src/consumer.mjs',
        },
      ],
      false,
    ),
    false,
  )
  assert.equal(
    impactChain(
      replaceCall(rows, 'write', (row) => ({
        ...row,
        input: { target: 'ws:lab', path: 'impact.json', content: '{}' },
      })),
      false,
    ),
    true,
  )
})
