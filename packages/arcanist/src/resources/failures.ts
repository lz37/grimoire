import { isSigilError } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'

import type { ResourceSelector, ResourceUnavailable } from '#arcanist/resources/types'

export function resourceFailure(error: unknown) {
  return error instanceof CoreError || isSigilError(error) ? error : undefined
}

export function isMissingResource(error: unknown): boolean {
  const failure = resourceFailure(error)
  return (
    failure?.code === 'path_invalid' &&
    isRecord(failure.data) &&
    failure.data.reason === 'not_found'
  )
}

/** A failed single source is data only for listing and ambiguity checks. */
export function unavailableResource(
  selector: ResourceSelector & { target: string },
  error: unknown,
): ResourceUnavailable {
  const failure = resourceFailure(error)
  if (failure === undefined || failure.code === 'cancelled') throw error
  const { target, from } = selector
  return {
    target,
    ...(from === undefined ? {} : { from }),
    code: failure.code,
    detail: failure.message,
  }
}

export function staleResource(detail: string): CoreError {
  return new CoreError('precondition_failed', 'resource selection is stale; discover it again', {
    reason: 'resource_selection_stale',
    detail,
  })
}

export function checkResourceSignal(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const timedOut = signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
  throw timedOut
    ? new CoreError('timeout', 'resource lookup deadline expired')
    : new CoreError('cancelled', 'resource lookup was cancelled')
}

/** Keep remote fan-out finite without queuing work in denied scopes. */
export async function resourceBatches<Input, Output>(
  items: readonly Input[],
  concurrency: number,
  apply: (item: Input) => Promise<Output>,
): Promise<Output[]> {
  const answers: Output[] = []
  for (let at = 0; at < items.length; at += concurrency) {
    // oxlint-disable-next-line no-await-in-loop -- Starting another batch early would exceed the concurrency cap.
    answers.push(...(await Promise.all(items.slice(at, at + concurrency).map(apply))))
  }
  return answers
}
