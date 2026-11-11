import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/**
 * Tests resolve `#sigil/*` to the TypeScript sources, not to `lib/`.
 *
 * The package's `imports` map (`types` → `src`, `default` → `lib`) exists so the
 * built package can resolve its own `#sigil/*` specifiers at runtime. Node and
 * Vitest both honour `default`, so without this alias every test would execute
 * the build artifact: a stale `lib/` would make tests pass against code that no
 * longer exists, and stack traces would point into generated files.
 */
const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))

export default defineConfig({
  resolve: {
    alias: [{ find: /^#sigil\/(.*)$/, replacement: `${sourceRoot}$1` }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
