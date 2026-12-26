import { object } from 'e2e/harness/arguments'

/**
 * Rebuild logical JSON lines from the shared rendered line format: numbered
 * lines (`1:{...}`), folded continuations behind `↳`, and an optional page
 * footer. Tool text is never interpreted beyond parsing its own JSON records.
 */
export function logicalLines(content: string): string[] {
  const lines: string[] = []
  let current: string | undefined
  for (const raw of content.split(/\r?\n/u)) {
    if (raw.startsWith('↳')) {
      if (current !== undefined) current += raw.slice(1)
      continue
    }
    if (/^\s*\d+[:|]/u.test(raw)) {
      if (current !== undefined) lines.push(current)
      current = raw.replace(/^\s*\d+[:|]/u, '')
      continue
    }
    if (current !== undefined) {
      lines.push(current)
      current = undefined
    }
    lines.push(raw)
  }
  if (current !== undefined) lines.push(current)
  return lines
}

export function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return object(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function jsonLines(content: string): Record<string, unknown>[] {
  const trimmed = content.trim()
  if (trimmed.startsWith('{')) {
    const page = jsonObject(trimmed)
    if (Array.isArray(page?.items)) return page.items.filter(object)
  }
  const values: Record<string, unknown>[] = []
  for (const line of logicalLines(content)) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    const value = jsonObject(text)
    if (value !== undefined) values.push(value)
  }
  return values
}
