#!/usr/bin/env node
import { errorMessage } from './launcher/errors.mjs'
import { runLauncher } from './launcher/run.mjs'

try {
  await runLauncher({ root: import.meta.dirname, argv: process.argv.slice(2) })
} catch (error) {
  process.stderr.write(`grimoire-controller: ${errorMessage(error)}\n`)
  process.exitCode = 1
}
