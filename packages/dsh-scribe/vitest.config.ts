import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const source = fileURLToPath(new URL('./src/', import.meta.url))

export default defineConfig({
  resolve: { alias: [{ find: /^#scribe\/(.*)$/, replacement: `${source}$1` }] },
  test: { environment: 'node' },
})
