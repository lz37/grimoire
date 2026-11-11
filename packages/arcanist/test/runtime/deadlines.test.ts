import { describe, expect, it } from 'vitest'

import { DEADLINE_BY_METHOD, DEFAULT_DEADLINE_MS, deadlineFor } from '#arcanist/runtime/deadlines'

describe('deadlineFor', () => {
  it('uses the method table and the small-request default', () => {
    expect(deadlineFor('fs.read')).toBe(30_000)
    expect(deadlineFor('shell.run')).toBe(605_000)
    expect(deadlineFor('workspace.list')).toBe(10_000)
    expect(deadlineFor('unknown.method')).toBe(DEFAULT_DEADLINE_MS)
  })

  it('lets a deployment override the table and a caller override both', () => {
    expect(deadlineFor('fs.read', { 'fs.read': 1_000 })).toBe(1_000)
    expect(deadlineFor('fs.read', { 'fs.read': 1_000 }, 250)).toBe(250)
    expect(deadlineFor('unknown.method', undefined, 7)).toBe(7)
    expect(DEADLINE_BY_METHOD['mcp.call']).toBe(120_000)
  })
})
