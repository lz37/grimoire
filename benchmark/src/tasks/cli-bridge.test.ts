import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { cliBridgeChain } from './cli-bridge.ts'
import { dispatchStats, semanticDispatchProof } from './dispatch-evidence.ts'
import { expectedReferences } from './impact.ts'
import { impactServerProof } from './server-evidence.ts'

import type { ToolRow } from 'e2e/harness/events'

const open: ToolRow = {
  callId: 'open',
  tool: 'ws_open',
  input: { target: 'node:bench', path: '/work', name: 'lab' },
  status: 'completed',
  result:
    'target=ws:lab node=bench workspace=lab path=/work (running) lifecycle=open holders=1 mcp [owner] lsp [broken, semantic]',
}

const catalog: ToolRow = {
  callId: 'catalog',
  tool: 'mcp_ls',
  input: { target: 'ws:lab' },
  status: 'completed',
  result: '| owner | owner | ... |',
}

const shell: ToolRow = {
  callId: 'shell',
  tool: 'shell',
  input: {
    target: 'ws:lab',
    workdir: '.',
    command:
      'targetcall lsp diagnostics && targetcall lsp references && targetcall mcp ws owner owner',
    timeout_ms: 30000,
  },
  status: 'completed',
  result: '[exit 0]\n',
}

function observations(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-cli-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const refs = expectedReferences()
  for (const server of ['semantic', 'broken']) {
    const lines = [
      {
        fixture: server,
        method: 'textDocument/didOpen',
        params: { textDocument: { uri: 'file:///work/src/registry.mjs' } },
      },
      {
        fixture: server,
        method: 'textDocument/references',
        params: {
          textDocument: { uri: 'file:///work/src/registry.mjs' },
          position: { line: 0, character: 13 },
          context: { includeDeclaration: true },
        },
      },
    ]
    fs.writeFileSync(
      path.join(dir, `lsp-${server}.jsonl`),
      lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
    )
  }
  const mcp = refs.map((ref) => ({
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: ref.content },
  }))
  fs.writeFileSync(
    path.join(dir, 'mcp-owner.jsonl'),
    mcp.map((line) => JSON.stringify(line)).join('\n') + '\n',
  )
  return { dir, refs }
}

await test('CLI bridge admission requires the shell command and server RPC proof', (t) => {
  const { dir, refs } = observations(t)
  assert.equal(impactServerProof(dir, refs), true)
  const rows = [open, catalog, shell]
  // Server requests via a direct fixture socket, even with 'targetcall' in the command, aren't bridge calls.
  assert.equal(cliBridgeChain(rows, 'bridge', dir), false)
  fs.writeFileSync(
    path.join(dir, 'dispatch.jsonl'),
    [
      { method: 'lsp_diagnostics' },
      { method: 'lsp_references', partial: true },
      ...refs.map(() => ({ method: 'mcp_tool_call', server: 'owner', tool: 'owner' })),
    ]
      .map((event) => JSON.stringify({ ...event, target: 'ws:lab', ok: true, entry: 'bridge' }))
      .join('\n'),
  )
  assert.equal(cliBridgeChain(rows, 'bridge', dir), true)
  const commandFor = (entry: string): ToolRow => ({
    ...shell,
    input: {
      target: 'ws:lab',
      workdir: '.',
      command: `${entry} lsp diagnostics && ${entry} lsp references && ${entry} mcp ws owner owner`,
      timeout_ms: 30000,
    },
  })
  for (const entry of ['__targetcall', 'tgtcl', '"$TARGETCALL_BIN"']) {
    assert.equal(cliBridgeChain([open, catalog, commandFor(entry)], 'bridge', dir), true)
  }
  // Frozen baseline artifacts still used the old spelling; scoring preserves them.
  for (const entry of ['toolcall', '"$TOOLCALL_BIN"']) {
    assert.equal(cliBridgeChain([open, catalog, commandFor(entry)], 'bridge', dir), true)
  }
  assert.equal(dispatchStats(dir, 'bridge')?.partialCalls, 1)
  assert.equal(cliBridgeChain([...rows, { ...shell, callId: 'replay' }], 'bridge', dir), false)
  assert.equal(cliBridgeChain(rows, 'direct', dir), false)
  assert.equal(cliBridgeChain(rows, 'bridge', undefined), false)

  const noBridge: ToolRow = {
    callId: 'shell',
    tool: 'shell',
    input: {
      target: 'ws:lab',
      workdir: '.',
      command: 'node scan.mjs',
      timeout_ms: 30000,
    },
    status: 'completed',
    result: '[exit 0]\n',
  }
  assert.equal(cliBridgeChain([open, catalog, noBridge], 'bridge', dir), false)
  const failed: ToolRow = { ...shell, result: '[exit 1]\n' }
  assert.equal(cliBridgeChain([open, catalog, failed], 'bridge', dir), false)

  const missingBroken = path.join(dir, 'lsp-broken.jsonl')
  fs.rmSync(missingBroken)
  assert.equal(impactServerProof(dir, refs), false)
  assert.equal(cliBridgeChain(rows, 'bridge', dir), false)
})

