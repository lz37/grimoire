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
})
