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

export function jsonLines(content: string): Record<string, unknown>[] {
  const values: Record<string, unknown>[] = []
  const trimmed = content.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null) {
        const record = parsed as Record<string, unknown>
        if (Array.isArray(record.items)) {
          for (const item of record.items)
            if (typeof item === 'object' && item !== null)
              values.push(item as Record<string, unknown>)
          return values
        }
      }
    } catch {
      // Fall through to the rendered line format.
    }
  }
  for (const line of logicalLines(content)) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null)
        values.push(parsed as Record<string, unknown>)
    } catch {
      // Ignore a footer or non-record line.
    }
  }
  return values
}
