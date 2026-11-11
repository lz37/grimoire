import { describe, expect, it } from 'vitest'

import { MemoryAnchorStore } from '#arcanist/domain/anchor'
import { anchorTool } from '#arcanist/tools/anchor'

import { makeContext } from '../support/context.js'

describe('anchor tool', () => {
  it('replaces the whole default set', async () => {
    const anchors = new MemoryAnchorStore()
    const ctx = makeContext({ anchors })

    await anchorTool.execute({ node: 'dev', workspace: 'proj' }, ctx)
    await anchorTool.execute({ node: 'other' }, ctx)

    expect(anchors.get('agent')).toEqual({ node: 'other' })
  })

  it('sets another agent by id without touching the caller', async () => {
    const anchors = new MemoryAnchorStore()
    const ctx = makeContext({ anchors })

    await anchorTool.execute({ agent: 'child', node: 'dev' }, ctx)

    expect(anchors.get('child')).toEqual({ node: 'dev' })
    expect(anchors.get('agent')).toEqual({})
  })
})
