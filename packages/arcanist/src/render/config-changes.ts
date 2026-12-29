import { isNodeName } from 'sigil'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { isRecord } from '#arcanist/domain/json'

// JSON already escapes C0 controls, but permits other control characters,
// line separators and bidi overrides. Escape those even in copyable arguments.
const unsafe = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu

const reload = CONTRACTS.find(({ adapter }) => adapter === 'target.reload')
const timeout = reload?.parameters.properties.timeout_ms
if (reload === undefined || timeout?.type !== 'integer' || timeout.default === undefined) {
  throw new Error('contract target.reload declares no default timeout')
}
const RELOAD_NAME = reload.name
const RELOAD_TIMEOUT_MS = timeout.default

/** The reload wait budget the Pkl contract declares for its omitted-timeout default. */
export function reloadTimeoutMs(): number {
  return RELOAD_TIMEOUT_MS
}

function inlineJson(value: string | object): string {
  return JSON.stringify(value).replace(
    unsafe,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function display(value: string): string {
  return value.search(unsafe) === -1 ? value : inlineJson(value)
}

/**
 * Render only known change facts.
 *
 * MCP server names remain registry names (`isNodeName`), while LSP names are
 * whatever the workspace's `.lsp.json` spells: mixed case and characters outside
 * the node alphabet are valid there. Untrusted values are escaped for display,
 * never for the reload arguments, and LSP stays workspace-only.
 */
export function configChangesText(target: string, changes: unknown): string {
  if (!Array.isArray(changes)) return ''
  const lines: string[] = []
  for (const change of changes) {
    if (!isRecord(change)) continue
    const { family, kind, server } = change
    if (family === 'environment' && target.startsWith('ws:')) {
      lines.push(
        kind === 'invalid'
          ? 'environment: reload failed; previous configuration remains active.'
          : 'environment: project configuration changed. Check workspace status before starting new work.',
      )
      continue
    }
    if (family !== 'mcp' && !(family === 'lsp' && target.startsWith('ws:'))) continue
    if (kind === 'invalid') {
      lines.push(`${family}: invalid configuration; correct it before reloading.`)
    } else if (kind === 'watch_failed') {
      lines.push(`${family}: configuration watcher unavailable; check status for changes.`)
    } else if (
      (kind === 'added' || kind === 'modified' || kind === 'disabled' || kind === 'removed') &&
      typeof server === 'string' &&
      (family === 'mcp' ? isNodeName(server) : server.length > 0)
    ) {
      const fact = `${family} ${kind}: ${display(server)} (not applied).`
      if (server === '*' || !server.trim()) lines.push(fact)
      else {
        const args = { target, component: family, server, timeout_ms: RELOAD_TIMEOUT_MS }
        lines.push(`${fact} To apply: ${RELOAD_NAME} ${inlineJson(args)}`)
      }
    }
  }
  return lines.length ? `[config changed] target=${display(target)}\n${lines.join('\n')}` : ''
}

/** Pending configuration is not part of the document, its line count or its continuation. */
export function withPendingConfig(text: string, target: string, result: unknown): string {
  if (!isRecord(result) || result.pending_config === undefined) return text
  const hint = configChangesText(target, result.pending_config)
  return hint ? `${text}\n\n${hint}` : text
}
