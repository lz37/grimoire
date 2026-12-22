import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * This `e2e` package; `REPO_ROOT` is its parent, so a module that moves one
 * directory deeper never silently reinterprets a fixture or the plugin link.
 * Everything else derives from these two.
 */
export const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..')
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..')

export type Suite = 'mode' | 'full' | 'recovery' | 'web'

export interface Context {
  readonly suite: Suite
  readonly runId: string
  /** Fresh scratch directory under the OS temp dir: dsh home, nodes, profiles. */
  readonly runRoot: string
  readonly dshHome: string
  /** Where this run writes its logs and summary. Gitignored. */
  readonly logRoot: string
  readonly dsh: string
  readonly weaved: string
  readonly nodeBin: string
}

/**
 * Environment overrides for the harnesses:
 *
 * | Variable              | Default                                 |
 * | --------------------- | --------------------------------------- |
 * | `GRIMOIRE_E2E_RUN_ID` | UTC timestamp                           |
 * | `GRIMOIRE_E2E_OUT`    | `<package>/.artifacts/<suite>/<run-id>` |
 * | `DSH_BIN`             | `dsh` on `PATH`                         |
 * | `WEAVED_BIN`          | `<repo>/target/debug/weaved`            |
 */
export function artifactPaths(suite: Suite | 'benchmark', prefix = '') {
  const id = process.env.GRIMOIRE_E2E_RUN_ID ?? new Date().toISOString().replace(/[:.]/gu, '-')
  const runId = prefix + id
  const out = process.env.GRIMOIRE_E2E_OUT ?? path.join(PACKAGE_ROOT, '.artifacts')
  return { runId, logRoot: path.join(out, suite, runId) }
}

export function createContext(suite: Suite): Context {
  const { runId, logRoot } = artifactPaths(suite)
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), `grimoire-${suite}-e2e-`))
  return {
    suite,
    runId,
    runRoot,
    dshHome: path.join(runRoot, 'dsh-home'),
    logRoot,
    dsh: process.env.DSH_BIN ?? 'dsh',
    weaved: process.env.WEAVED_BIN ?? path.join(REPO_ROOT, 'target', 'debug', 'weaved'),
    nodeBin: process.execPath,
  }
}
