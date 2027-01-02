import { sleep } from 'e2e/harness/wait'

import type { RealHindsightConfig } from './arms.ts'

export interface ReadinessResult {
  readonly ready: boolean
  readonly detail: string
}

async function probe(
  config: RealHindsightConfig,
  timeoutMs: number,
): Promise<Response | undefined> {
  try {
    return await fetch(`${config.url}/health/ready`, {
      method: 'GET',
      headers: config.apiKey === undefined ? {} : { authorization: `Bearer ${config.apiKey}` },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(Math.min(3000, Math.max(250, timeoutMs))),
    })
  } catch {
    return undefined
  }
}

/** Poll the configured local service for health; SDK operations check the provider contract. */
export async function waitForHindsight(
  config: RealHindsightConfig,
  timeoutMs: number,
): Promise<ReadinessResult> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- Poll the same configured health endpoint
    const health = await probe(config, deadline - Date.now())
    // oxlint-disable-next-line no-await-in-loop -- Release the unused health response body
    await health?.body?.cancel().catch(() => undefined)
    if (health?.ok) return { ready: true, detail: 'ready' }
    if (Date.now() >= deadline)
      return {
        ready: false,
        detail:
          health === undefined ? 'health endpoint unreachable' : `health HTTP ${health.status}`,
      }
    // oxlint-disable-next-line no-await-in-loop -- Backoff between bounded readiness polls
    await sleep(Math.min(500, Math.max(50, deadline - Date.now())))
  }
}
