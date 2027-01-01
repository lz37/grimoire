#!/usr/bin/env node
import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { ProviderError } from '#legendlore/common/remote'
import { originMarker } from '#legendlore/common/source-domain'
import { loadMigrationCatalog } from '#legendlore/migration/catalog'
import { readMigrationConfig } from '#legendlore/migration/config'
import { MigrationError, segment } from '#legendlore/migration/files'
import {
  CATALOG_NAME,
  existingBytes,
  openJournal,
  publishPrivate,
} from '#legendlore/migration/journal'
import { readUnsentOriginal } from '#legendlore/migration/ledger'
import { buildPlan, evaluate, report } from '#legendlore/migration/plan'
import { openHindsightMigration } from '#legendlore/providers/hindsight/migration'

import type { MigrationConfig } from '#legendlore/migration/config'
import type { MigrationPlan, Outcome } from '#legendlore/migration/plan'
import type { MigrationProvider } from '#legendlore/migration/provider'

const HELP = `Usage: legendlore-migrate [plan|apply|resume|verify|rollback|handoff] --config FILE

  plan (default), verify        Read-only inspection; print aggregate counts
  apply, resume                 Checkpoint a batch; publish after the last batch
  rollback                      Remove only this run's catalog; keep backups and journal
  handoff --task OLD_SOURCE_ID  Stage exactly one proven-unsent retain for operator review

  --stopped                     Required for apply, resume, rollback and handoff:
                                old writers stopped, consistent backups frozen
  --batch N                     Apply/resume at most N cases (default 20; maximum 100)
  --help                        Show this help
`

const DEFAULT_BATCH = 20

/** A private, one-item transfer for a trusted operator, not a queue message or a grant. */
export interface MigrationHandoff {
  readonly version: 1
  readonly id: string
  readonly namespace: string
  readonly space: string
  readonly origin: string
  readonly action: 'retain'
  readonly text: string
}

function commandLine(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        stopped: { type: 'boolean' },
        batch: { type: 'string' },
        task: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch {
    throw new MigrationError('Invalid migration arguments; use --help')
  }
}

async function handoff(
  config: MigrationConfig,
  plan: MigrationPlan,
  task: string,
  provider: MigrationProvider,
  signal: AbortSignal,
) {
  const selected = plan.handoffs.filter(({ source }) => source.ref.id === task)
  const item = selected[0]
  const operationId = item?.source.operationId
  if (selected.length !== 1 || item === undefined || operationId == null)
    throw new MigrationError('Task is not a uniquely mapped, proven-unsent legacy retain')
  const journal = openJournal(config, false)
  try {
    return await journal.transaction(async () => {
      if (journal.run(plan.fingerprint).phase !== 'published')
        throw new MigrationError('Publish the migration catalog before issuing a handoff')
      const id = createHmac('sha256', config.domain.sourceKey)
        .update(
          JSON.stringify([
            'legendlore-migration-handoff-v1',
            config.domain.namespace,
            config.target.bank,
            item.space,
            item.source.ref,
            item.source.revision,
          ]),
        )
        .digest('hex')
      const path = join(config.stateDirectory, `handoff-${id}.json`)
      if (journal.handedOff(id)) return { staged: 0, alreadyStaged: 1 }
      const text = readUnsentOriginal(item.input, item.source)
      if (text === undefined)
        throw new MigrationError('Unsent original is missing or outside the handoff size limit')
      const ticket: MigrationHandoff = {
        version: 1,
        id,
        namespace: config.domain.namespace,
        space: item.space,
        origin: originMarker(config.domain, item.origin),
        action: 'retain',
        text,
      }
      const bytes = JSON.stringify(ticket) + '\n'
      const existing = existingBytes(path)
      if (existing !== undefined) {
        if (!existing.equals(Buffer.from(bytes)))
          throw new MigrationError('Refusing to replace an unowned handoff ticket')
        // The file can survive a process crash before its journal transaction commits.
        journal.recordHandoff(id)
        return { staged: 0, alreadyStaged: 1 }
      }
      const operation = await provider.readOperation(
        { bank: item.source.ref.bank, operationId },
        signal,
      )
      if (operation !== 'absent' || !(await provider.isAbsent(item.source.ref, signal)))
        throw new MigrationError('Task may have been dispatched; reconcile it without resending')
      signal.throwIfAborted()
      publishPrivate(config.stateDirectory, path, bytes)
      journal.recordHandoff(id)
      return { staged: 1, alreadyStaged: 0 }
    })
  } finally {
    journal.close()
  }
}

