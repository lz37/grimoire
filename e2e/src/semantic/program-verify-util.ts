import type { Observed, ProgramData } from './program-types.ts'

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

export function errorOf(obs: Observed): Record<string, unknown> | undefined {
  return obs.isError ? recordOf(obs.value) : undefined
}

export function reasonOf(obs: Observed): unknown {
  return recordOf(errorOf(obs)?.['data'])?.['reason']
}

export function programComplete(obs: Observed): obs is Observed & { program: ProgramData } {
  const program = obs.program
  return program !== undefined && program.status === 'complete' && Object.hasOwn(program, 'value')
}

export function programLimit(obs: Observed, reason = 'program_bytes'): boolean {
  const program = obs.program
  return (
    program !== undefined &&
    program.status === 'limit' &&
    program.reason === reason &&
    !Object.hasOwn(program, 'value')
  )
}

export function displayOwnerValue(obs: Observed): string | undefined {
  const value = recordOf(obs.value)
  const structured = recordOf(value?.['structuredContent'])
  if (typeof structured?.['owner'] === 'string') return structured['owner']
  for (const block of arrayOf(value?.['content'])) {
    const row = recordOf(block)
    if (row === undefined || typeof row['text'] !== 'string') continue
    try {
      const parsed = recordOf(JSON.parse(row['text']))
      if (typeof parsed?.['owner'] === 'string') return parsed['owner']
    } catch {
      // Not JSON text; keep looking.
    }
  }
  return undefined
}

export function ownerRequestId(obs: Observed): string | undefined {
  if (!programComplete(obs)) return undefined
  const structured = recordOf(recordOf(obs.program.value)?.['structuredContent'])
  return typeof structured?.['request_id'] === 'string' ? structured['request_id'] : undefined
}

export function ownerValue(obs: Observed): string | undefined {
  if (!programComplete(obs)) return undefined
  const programValue = recordOf(obs.program.value)
  const structured = recordOf(programValue?.['structuredContent'])
  if (typeof structured?.['owner'] === 'string') return structured['owner']
  for (const block of arrayOf(programValue?.['content'])) {
    const row = recordOf(block)
    if (row === undefined || typeof row['text'] !== 'string') continue
    try {
      const parsed = recordOf(JSON.parse(row['text']))
      if (typeof parsed?.['owner'] === 'string') return parsed['owner']
    } catch {
      // Not JSON text; keep looking.
    }
  }
  return undefined
}

export function locationsFromProgram(obs: Observed): {
  readonly servers: readonly Record<string, unknown>[]
  readonly locations: readonly { path: string; line: number; column: number }[]
} {
  const servers = arrayOf(recordOf(obs.program?.value)?.['servers']).flatMap((entry) => {
    const row = recordOf(entry)
    return row === undefined ? [] : [row]
  })
  const locations: { path: string; line: number; column: number }[] = []
  for (const server of servers) {
    for (const location of arrayOf(server['locations'])) {
      const hit = recordOf(location)
      if (
        hit === undefined ||
        typeof hit['path'] !== 'string' ||
        typeof hit['line'] !== 'number' ||
        typeof hit['column'] !== 'number'
      )
        continue
      locations.push({ path: hit['path'], line: hit['line'], column: hit['column'] })
    }
  }
  return { servers, locations }
}

export function symbolsFromProgram(obs: Observed): {
  readonly servers: readonly Record<string, unknown>[]
  readonly symbols: readonly {
    name: string
    kind: number
    container?: string
    path: string
    line: number
    column: number
  }[]
} {
  const servers = arrayOf(recordOf(obs.program?.value)?.['servers']).flatMap((entry) => {
    const row = recordOf(entry)
    return row === undefined ? [] : [row]
  })
  const symbols: {
    name: string
    kind: number
    container?: string
    path: string
    line: number
    column: number
  }[] = []
  for (const server of servers) {
    for (const row of arrayOf(server['symbols'])) {
      const symbol = recordOf(row)
      if (
        symbol === undefined ||
        typeof symbol['name'] !== 'string' ||
        typeof symbol['kind'] !== 'number' ||
        typeof symbol['path'] !== 'string' ||
        typeof symbol['line'] !== 'number' ||
        typeof symbol['column'] !== 'number'
      )
        continue
      symbols.push({
        name: symbol['name'],
        kind: symbol['kind'],
        ...(typeof symbol['container'] === 'string' ? { container: symbol['container'] } : {}),
        path: symbol['path'],
        line: symbol['line'],
        column: symbol['column'],
      })
    }
  }
  return { servers, symbols }
}
