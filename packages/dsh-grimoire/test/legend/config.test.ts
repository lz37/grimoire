import { expect, it } from 'vitest'

import { Config } from '#dsh-grimoire/index'

it('rejects stale or misplaced memory keys when parsing the host config', () => {
  expect(() => Config({ memory: { enabled: false, removedProvider: { url: 'unused' } } })).toThrow(
    /memory\.removedProvider.*unrecognized key/u,
  )
  expect(() => Config({ memory: { url: 'unused' } })).toThrow(/memory\.url.*unrecognized key/u)
  expect(() =>
    Config({
      memory: { projects: [{ node: 'build', path: '/work', project: 'atlas', scope: 'global' }] },
    }),
  ).toThrow(/memory\.projects\.scope.*unrecognized key/u)
})
