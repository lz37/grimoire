import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { UriSource, newEvaluator } from '@pkl-community/pkl-typescript'

import { normalizeTools } from './normalize.ts'

import type { ToolContract } from './types.js'

/**
 * Evaluates every tool declaration at build time and returns plain JSON data.
 *
 * One restricted evaluator serves all modules. `PreconfiguredOptions` would
 * inherit the caller's environment and project; the macro pins the module and
 * resource allow-lists so a clean build evaluates only these files and Pkl
 * builtins. The evaluator is closed on every path.
 */
export async function loadContracts(): Promise<readonly ToolContract[]> {
  // The macro module runs from its own URL under both the esbuild and Vite
  // runners, so the repository root does not depend on the caller's cwd.
  const repository = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..')
  const directory = path.join(repository, 'conformance', 'tools')
  const files = (await readdir(directory)).filter((name) => name.endsWith('.pkl')).toSorted()
  const evaluator = await newEvaluator({
    allowedModules: ['pkl:', 'file:'],
    allowedResources: [],
    env: {},
    properties: {},
    rootDir: repository,
  })
  try {
    const sources = await Promise.all(
      files.map(async (file) => ({
        source: file,
        value: await evaluator.evaluateOutputValue(
          UriSource(pathToFileURL(path.join(directory, file)).href),
        ),
      })),
    )
    return normalizeTools(sources)
  } finally {
    evaluator.close()
  }
}
