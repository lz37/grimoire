import { subscribe } from 'node:diagnostics_channel'
import { appendFileSync } from 'node:fs'
import path from 'node:path'

// Loaded by paired dsh only. The node, shell and guest cannot mount this directory.
const file = path.join(process.env.DSH_HOME, '../observations/dispatch.jsonl')
subscribe('grimoire.dispatch.completed', (event) => {
  appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 })
})
