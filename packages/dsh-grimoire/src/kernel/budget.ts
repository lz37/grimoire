import { ProgramBudget } from 'arcanist'

/** Constrain outstanding work, not the lifetime of a productive session. */
export function programBudget(signal: AbortSignal, concurrency: number): ProgramBudget {
  return new ProgramBudget({
    signal,
    maxCalls: Infinity,
    maxBytes: Infinity,
    perAgent: concurrency,
    perNode: Math.min(concurrency, 8),
    perService: Math.min(concurrency, 4),
  })
}
