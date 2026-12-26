import { expect, it } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'

import { startPlugin } from '../support/plugin.js'

it('installs the writer surface for an existing root when a waiting standalone mode gets its host', async () => {
  expect(getGrimoireHost()).toBeUndefined()
  const rootId = 'existing-root'
  const host = await startPlugin({ trusted: [], agents: [rootId], modeBeforeHost: true })
  try {
    expect(host.tool(rootId, 'retain')?.name).toBe('retain')
  } finally {
    await host.close()
  }
})