await test('semantic dispatch rejects duplicate or unconfirmed publication despite correct owners', (t) => {
  const { dir, refs } = observations(t)
  for (const entry of ['direct', 'code-mode'] as const) {
    const receipts = [
      { method: 'lsp_diagnostics' },
      { method: 'lsp_references' },
      ...[...new Set(refs.map((hit) => hit.path))].map((file) => ({
        method: entry === 'direct' ? 'read' : 'fs.readFile',
        path: file,
      })),
      ...refs.map(() => ({ method: 'mcp_tool_call', server: 'owner', tool: 'owner' })),
    ]
    const publish = { method: entry === 'direct' ? 'write' : 'fs.writeFile', path: 'impact.json' }
    const accepted = (...writes: (typeof publish & { ok?: boolean })[]) => {
      fs.writeFileSync(
        path.join(dir, 'dispatch.jsonl'),
        [...receipts, ...writes]
          .map((event) => JSON.stringify({ entry, target: 'ws:lab', ok: true, ...event }))
          .join('\n'),
      )
      return semanticDispatchProof(dir, entry, refs)
    }
    assert.equal(accepted(publish), true)
    assert.equal(accepted(publish, publish), false)
    assert.equal(accepted({ ...publish, ok: false }), false)
    assert.equal(accepted({ ...publish, path: 'other.json' }), false)
  }
})

await test('server proof rejects an extra or missing owner call and a wrong position', (t) => {
  const { dir, refs } = observations(t)
  const mcpFile = path.join(dir, 'mcp-owner.jsonl')
  const original = fs.readFileSync(mcpFile, 'utf8')
  const extra = refs.map((ref) => ({
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: ref.content },
  }))
  extra.push({
    method: 'tools/call',
    tool: 'owner',
    arguments: { text: 'decoy line' },
  })
  fs.writeFileSync(mcpFile, extra.map((line) => JSON.stringify(line)).join('\n') + '\n')
  assert.equal(impactServerProof(dir, refs), false)
  const lines = original.trimEnd().split('\n')
  lines[1] = lines[0]
  fs.writeFileSync(mcpFile, lines.join('\n'))
  assert.equal(impactServerProof(dir, refs), false)
  fs.writeFileSync(mcpFile, original)
  assert.equal(impactServerProof(dir, refs), true)

  const semanticFile = path.join(dir, 'lsp-semantic.jsonl')
  const semantic = fs.readFileSync(semanticFile, 'utf8')
  fs.writeFileSync(semanticFile, semantic + semantic)
  assert.equal(impactServerProof(dir, refs), false)
  fs.writeFileSync(semanticFile, semantic.replace('"character":13', '"character":12'))
  assert.equal(impactServerProof(dir, refs), false)
})
