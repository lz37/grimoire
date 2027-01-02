import { defineConfig } from 'oxlint'

import type { DummyRuleMap } from 'oxlint'

/**
 * One pattern object per rule, referenced by every override that needs it.
 *
 * Oxlint resolves one matching override per file for a given rule: the last
 * matching override decides, it does not merge patterns. That is why a plane
 * override has to restate the package-wide patterns instead of relying on the
 * package-wide override below it — and why they are written once here.
 */
interface Pattern {
  regex: string
  message: string
}

/** The plugin names one module through `#dsh-grimoire/*`; a suffix resolves stale `lib`. */
const noRelativeJsSuffix: Pattern = {
  regex: '^\\.{1,2}/.*\\.js$',
  message:
    'Use #dsh-grimoire/* without a suffix so the editor resolves src/*.ts instead of stale lib/*.js.',
}

/** SigilHub owns the one WebSocketServer; nothing in the plugin opens a socket. */
const noOwnSocket: Pattern = {
  regex: '^ws$',
  message:
    'The dsh plugin never opens a socket; SigilHub owns the one WebSocketServer. Use the hub through #dsh-grimoire/contract.',
}

/** The agent plane reaches the process-wide surface only through the contract. */
const noHostInternals: Pattern = {
  regex: '^#dsh-grimoire/host(?:/|$)',
  message:
    'mode is the preset plane; reach the process-wide surface through #dsh-grimoire/contract (grimoireHost), not host internals.',
}

/** The process plane must not depend on a preset. */
const noModeInternals: Pattern = {
  regex: '^#dsh-grimoire/mode(?:/|$)',
  message:
    'host is the process plane; it must not import the preset plane. Publish through #dsh-grimoire/contract instead.',
}

const noMemoryInternals: Pattern = {
  regex: '^#legendlore(?:/|$)|^legendlore/|^@vectorize-io/|^\\.{1,2}/(?:\\.\\./)*legendlore/',
  message:
    'Memory providers are private to LegendLore. Consume the public service through Arcanist.',
}

/** Every file of the dsh plugin, planes and entries alike. */
const noPackageWide: readonly Pattern[] = [
  noRelativeJsSuffix,
  noOwnSocket,
  noMemoryInternals,
  {
    regex: '^#arcanist/|^arcanist/|^\\.{1,2}/(?:\\.\\./)*arcanist/',
    message: 'Use the public Arcanist ports and policies, not its internal modules.',
  },
  { regex: '^legendlore$', message: 'dsh adapts host events; Arcanist owns the memory service.' },
]

/**
 * Keep the protocol, domain core and command catalog independent of dsh.
 */
const noDshDependency = (owner: string): Pattern[] => [
  {
    regex: '^@deepseek-ai/',
    message: `${owner} must stay independent of dsh; put the adapter in dsh-grimoire.`,
  },
  {
    regex: '^(?:#?|\\.{1,2}/(?:\\.\\./)*)dsh-',
    message: `${owner} must stay independent of dsh; put the adapter in dsh-grimoire.`,
  },
  {
    regex: '^cordis$',
    message: `${owner} must stay independent of cordis; put the adapter in dsh-grimoire.`,
  },
]

const restrict = (...patterns: Pattern[]): DummyRuleMap['no-restricted-imports'] => [
  'error',
  { patterns },
]

