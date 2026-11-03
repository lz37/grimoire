import { fileURLToPath } from 'node:url'
import macros from 'unplugin-macros/vite'
import { defineConfig } from 'vitest/config'

/**
 * Tests resolve `#src/*` and every `sigil` entry to TypeScript sources, not to
 * either package's `lib/`.
 *
 * `dsh-grimoire`'s `imports` map (`types` → `src`, `default` → `lib`) exists so
 * the published plugin, which ships only `lib/`, can resolve its own `#src/*`
 * specifiers at runtime. Node and Vitest both honour `default`, so without this
 * alias every test would execute the build artifact: a stale `lib/` would make
 * tests pass against code that no longer exists, and stack traces and coverage
 * would point into generated files.
 *
 * The SDK is aliased for the same reason. `sigil`'s exports point at its
 * declarations and `lib/`, which a fresh checkout does not have and which a
 * previous build may have left stale; tests must exercise the SDK sources next
 * to this package. `#sigil/*` is aliased too: the SDK's own modules import each
 * other through that private map, whose runtime target is `lib/`, so resolving
 * `sigil` to `src/index.ts` alone would still drag the build artifact in through
 * its imports.
 *
 * `macros()` is required here for the same reason: `lib/` already carries the
 * values `unplugin-macros` inlined at build time, while the sources still hold
 * the `with { type: 'macro' }` imports that must be expanded.
 */
const sourceRoot = fileURLToPath(new URL('./src/', import.meta.url))
const sdkRoot = fileURLToPath(new URL('../sigil/src/', import.meta.url))

export default defineConfig({
  plugins: [macros()],
  resolve: {
    alias: [
      { find: /^#src\/(.*)$/, replacement: `${sourceRoot}$1` },
      { find: /^sigil$/, replacement: `${sdkRoot}index.ts` },
      { find: /^sigil\/testing$/, replacement: `${sdkRoot}testing.ts` },
      { find: /^#sigil\/(.*)$/, replacement: `${sdkRoot}$1` },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
