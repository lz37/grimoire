import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))

export default defineConfig({
  resolve: {
    alias: [{ find: /^#omp-legendlore\/(.*)$/, replacement: `${sourceRoot}$1` }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
