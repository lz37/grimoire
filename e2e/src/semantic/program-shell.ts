import { diskText, observed } from './program-types.ts'

import type { ProgramContext, ProgramEvidence, ProgramResult } from './program-types.ts'

export interface ShellCallers {
  readonly root: string
  readonly programCall: (
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
}

/** B2 shell program data: raw channels, exit codes, side-effect once, limits, background, non-UTF8. */
export async function runShellExercise(
  input: ShellCallers,
): Promise<ProgramEvidence['b2']['shell']> {
  const { programCall } = input
  const success = observed(
    await programCall('shell', {
      target: 'ws:alpha',
      workdir: 'program',
      command: "printf 'out-中文\\r\\nline2\\n'; printf 'err-chan\\n' >&2; exit 0",
      timeout_ms: 10_000,
    }),
  )
  const nonzero = observed(
    await programCall('shell', {
      target: 'ws:alpha',
      workdir: 'program',
      command: "printf 'fail-out'; printf 'fail-err' >&2; exit 7",
      timeout_ms: 10_000,
    }),
  )
  const sideEffect = observed(
    await programCall('shell', {
      target: 'ws:alpha',
      workdir: 'program',
      command: "printf 'tick\\n' >> count.txt",
      timeout_ms: 10_000,
    }),
  )
  const limit = observed(
    await programCall(
      'shell',
      {
        target: 'ws:alpha',
        workdir: 'program',
        command: "printf 'abcdefghijklmnop'",
        timeout_ms: 10_000,
      },
      { maxBytes: 4 },
    ),
  )
  const background = observed(
    await programCall('shell', {
      target: 'ws:alpha',
      workdir: 'program',
      command: "printf 'bg-ok\\n'",
      run_in_background: true,
      timeout_ms: 10_000,
    }),
  )
  const nonUtf8 = observed(
    await programCall('shell', {
      target: 'ws:alpha',
      workdir: 'program',
      command: "printf '\\377'; exit 0",
      timeout_ms: 10_000,
    }),
  )
  return {
    success,
    nonzero,
    sideEffect,
    sideEffectDisk: diskText(input.root, 'program/count.txt'),
    limit,
    background,
    nonUtf8,
  }
}
