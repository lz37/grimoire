import assert from 'node:assert/strict'
import test from 'node:test'

import { auditTools } from 'e2e/harness/metrics'

import { summarizeDefinitions } from './tool-audit.ts'

const schema = (properties: string[], required: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(properties.map((name) => [name, {}])),
  required,
})

const oldTools = [
  { name: 'read', input_schema: schema(['target', 'path', 'selector'], ['path']) },
  { name: 'result_read', input_schema: schema(['target', 'id', 'selector'], ['id']) },
  { name: 'result_ls', input_schema: schema(['target', 'selector'], []) },
  {
    name: 'shell',
    input_schema: schema(
      ['target', 'workdir', 'command', 'timeout'],
      ['workdir', 'command', 'timeout'],
    ),
  },
  { name: 'lsp_hover', input_schema: schema(['target', 'path', 'timeout'], ['path', 'timeout']) },
]

const newTools = [
  {
    type: 'function',
    function: {
      name: 'read',
      parameters: schema(['target', 'path', 'selector'], ['path']),
    },
  },
  {
    type: 'function',
    function: {
      name: 'shell',
      parameters: schema(['target', 'workdir', 'command', 'timeout_ms'], ['command']),
    },
  },
  {
    type: 'function',
    function: {
      name: 'lsp_hover',
      parameters: schema(['target', 'path', 'timeout_ms'], ['path']),
    },
  },
]

await test('tool audit distinguishes legacy result tools and default-safe required fields', () => {
  const old = auditTools(oldTools)
  assert.equal(old.audit.resultEntry, 'legacy')
  assert.equal(old.audit.legacyResultTools, true)
  assert.equal(old.audit.requiredTimeouts, 2)
  assert.equal(old.audit.readPathRequired, true)
  assert.equal(old.audit.readTargetProperty, true)
  assert.equal(old.audit.shellRequiresCommand, true)
  assert.equal(old.audit.shellRequiresWorkdir, true)
  assert.equal(old.audit.shellRequiresTimeout, true)
  assert.equal(old.audit.shellOnlyCommandRequired, false)
  const current = auditTools(newTools)
  assert.equal(current.audit.resultEntry, 'read')
  assert.equal(current.audit.readPresent, true)
  assert.equal(current.audit.legacyResultTools, false)
  assert.equal(current.audit.requiredTimeouts, 0)
  assert.equal(current.audit.readPathRequired, true)
  assert.equal(current.audit.readTargetProperty, true)
  assert.equal(current.audit.shellRequiresCommand, true)
  assert.equal(current.audit.shellRequiresWorkdir, false)
  assert.equal(current.audit.shellRequiresTimeout, false)
  assert.equal(current.audit.shellOnlyCommandRequired, true)
})

await test('definition summaries expose only public names, counts and the actual audit', () => {
  const current = auditTools(newTools)
  const summary = summarizeDefinitions(current.surface, current.audit)
  assert.equal(summary.known, true)
  assert.equal(summary.count, 3)
  assert.equal(summary.resultEntry, 'read')
  assert.deepEqual(summary.names, ['lsp_hover', 'read', 'shell'])
  assert.equal(summary.audit?.requiredTimeouts, 0)
  assert.equal(summary.reason, null)
  const malformed = auditTools([null, { name: 'broken' }, newTools[0]])
  assert.equal(malformed.audit.toolCount, 3)
  assert.equal(malformed.audit.invalidSchemas, 2)
  const missing = summarizeDefinitions(undefined, undefined)
  assert.equal(missing.known, false)
  assert.equal(missing.count, null)
  assert.equal(missing.reason, 'provider tool definitions were not captured')
})
