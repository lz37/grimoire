import type { CommandInvokeResult, CommandListing } from '#magehand/types'

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function jsonText(value: unknown): string {
  const rendered = JSON.stringify(value)
  return `${rendered ?? 'null'}\n`
}

function listingSummary(description: string, required: readonly string[] | undefined): string {
  const names = required === undefined ? [] : required
  const text = collapse(description)
  if (names.length === 0) return text
  const need = `required: ${names.join(', ')}`
  return text.length > 0 ? `${need}; ${text}` : need
}

export function renderListings(listings: readonly CommandListing[], json: boolean): string {
  if (json) {
    return jsonText(
      listings.map((listing) => {
        const view = listing.view
        return {
          name: listing.name,
          kind: view.kind,
          ...(view.layer === undefined ? {} : { layer: view.layer }),
          ...(view.entry.target === undefined ? {} : { target: view.entry.target }),
          ...(view.kind === 'mcp'
            ? { server: view.entry.server, tool: view.entry.name }
            : view.kind === 'lsp'
              ? { method: view.method, tool: view.entry.name }
              : { family: view.entry.family, tool: view.entry.name }),
          description: collapse(view.entry.description),
          ...(view.entry.required === undefined || view.entry.required.length === 0
            ? {}
            : { required: [...view.entry.required] }),
          ...(listing.ambiguous ? { ambiguous: true } : {}),
        }
      }),
    )
  }
  if (listings.length === 0) return ''
  return `${listings
    .map((listing) => {
      const summary = listingSummary(listing.view.entry.description, listing.view.entry.required)
      return summary.length > 0 ? `${listing.name}  ${summary}` : listing.name
    })
    .join('\n')}\n`
}

function textResult(text: string): string {
  if (text.length === 0) return ''
  return text.endsWith('\n') ? text : `${text}\n`
}

export function renderInvocationResult(
  result: CommandInvokeResult,
  json: boolean,
): { readonly stdout: string; readonly stderr: string; readonly exit_code: number } {
  if (result.isError === true) {
    let detail = result.text
    if (detail.length === 0) {
      try {
        detail = JSON.stringify(result.value) ?? ''
      } catch {
        detail = ''
      }
    }
    return { stdout: '', stderr: textResult(detail), exit_code: 1 }
  }
  const stdout = json ? jsonText(result.value) : textResult(result.text)
  const stderr = result.warning === undefined ? '' : textResult(result.warning)
  return { stdout, stderr, exit_code: 0 }
}