/** CLI runner; all paths and content stay behind the process boundary. */
export async function runMigration(
  args: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
): Promise<string> {
  const { values, positionals } = commandLine(args)
  if (values.help === true) return HELP
  const command = positionals[0] ?? 'plan'
  if (
    !['plan', 'apply', 'resume', 'verify', 'rollback', 'handoff'].includes(command) ||
    positionals.length > 1 ||
    values.config === undefined ||
    (command === 'handoff') !== (values.task !== undefined) ||
    (values.task !== undefined && !segment(values.task)) ||
    (values.batch !== undefined && command !== 'apply' && command !== 'resume')
  )
    throw new MigrationError('Invalid migration arguments; use --help')
  if (command !== 'plan' && command !== 'verify' && values.stopped !== true)
    throw new MigrationError(
      'Confirm old writers are stopped and the snapshots are frozen with --stopped',
    )
  const batch = values.batch === undefined ? DEFAULT_BATCH : Number(values.batch)
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > 100)
    throw new MigrationError('Migration batch size must be between 1 and 100')
  signal.throwIfAborted()
  const config = readMigrationConfig(values.config, env)
  if (command === 'rollback') {
    const journal = openJournal(config, false)
    try {
      return JSON.stringify(
        await journal.transaction(() => {
          const { fingerprint } = journal.run()
          const output = journal.catalog(journal.outcomes(fingerprint))
          return { state: 'rolledBack', catalogsRemoved: Number(journal.rollback(output.bytes)) }
        }),
      )
    } finally {
      journal.close()
    }
  }
  const provider = openHindsightMigration(config.providerOptions)
  if (command === 'verify') {
    const catalog = loadMigrationCatalog(
      join(config.stateDirectory, CATALOG_NAME),
      config.domain,
      config.target,
    )
    return JSON.stringify(await catalog.verify(provider, signal))
  }
  const plan = buildPlan(config)
  if (command === 'handoff' && values.task !== undefined)
    return JSON.stringify(await handoff(config, plan, values.task, provider, signal))
  if (command === 'plan') {
    const outcomes: Outcome[] = []
    while (outcomes.length < plan.work.length) {
      // oxlint-disable-next-line no-await-in-loop -- Keep pending operation dependencies and proof requests ordered.
      outcomes.push(await evaluate(plan, config, outcomes.length, outcomes, provider, signal))
    }
    return JSON.stringify({ state: 'preview', ...report(plan, outcomes) })
  }
  const journal = openJournal(config, command === 'apply')
  try {
    // Persist the plan before its first remote read, even if no case settles before interruption.
    await journal.transaction(() => journal.run(plan.fingerprint, true))
    const outcomes = await journal.transaction(async () => {
      const { fingerprint, phase } = journal.run(plan.fingerprint)
      if (phase === 'rolledBack')
        throw new MigrationError('This run was rolled back; use a fresh private state directory')
      const settled = journal.outcomes(fingerprint)
      if (
        settled.length > plan.work.length ||
        (phase === 'published' && settled.length !== plan.work.length)
      )
        throw new MigrationError('Migration checkpoint does not match the frozen plan')
      const end = Math.min(settled.length + batch, plan.work.length)
      while (settled.length < end) {
        const index = settled.length
        // oxlint-disable-next-line no-await-in-loop -- Each source settles before the next, with batch-atomic checkpoints.
        const outcome = await evaluate(plan, config, index, settled, provider, signal)
        journal.record(fingerprint, index, outcome)
        settled.push(outcome)
      }
      signal.throwIfAborted()
      return settled
    })
    if (outcomes.length < plan.work.length)
      return JSON.stringify({ state: 'incomplete', ...report(plan, outcomes) })
    const output = journal.catalog(outcomes)
    await journal.transaction(() => {
      if (journal.run(plan.fingerprint).phase === 'rolledBack')
        throw new MigrationError('This run was rolled back')
      signal.throwIfAborted()
      journal.publish(output.bytes)
    })
    return JSON.stringify({
      state: 'published',
      ...report(plan, outcomes),
      adoptedSources: output.adopted,
      conflictingSources: output.conflicting,
    })
  } finally {
    journal.close()
  }
}

if (import.meta.main) {
  const stop = new AbortController()
  const interrupt = () => stop.abort()
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)])
  try {
    process.stdout.write(
      (await runMigration(process.argv.slice(2), process.env, signal)).trimEnd() + '\n',
    )
  } catch (error) {
    const message = signal.aborted
      ? 'Migration interrupted; any committed checkpoints are preserved'
      : error instanceof MigrationError
        ? error.message
        : error instanceof ProviderError
          ? `Provider proof failed (${error.kind})`
          : 'Migration failed; check the private inputs, state directory and configured provider'
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}
