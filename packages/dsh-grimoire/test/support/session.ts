import { Context } from '@deepseek-ai/cordis'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'

/** Bind detached test sessions to a memory-only data service. */
class FixtureSessionData extends SessionDataService {
  detached(
    header: SessionHeader,
    seed: readonly SessionEvent[] | undefined,
    inheritedEventCount: SessionLogOffset | undefined,
  ): ArraySessionData {
    const log = checkSessionLog(header.id, header, seed, inheritedEventCount, 'snapshot')
    return new ArraySessionData(log, this)
  }

  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<ArraySessionData> {
    return this.detached(header, options.seed, options.inheritedEventCount)
  }

  override async open(id: SessionId): Promise<never> {
    throw new Error(`detached test session ${id} has no backing storage`)
  }
}

const sessionData = new FixtureSessionData(new Context())

export function sessionFixture(
  header: SessionHeader,
  options: {
    readonly mode?: 'create' | 'restore'
    readonly seed?: readonly SessionEvent[]
    readonly inheritedEventCount?: SessionLogOffset
  } = {},
): Session {
  const data = sessionData.detached(header, options.seed, options.inheritedEventCount)
  return Session.fromData(data, { mode: options.mode ?? 'create' })
}
