import { sleep } from 'e2e/harness/wait'

import type { RealHindsightConfig } from './arms.ts'

export interface ReadinessResult {
  readonly ready: boolean
  readonly detail: string
}

async function probe(
  base: string,
  path: string,
  timeoutMs: number,
  apiKey: string | undefined,
): Promise<Response | undefined> {
  try {
    return await fetch(`${base}${path}`, {
      method: 'GET',
      headers: apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(Math.min(3000, Math.max(250, timeoutMs))),
    })
  } catch {
    return undefined
  }
}

/**
 * Poll the explicitly configured isolated local Hindsight deployment until its
 * readiness and API version match 1.3.0. Never falls back to a fixture or cloud URL.
 */
export async function waitForHindsight(
  config: RealHindsightConfig,
  timeoutMs: number,
): Promise<ReadinessResult> {
  const deadline = Date.now() + timeoutMs
  let last = 'not probed'
  for (;;) {
    const remaining = deadline - Date.now()
    // oxlint-disable-next-line no-await-in-loop -- Probe health before deciding whether to fetch version
    const health = await probe(config.url, '/health/ready', remaining, config.apiKey)
    if (health === undefined) {
      last = 'health endpoint unreachable'
    } else if (!health.ok) {
      last = `health HTTP ${health.status}`
      // oxlint-disable-next-line no-await-in-loop -- Release failed health body before the next poll
      await health.body?.cancel().catch(() => undefined)
    } else {
      // oxlint-disable-next-line no-await-in-loop -- Release healthy body before requesting version
      await health.body?.cancel().catch(() => undefined)
      // oxlint-disable-next-line no-await-in-loop -- Fetch version only after health readiness succeeds
      const version = await probe(config.url, '/version', remaining, config.apiKey)
      if (version === undefined) {
        last = 'version endpoint unreachable'
      } else if (!version.ok) {
        last = `version HTTP ${version.status}`
        // oxlint-disable-next-line no-await-in-loop -- Release failed version body before backoff
        await version.body?.cancel().catch(() => undefined)
      } else {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Parse version body before deciding readiness
          const parsed: unknown = await version.json()
          const api =
            typeof parsed === 'object' && parsed !== null && 'api_version' in parsed
              ? parsed.api_version
              : undefined
          const features =
            typeof parsed === 'object' &&
            parsed !== null &&
            'features' in parsed &&
            typeof parsed.features === 'object' &&
            parsed.features !== null
              ? parsed.features
              : undefined
          const observations =
            features !== undefined && 'observations' in features ? features.observations : undefined
          if (api === '1.3.0' && typeof observations === 'boolean')
            return { ready: true, detail: 'ready (Hindsight 1.3.0)' }
          last =
            api === '1.3.0'
              ? 'Hindsight /version lacks boolean features.observations'
              : 'unexpected Hindsight api_version'
        } catch {
          last = 'invalid version response'
        }
      }
    }
    if (Date.now() >= deadline) return { ready: false, detail: last }
    // oxlint-disable-next-line no-await-in-loop -- Backoff between bounded readiness polls
    await sleep(Math.min(500, Math.max(50, deadline - Date.now())))
  }
}
