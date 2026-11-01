import { fileURLToPath } from 'node:url'
import macros from 'unplugin-macros/vite'
import { defineConfig } from 'vitest/config'

/**
 * Tests resolve `#src/*` to the TypeScript sources, not to `lib/`.
 *
 * The package's `imports` map (`types` → `src`, `default` → `lib`) exists so the
 * published plugin, which ships only `lib/`, can resolve its own `#src/*`
 * specifiers at runtime. Node and Vitest both honour `default`, so without this
 * alias every test would execute the build artifact: a stale `lib/` would make
 * tests pass against code that no longer exists, and stack traces and coverage
 * would point into generated files.
 *
 * `macros()` is required here for the same reason: `lib/` already carries the
 * values `unplugin-macros` inlined at build time, while the sources still hold
 * the `with { type: 'macro' }` imports that must be expanded.
 */
const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))

export default defineConfig({
  plugins: [macros()],
  resolve: {
    alias: [{ find: /^#src\/(.*)$/, replacement: `${sourceRoot}$1` }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
