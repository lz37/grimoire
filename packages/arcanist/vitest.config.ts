import { fileURLToPath } from 'node:url'

import Macros from 'unplugin-macros/vite'
import { defineConfig } from 'vitest/config'

/** Tests resolve `#arcanist/*` to sources, never to a stale `lib/`. */
const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))
const memoryRoot = fileURLToPath(new URL('../legendlore/src/', import.meta.url))

export default defineConfig({
  plugins: [Macros()],
  resolve: {
    alias: [
      { find: /^#arcanist\/(.*)$/, replacement: `${sourceRoot}$1` },
      { find: /^legendlore$/, replacement: `${memoryRoot}index.ts` },
      { find: /^#legendlore\/(.*)$/, replacement: `${memoryRoot}$1` },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
