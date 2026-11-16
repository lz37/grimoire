import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import Macros from 'unplugin-macros/esbuild'

import type { Dirent } from 'node:fs'

import type { BuildOptions } from 'esbuild'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC_DIRECTORY = path.join(PACKAGE_ROOT, 'src')
const OUT_DIRECTORY = path.relative(PACKAGE_ROOT, path.join(PACKAGE_ROOT, 'lib'))

/**
 * Build-only modules: the macro itself, the generator's raw DTO output, and the
 * normalization it calls. None of them may become a runtime entry point, so the
 * library never ships the Pkl evaluator or a `.pkl` path.
 */
function isBuildOnly(relative: string): boolean {
  return (
    relative.startsWith(`contracts${path.sep}generated${path.sep}`) ||
    relative.endsWith('.macro.ts') ||
    relative === `contracts${path.sep}normalize.ts`
  )
}

const sources = await readdir(SRC_DIRECTORY, { recursive: true, withFileTypes: true })

const entryPoints: string[] = sources
  .filter((entry: Dirent): boolean => entry.isFile() && entry.name.endsWith('.ts'))
  .map((entry) => path.relative(SRC_DIRECTORY, path.join(entry.parentPath, entry.name)))
  .filter((relative) => !isBuildOnly(relative))
  .map((relative) => path.join('src', relative))
  .toSorted()

if (entryPoints.length === 0) {
  throw new Error(`No runtime sources found in ${SRC_DIRECTORY}`)
}

const options: BuildOptions = {
  absWorkingDir: PACKAGE_ROOT,
  entryPoints,
  outdir: OUT_DIRECTORY,
  outbase: 'src',
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'es2023',
  charset: 'utf8',
  sourcemap: true,
  logLevel: 'info',
  plugins: [Macros()],
}

await build(options)
