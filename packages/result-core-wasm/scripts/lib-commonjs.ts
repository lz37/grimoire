/**
 * Scope the generated wasm-bindgen output to CommonJS.
 *
 * `wasm-bindgen --target nodejs` emits CommonJS, and this package is ESM (so its tests
 * and consumers can use ordinary `import`). Node decides a `.js` file's module system
 * from the nearest `package.json`, so the one-line marker below is what lets
 * `require('../lib/result_core_wasm.js')` keep working. It is written after every
 * build because `lib/` is generated and never committed.
 */
import { writeFileSync } from 'node:fs'

writeFileSync(new URL('../lib/package.json', import.meta.url), '{"type":"commonjs"}\n')
