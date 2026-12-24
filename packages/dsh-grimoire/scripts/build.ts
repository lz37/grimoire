import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

import { inspectLibraries } from '../src/kernel/platform.ts'

import type { Dirent } from 'node:fs'

import type { BuildOptions } from 'esbuild'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC_DIRECTORY = path.join(PACKAGE_ROOT, 'src')
const OUT_DIRECTORY = path.relative(PACKAGE_ROOT, path.join(PACKAGE_ROOT, 'lib'))

const TYPE_DECLARATION = /\.d\.ts$/

/** Runtime modules are the `.ts` files that are not declarations. */
function isRuntimeSource(entry: Dirent): boolean {
  return entry.isFile() && entry.name.endsWith('.ts') && !TYPE_DECLARATION.test(entry.name)
}

const sources = await readdir(SRC_DIRECTORY, { recursive: true, withFileTypes: true })

/**
 * The one module that must be bundled rather than transpiled alone.
 *
 * The LSP hints preset table is JSON imported with `with { type: 'json' }`. The
 * per-file pass keeps imports as written, so a JSON import would need the asset
 * next to the emitted module; bundling this single entry lets esbuild's JSON loader
 * inline the table, and the emitted plugin reads no data file at runtime.
 */
const BUNDLED_SOURCE = path.join('src', 'lsp-hints', 'defaults-content.ts')

const entryPoints: string[] = sources
  .filter(isRuntimeSource)
  .map((entry) => path.relative(PACKAGE_ROOT, path.join(entry.parentPath, entry.name)))
  .filter((entry) => entry !== BUNDLED_SOURCE)
  .sort()

if (entryPoints.length === 0) {
  throw new Error(`No runtime sources found in ${SRC_DIRECTORY}`)
}

const options: BuildOptions = {
  absWorkingDir: PACKAGE_ROOT,
  entryPoints,
  outdir: OUT_DIRECTORY,
  outbase: path.relative(PACKAGE_ROOT, SRC_DIRECTORY),
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'es2023',
  charset: 'utf8',
  sourcemap: true,
  logLevel: 'info',
}

await build(options)

// The bundled data module keeps its `src/...` path under `lib/`, so its importers
// see the same layout the per-file pass produces.
await build({
  ...options,
  entryPoints: [BUNDLED_SOURCE],
  outfile: path.join(OUT_DIRECTORY, 'lsp-hints', 'defaults-content.js'),
  outdir: undefined,
  outbase: undefined,
  bundle: true,
})

/**
 * On Linux the package ships the trusted executor built from the workspace.
 * The binary is copied beside the compiled worker so a deployed package finds
 * it without an environment override; a source checkout still uses the cargo
 * debug path directly.
 */
if (process.platform === 'linux') {
  const repository = path.resolve(PACKAGE_ROOT, '..', '..')
  const built = spawnSync('cargo', ['build', '--locked', '-p', 'familiar-kernel'], {
    cwd: repository,
    env: process.env,
    stdio: 'inherit',
  })
  if (built.error) throw built.error
  if (built.status !== 0)
    throw new Error(`cargo build --locked -p familiar-kernel failed with status ${built.status}`)
  const source = path.join(repository, 'target', 'debug', 'familiar-kernel')
  const destination = path.join(PACKAGE_ROOT, 'lib', 'kernel', 'familiar-kernel')
  const libraries = inspectLibraries(source, process.env.PATH ?? '')
  if (!libraries.ok) throw new Error(libraries.reason)
  await mkdir(path.dirname(destination), { recursive: true })
  await copyFile(source, destination)
  await chmod(destination, 0o755)
  await writeFile(`${destination}.libs`, `${JSON.stringify(libraries.libraries)}\n`)
}
