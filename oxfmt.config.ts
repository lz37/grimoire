import { defineConfig } from 'oxfmt'

export default defineConfig({
  printWidth: 100,
  semi: false,
  singleQuote: true,
  trailingComma: 'all',
  sortPackageJson: true,
  sortImports: {
    groups: [
      'side_effect',
      'builtin',
      'external',
      'internal',
      'parent',
      'sibling',
      'index',
      'type-builtin',
      'type-external',
      'type-internal',
      'type-parent',
      'type-sibling',
      'type-index',
    ],
    newlinesBetween: true,
    order: 'asc',
    ignoreCase: true,
  },
  ignorePatterns: [
    'crates/**/fixtures/invalid/**',
    'packages/sigil/src/protocol.gen.ts',
    'packages/omp-legendlore/examples/retag.mjs',
  ],
})