export default defineConfig({
  categories: {
    correctness: 'error',
    suspicious: 'warn',
    perf: 'warn',
    pedantic: 'off',
    style: 'off',
  },
  options: {
    typeAware: true,
    typeCheck: true,
    reportUnusedDisableDirectives: 'warn',
  },
  ignorePatterns: ['**/lib/**', '**/node_modules/**', 'packages/omp-legendlore/examples/retag.mjs'],
  jsPlugins: [{ name: 'deps', specifier: '@omnicajs/eslint-plugin-dependencies' }],
  rules: {
    'deps/separate-type-imports': 'error',
    'typescript/no-floating-promises': 'error',
    'typescript/no-unsafe-assignment': 'warn',
    'typescript/consistent-type-imports': 'warn',
    // A spread already owns its array. Keep warning on in-place sorts of shared inputs.
    'unicorn/no-array-sort': ['warn', { allowAfterSpread: true }],
  },
  overrides: [
    {
      // These standalone JS programs have no checked parameter or host types. Implicit
      // any there is not an assignment across a TypeScript boundary. Keep promise
      // ownership and all other rules enabled, including in benchmark projects.
      files: [
        'scripts/{ci,portable}/**/*.mjs',
        'benchmark/questions/repair/**/*.{js,mjs}',
        'e2e/fixtures/**/*.{js,mjs}',
        'e2e/src/semantic/fixtures/*.mjs',
        'packages/{dsh-scribe,sending}/test/fixtures/**/*.mjs',
      ],
      rules: { 'typescript/no-unsafe-assignment': 'off' },
    },
    {
      files: ['packages/{arcanist,dsh-grimoire,legendlore}/src/**/*.ts'],
      rules: { 'typescript/no-explicit-any': 'error' },
    },
    {
      // The domain core: no dsh, no cordis, nothing from above. The whole
      // package, because a test or a config that reaches dsh is the same
      // dependency as one in `src`.
      files: ['packages/arcanist/**/*.ts'],
      rules: {
        'no-restricted-imports': restrict(
          {
            regex: '^(?:#?|\\.{1,2}/(?:\\.\\./)*)magehand(?:/|$)',
            message: 'Command syntax belongs to MageHand, not Arcanist.',
          },
          noMemoryInternals,
          ...noDshDependency('arcanist'),
        ),
      },
    },
    {
      files: ['packages/legendlore/**/*.ts'],
      rules: {
        'no-restricted-imports': restrict(
          {
            regex:
              '^(?:#?|\\.{1,2}/(?:\\.\\./)*)(?:arcanist|sigil|magehand|schema-ts|dsh-grimoire|benchmark|e2e)(?:/|$)',
            message:
              'LegendLore is standalone. The caller supplies memory context, not its own runtime.',
          },
          ...noDshDependency('legendlore'),
        ),
      },
    },
    {
      files: ['packages/magehand/**/*.ts'],
      rules: {
        'no-restricted-imports': restrict(
          {
            regex: '^(?:arcanist|sigil|legendlore)(?:/|$)',
            message: 'MageHand takes a catalog and an invocation callback from the host.',
          },
          ...noDshDependency('magehand'),
        ),
      },
    },
    {
      // The protocol SDK sits below both the core and the command catalog.
      files: ['packages/sigil/**/*.ts'],
      rules: {
        'no-restricted-imports': restrict(
          {
            regex: '^(?:arcanist|magehand|legendlore)(?:/|$)',
            message:
              'sigil is the protocol SDK; arcanist and magehand sit above it. Keep shared types in sigil/protocol.gen.ts.',
          },
          ...noDshDependency('sigil'),
        ),
      },
    },
    {
      // Agent plane, including its `src/mode.ts` entry: the directory glob does
      // not reach a file that sits beside the directory.
      files: ['packages/dsh-grimoire/src/mode/**/*.ts', 'packages/dsh-grimoire/src/mode.ts'],
      rules: {
        'no-restricted-imports': restrict(...noPackageWide, noHostInternals),
      },
    },
    {
      // Host plane, including the `src/index.ts` entry that exports it.
      files: ['packages/dsh-grimoire/src/host/**/*.ts', 'packages/dsh-grimoire/src/index.ts'],
      rules: {
        'no-restricted-imports': restrict(...noPackageWide, noModeInternals),
      },
    },
    {
      // Everything else in the plugin. The two plane globs above carry the same
      // patterns, because oxlint applies exactly one override per file: without
      // this exclusion the plane overrides' direction rule would be the one lost.
      files: ['packages/dsh-grimoire/src/**/*.ts'],
      excludeFiles: [
        'packages/dsh-grimoire/src/mode/**',
        'packages/dsh-grimoire/src/host/**',
        'packages/dsh-grimoire/src/mode.ts',
        'packages/dsh-grimoire/src/index.ts',
      ],
      rules: {
        'no-restricted-imports': restrict(...noPackageWide),
      },
    },
    {
      // The semantic probe inspects typed tool output before rendering it for the model.
      files: ['e2e/src/semantic/**/*.ts'],
      rules: {
        'no-restricted-imports': restrict({
          regex:
            '^(?:arcanist|sigil)/|^(?:magehand|dsh-grimoire|legendlore)(?:/|$)|^@deepseek-ai/|^cordis$|^\\..*/packages/',
          message: 'Typed semantic probes use the public arcanist and sigil entry points only.',
        }),
      },
    },
    {
      // The other harnesses prove the product through processes and sockets.
      files: ['e2e/**/*.ts', 'benchmark/**/*.ts'],
      excludeFiles: ['e2e/src/semantic/**'],
      rules: {
        'no-restricted-imports': restrict({
          regex:
            '^(?:arcanist|magehand|sigil|dsh-grimoire|legendlore)(?:/|$)|^@deepseek-ai/|^cordis$|^\\..*/packages/',
          message:
            'Harnesses drive dsh and weaved as processes; reach the product through the wire, not an import.',
        }),
      },
    },
  ],
})
