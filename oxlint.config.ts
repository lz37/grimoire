import { defineConfig } from 'oxlint'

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
    typeCheck: false,
  },
  ignorePatterns: ['**/lib/**', '**/node_modules/**'],
  rules: {
    'typescript/no-floating-promises': 'error',
    'typescript/no-unsafe-assignment': 'warn',
    'typescript/consistent-type-imports': 'warn',
  },
  overrides: [
    {
      files: ['packages/arcanist/src/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                regex: '^@deepseek-ai/',
                message: 'arcanist must stay independent of dsh; put the adapter in dsh-grimoire.',
              },
              {
                regex: '^dsh-',
                message: 'arcanist must stay independent of dsh; put the adapter in dsh-grimoire.',
              },
              {
                regex: '^cordis$',
                message:
                  'arcanist must stay independent of cordis; put the adapter in dsh-grimoire.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['packages/sigil/src/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                regex: '^arcanist$|^arcanist/',
                message:
                  'sigil is the protocol SDK; arcanist and its runtime sit above it. Keep shared types in sigil/protocol.gen.ts.',
              },
              {
                regex: '^@deepseek-ai/',
                message: 'sigil must stay independent of dsh; put the adapter in dsh-grimoire.',
              },
              {
                regex: '^dsh-',
                message: 'sigil must stay independent of dsh; put the adapter in dsh-grimoire.',
              },
              {
                regex: '^cordis$',
                message: 'sigil must stay independent of cordis; put the adapter in dsh-grimoire.',
              },
            ],
          },
        ],
      },
    },
    {
      // Agent plane: only the contract and the dsh adapters are reachable.
      files: ['packages/dsh-grimoire/src/mode/**/*.ts', 'packages/dsh-grimoire/src/mode.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                regex: '^\\.{1,2}/.*\\.js$',
                message:
                  'Use #src/* without a suffix so the editor resolves src/*.ts instead of stale lib/*.js.',
              },
              {
                regex: '^#src/host(?:/|$)',
                message:
                  'mode is the preset plane; reach the process-wide surface through #src/contract (grimoireHost), not host internals.',
              },
              {
                regex: '^ws$',
                message:
                  'The dsh plugin never opens a socket; SigilHub owns the one WebSocketServer. Use the hub through #src/contract.',
              },
            ],
          },
        ],
      },
    },
    {
      // Host plane: the process singleton and the entry that exports it must not
      // depend on a preset.
      files: ['packages/dsh-grimoire/src/host/**/*.ts', 'packages/dsh-grimoire/src/index.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                regex: '^\\.{1,2}/.*\\.js$',
                message:
                  'Use #src/* without a suffix so the editor resolves src/*.ts instead of stale lib/*.js.',
              },
              {
                regex: '^#src/mode(?:/|$)',
                message:
                  'host is the process plane; it must not import the preset plane. Publish through #src/contract instead.',
              },
              {
                regex: '^ws$',
                message:
                  'The dsh plugin never opens a socket; SigilHub owns the one WebSocketServer. Use the hub through #src/contract.',
              },
            ],
          },
        ],
      },
    },
    {
      // Everything outside the two planes. The socket belongs to sigil's hub.
      files: ['packages/dsh-grimoire/src/**/*.ts'],
      excludeFiles: [
        'packages/dsh-grimoire/src/mode/**',
        'packages/dsh-grimoire/src/host/**',
        'packages/dsh-grimoire/src/mode.ts',
        'packages/dsh-grimoire/src/index.ts',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                regex: '^\\.{1,2}/.*\\.js$',
                message:
                  'Use #src/* without a suffix so the editor resolves src/*.ts instead of stale lib/*.js.',
              },
              {
                regex: '^ws$',
                message:
                  'The dsh plugin never opens a socket; SigilHub owns the one WebSocketServer. Use the hub through #src/contract.',
              },
            ],
          },
        ],
      },
    },
    {
      files: ['e2e/mode/**/*.mjs'],
      rules: {
        // The harness is plain Node ESM, not part of the TypeScript project.
        'typescript/no-unsafe-assignment': 'off',
        'typescript/no-floating-promises': 'off',
      },
    },
  ],
})
