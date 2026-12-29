import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

import type { Dirent } from 'node:fs'

import type { BuildOptions } from 'esbuild'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC_DIRECTORY = path.join(PACKAGE_ROOT, 'src')
const OUT_DIRECTORY = path.relative(PACKAGE_ROOT, path.join(PACKAGE_ROOT, 'lib'))
const CLIENT_ONLY = process.argv.includes('--client-only')

const TYPE_DECLARATION = /\.d\.ts$/

/** Runtime modules are the `.ts` files that are not declarations. */
function isRuntimeSource(entry: Dirent): boolean {
  return entry.isFile() && entry.name.endsWith('.ts') && !TYPE_DECLARATION.test(entry.name)
}

const options: BuildOptions = {
  absWorkingDir: PACKAGE_ROOT,
  target: 'es2023',
  charset: 'utf8',
  sourcemap: true,
  logLevel: 'info',
}

async function buildHost(): Promise<void> {
  const sources = await readdir(SRC_DIRECTORY, { recursive: true, withFileTypes: true })
  // The LSP hints preset table imports JSON. Bundle it so the emitted module
  // keeps its usual path without requiring the data file at runtime.
  const bundledSource = path.join('src', 'lsp-hints', 'defaults-content.ts')
  const entryPoints = sources
    .filter(isRuntimeSource)
    .map((entry) => path.relative(PACKAGE_ROOT, path.join(entry.parentPath, entry.name)))
    .filter((entry) => entry !== bundledSource)
    .sort()
  if (entryPoints.length === 0) throw new Error(`No runtime sources found in ${SRC_DIRECTORY}`)

  const hostOptions: BuildOptions = { ...options, format: 'esm', platform: 'node' }
  await build({
    ...hostOptions,
    entryPoints,
    outdir: OUT_DIRECTORY,
    outbase: path.relative(PACKAGE_ROOT, SRC_DIRECTORY),
    bundle: false,
  })
  await build({
    ...hostOptions,
    entryPoints: [bundledSource],
    outfile: path.join(OUT_DIRECTORY, 'lsp-hints', 'defaults-content.js'),
    bundle: true,
  })
}

if (!CLIENT_ONLY) await buildHost()

// The dsh ModuleLoader supplies the shared browser runtime through `require`
// and owns the lifetime of each plugin stylesheet alongside its factory.
const clientStyles = await readFile(path.join(PACKAGE_ROOT, 'client', 'styles.css'), 'utf8')
await build({
  ...options,
  entryPoints: ['client/index.ts'],
  outfile: path.join(OUT_DIRECTORY, 'client.js'),
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  // The internal imports map's types condition points to source, including the
  // shared contract, so --client-only does not depend on any old host output.
  conditions: ['types'],
  jsx: 'automatic',
  external: ['react', 'zod'],
  banner: {
    js: 'window.__ModuleLoader__.load({ id: "dsh-grimoire", factory(require) {\nconst module = { exports: {} };',
  },
  footer: {
    js: `return module.exports;\n}, meta: () => ({ stylesheets: { 'styles.css': { text: () => ${JSON.stringify(clientStyles)} } } }) });`,
  },
})

/**
 * On Linux the package ships the trusted executor built from the workspace.
 * The binary is copied beside the compiled worker so a deployed package finds
 * it without an environment override; a source checkout still uses the cargo
 * debug path directly.
 */
if (!CLIENT_ONLY && process.platform === 'linux') {
  const repository = path.resolve(PACKAGE_ROOT, '..', '..')
  const supplied = process.env.GRIMOIRE_BUILD_KERNEL
  if (supplied !== undefined && !path.isAbsolute(supplied)) {
    throw new Error('GRIMOIRE_BUILD_KERNEL must be an absolute executable path')
  }
  if (supplied === undefined) {
    const built = spawnSync('cargo', ['build', '--locked', '-p', 'familiar-kernel'], {
      cwd: repository,
      env: process.env,
      stdio: 'inherit',
    })
    if (built.error) throw built.error
    if (built.status !== 0) {
      throw new Error(`cargo build --locked -p familiar-kernel failed with status ${built.status}`)
    }
  }
  const source = supplied ?? path.join(repository, 'target', 'debug', 'familiar-kernel')
  const destination = path.join(PACKAGE_ROOT, 'lib', 'kernel', 'familiar-kernel')
  // Platform helpers use package imports that resolve to buildHost's output.
  const { inspectLibraries } = await import('#dsh-grimoire/kernel/platform')
  const libraries = inspectLibraries(source, process.env.PATH ?? '')
  if (!libraries.ok) throw new Error(libraries.reason)
  await mkdir(path.dirname(destination), { recursive: true })
  await copyFile(source, destination)
  await chmod(destination, 0o755)
  await writeFile(`${destination}.libs`, `${JSON.stringify(libraries.libraries)}\n`)
}
