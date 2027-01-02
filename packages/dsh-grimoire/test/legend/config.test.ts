import { expect, it } from 'vitest'

import { Config } from '#dsh-grimoire/index'

it('parses role-based automatic memory options with recall defaults', () => {
  const defaults = Config({ trusted: [] })
  expect(defaults.memory).toMatchObject({
    rootRecall: 'recall',
    childRecall: 'recall',
    mentalModels: false,
  })
  const selected = Config({
    trusted: [],
    memory: {
      rootRecall: 'reflect',
      childRecall: 'reflect',
      mentalModels: true,
    },
  })
  expect(selected.memory).toMatchObject({
    rootRecall: 'reflect',
    childRecall: 'reflect',
    mentalModels: true,
  })
})

it('rejects unknown automatic recall modes', () => {
  expect(() => Config({ trusted: [], memory: { rootRecall: 'auto' } })).toThrow(/rootRecall/u)
  expect(() => Config({ trusted: [], memory: { childRecall: 'mental_models' } })).toThrow(
    /childRecall/u,
  )
})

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
  expect(() =>
    Config({
      memory: {
        projects: [
          { node: 'build', path: '/work', project: 'atlas', remote: 'forge.example/Team/App' },
        ],
      },
    }),
  ).toThrow(/memory\.projects\.remote.*unrecognized key/u)
  expect(() =>
    Config({
      memory: {
        projects: [{ node: 'build', path: '/work', project: 'atlas', confirmation: 'old-pin' }],
      },
    }),
  ).toThrow(/memory\.projects\.confirmation.*unrecognized key/u)
})

it('accepts optional trusted project overrides without requiring mappings', () => {
  expect(Config({ trusted: [] }).memory.projects).toEqual([])
  const selected = Config({
    trusted: [],
    memory: { projects: [{ node: 'build', path: '/work', project: 'atlas' }] },
  })
  expect(selected.memory.projects).toEqual([{ node: 'build', path: '/work', project: 'atlas' }])
})
