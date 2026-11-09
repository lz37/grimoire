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
      files: ['packages/dsh-grimoire/src/**/*.ts'],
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
