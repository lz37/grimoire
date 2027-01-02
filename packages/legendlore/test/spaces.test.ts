import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { normalizeGitRemote, projectSpace } from '#legendlore/common/spaces'

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Fixed tuples shared with the Rust conformance test.
const cases = JSON.parse(
  readFileSync(new URL('../../../conformance/memory-projects.json', import.meta.url), 'utf8'),
) as { remotes: [string, string | null][]; paths: [string, string, string][] }

describe('project identity across workspace and standalone callers', () => {
  it.each(cases.remotes)('normalizes %s consistently with weaved', (raw, expected) => {
    const remote = normalizeGitRemote(raw)
    expect(remote).toBe(expected ?? undefined)
    if (expected !== null) {
      expect(projectSpace('dev', '/home/user/app', remote)).toBe(`project:/${expected}`)
      expect(projectSpace('desk', 'D:/app', remote)).toBe(`project:/${expected}`)
    }
  })

  it.each(cases.paths)('binds %s / %s without an upstream', (node, root, expected) => {
    expect(projectSpace(node, root)).toBe(expected)
  })
})
