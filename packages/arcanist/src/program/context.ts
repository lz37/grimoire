import type { MemoryBinding, MemoryPort } from '#arcanist/ports/memory'
import type { ObservationStore } from '#arcanist/ports/types'
import type { CallContext } from '#arcanist/tools/spec'

/** Only the host dispatcher can select an SDK file operation or attach its observations. */
export const PROGRAM_FS = Symbol('program.fs')

/** Match the dispatched memory bindings against this cell's prepared surface. */
export const PROGRAM_MEMORY = Symbol('program.memory')

export interface FileRemovalEvidence {
  versionFor(path: string): string | undefined
  descendants(): Readonly<Record<string, string>> | undefined
}

interface ProgramFs {
  readonly read?: 'file' | 'directory'
  readonly observations: ObservationStore
  readonly removal?: FileRemovalEvidence
}

export type ProgramOptions = NonNullable<CallContext['program']> & {
  readonly [PROGRAM_FS]?: ProgramFs
  readonly [PROGRAM_MEMORY]?: (
    bindings: readonly MemoryBinding[],
    port: MemoryPort,
  ) => ReadonlyMap<string, string> | undefined
}

export function programFs(call: CallContext | undefined): ProgramFs | undefined {
  const program: ProgramOptions | undefined = call?.program
  return program?.[PROGRAM_FS]
}
