import './check-wasm-toolchain.ts'

import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Run from the package that ships the binding. Native consumers need only an rlib.
const [crate, format = 'nodejs'] = process.argv.slice(2)
const target = 'wasm32-unknown-unknown'
const targetDir = join(import.meta.dirname, '..', 'target')
const modulePath = join(targetDir, target, 'release', `${crate.replaceAll('-', '_')}.wasm`)
const out = 'lib/wasm'

execFileSync(
  'cargo',
  [
    'rustc',
    '--locked',
    '-p',
    crate,
    '--lib',
    '--crate-type',
    'cdylib',
    '--target',
    target,
    '--release',
    '--target-dir',
    targetDir,
  ],
  { stdio: 'inherit' },
)
execFileSync('wasm-bindgen', ['--target', format, '--out-dir', out, modulePath], {
  stdio: 'inherit',
})

// Node glue uses CommonJS, but its owning package is ESM.
if (format === 'nodejs') writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}\n')
