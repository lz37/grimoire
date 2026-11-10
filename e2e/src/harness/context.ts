// The one place that computes a path for the harness.
//
// `PACKAGE_ROOT` is this `e2e` package and `REPO_ROOT` its parent, so a module
// that moves one directory deeper never silently reinterprets a fixture or the
// plugin link. Everything else derives from these two.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..')
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..')

export type Suite = 'mode' | 'full'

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
 * Environment overrides, identical for both suites:
 *
 * | Variable              | Default                                 |
 * | --------------------- | --------------------------------------- |
 * | `GRIMOIRE_E2E_RUN_ID` | UTC timestamp                           |
 * | `GRIMOIRE_E2E_OUT`    | `<package>/.artifacts/<suite>/<run-id>` |
 * | `DSH_BIN`             | `dsh` on `PATH`                         |
 * | `WEAVED_BIN`          | `<repo>/target/debug/weaved`            |
 */
export function createContext(suite: Suite): Context {
  const runId = process.env.GRIMOIRE_E2E_RUN_ID ?? new Date().toISOString().replace(/[:.]/gu, '-')
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), `grimoire-${suite}-e2e-`))
  const out = process.env.GRIMOIRE_E2E_OUT
  const logRoot =
    out === undefined
      ? path.join(PACKAGE_ROOT, '.artifacts', suite, runId)
      : path.join(out, suite, runId)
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
