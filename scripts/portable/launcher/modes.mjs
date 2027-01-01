import { fail } from './errors.mjs'

const BASE = '@deepseek-ai/dsh-base'
const WEB = '@deepseek-ai/dsh-web-app'
const HEADLESS = '@deepseek-ai/dsh-headless'
const GRIMOIRE = 'dsh-grimoire'
const SCRIBE = 'dsh-scribe'

export const MODES = Object.freeze({
  web: Object.freeze({
    profile: 'nix-grimoire-web',
    web: true,
    scribe: false,
    bundles: Object.freeze([BASE, WEB, GRIMOIRE]),
  }),
  headless: Object.freeze({
    profile: 'nix-grimoire-headless',
    web: false,
    scribe: false,
    bundles: Object.freeze([BASE, HEADLESS, GRIMOIRE]),
  }),
  scribe: Object.freeze({
    profile: 'nix-dsh-scribe',
    web: true,
    scribe: true,
    bundles: Object.freeze([BASE, WEB, GRIMOIRE, SCRIBE]),
  }),
  'scribe-headless': Object.freeze({
    profile: 'nix-dsh-scribe-headless',
    web: false,
    scribe: true,
    bundles: Object.freeze([BASE, HEADLESS, GRIMOIRE, SCRIBE]),
  }),
})

export const HELP = `Usage: node launch.mjs [web|headless|scribe|scribe-headless] [dsh args...]
Set DSH_HOME to a private absolute state directory.
Set GRIMOIRE_CONFIG to an optional absolute Cordis patch path.
scribe and scribe-headless require GRIMOIRE_CONFIG with dsh-scribe settings.
`

export function parseModeArgs(argv) {
  if (argv.length === 0) return { mode: 'web', args: [] }
  const first = argv[0]
  if (first === '-h' || first === '--help') return { help: true }
  if (Object.hasOwn(MODES, first)) return { mode: first, args: argv.slice(1) }
  // A leading option without a mode selects the default web profile and reaches the app.
  if (first.startsWith('-')) return { mode: 'web', args: argv }
  return fail(`unknown mode: ${first} (expected web, headless, scribe or scribe-headless)`)
}

export function rejectProfileOverrides(args) {
  for (const arg of args) {
    if (arg === '--') break
    if (arg === '--profile' || arg.startsWith('--profile=')) fail('--profile cannot be overridden')
    if (arg === '--from-default-profile' || arg.startsWith('--from-default-profile=')) {
      fail('--from-default-profile cannot be overridden')
    }
  }
}

const HEADLESS_PATCH = `- insert:
    - id: host-webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 3000
    - id: grimoire-mode
      name: dsh-grimoire/mode
      config:
        preset: '*'
`

const SCRIBE_GATE_PATCH = `- id: agent-loop
  inject: [scribeReady]

- id: session-data-persisted
  inject: [scribeReady]
`

export function profilePatch(mode) {
  const lines = ['# Managed by grimoire-controller; rewritten on every launch.']
  if (mode === 'headless' || mode === 'scribe-headless') lines.push(HEADLESS_PATCH.trimEnd())
  if (mode === 'scribe' || mode === 'scribe-headless') lines.push(SCRIBE_GATE_PATCH.trimEnd())
  if (lines.length === 1) return `${lines[0]}\n[]\n`
  return `${lines.join('\n')}\n`
}
