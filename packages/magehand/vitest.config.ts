import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/** Tests resolve `#magehand/*` to the TypeScript sources, not to `lib/`. */
const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))

export default defineConfig({
  resolve: {
    alias: [{ find: /^#magehand\/(.*)$/, replacement: `${sourceRoot}$1` }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
