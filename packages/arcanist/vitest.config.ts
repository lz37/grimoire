import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/** Tests resolve `#arcanist/*` to sources, never to a stale `lib/`. */
const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))

export default defineConfig({
  resolve: {
    alias: [{ find: /^#arcanist\/(.*)$/, replacement: `${sourceRoot}$1` }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
