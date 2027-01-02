import { dirname, resolve } from 'node:path'

import { parseSourceDomain } from '#legendlore/common/source-domain'
import {
  field,
  json,
  logicalSpace,
  MAX_DOCUMENTS,
  MigrationError,
  object,
  segment,
} from '#legendlore/migration/files'

import type { SourceDomain } from '#legendlore/common/source-domain'
import type { MigrationCatalogTarget } from '#legendlore/migration/catalog'

interface Rule {
  readonly from: string
  readonly to: string
  readonly origin: string
}

interface SourceInput {
  readonly bank: string
  readonly rules: readonly Rule[]
  readonly globalDocuments: ReadonlySet<string>
}

export interface LedgerInput extends SourceInput {
  readonly kind: 'grimoire'
  readonly ledger: string
  readonly bankMode: 'shared' | 'per-space'
}

export interface OmpInput extends SourceInput {
  readonly kind: 'omp'
  readonly documents: readonly string[]
  readonly events: readonly string[]
  readonly operations?: string
}

export type MigrationInput = LedgerInput | OmpInput

export interface MigrationConfig {
  readonly stateDirectory: string
  readonly domain: SourceDomain
  readonly target: MigrationCatalogTarget
  readonly providerOptions: Readonly<Record<string, unknown>>
  readonly inputs: readonly MigrationInput[]
}

function invalid(): never {
  throw new MigrationError('Invalid migration configuration')
}

function environment(name: unknown, env: Readonly<NodeJS.ProcessEnv>): string {
  if (typeof name !== 'string' || !/^[A-Z_][A-Z_0-9]*$/u.test(name) || !env[name])
    throw new MigrationError('A required migration environment variable is missing')
  return env[name]
}

function paths(value: unknown, root: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_DOCUMENTS) invalid()
  const accepted: string[] = []
  for (const path of value) {
    if (!field(path)) invalid()
    accepted.push(resolve(root, path))
  }
  if (new Set(accepted).size !== accepted.length) invalid()
  return accepted
}

function readInput(value: unknown, root: string, defaultOrigin: string): MigrationInput {
  if (
    !object(value) ||
    !segment(value.bank) ||
    !Array.isArray(value.rules) ||
    value.rules.length > MAX_DOCUMENTS
  )
    return invalid()
  const rules = value.rules.map((entry: unknown): Rule => {
    if (
      !object(entry) ||
      !field(entry.from) ||
      !logicalSpace(entry.to) ||
      Object.keys(entry).some((key) => key !== 'from' && key !== 'to' && key !== 'origin')
    )
      invalid()
    const origin = entry.origin ?? defaultOrigin
    if (!field(origin) || entry.from.includes('*')) invalid()
    return { from: entry.from, to: entry.to, origin }
  })
  const docs: unknown = value.globalDocuments ?? []
  if (!Array.isArray(docs) || docs.length > MAX_DOCUMENTS || !docs.every(segment)) invalid()
  const shared = { bank: value.bank, rules, globalDocuments: new Set(docs) }
  if (value.kind === 'grimoire') {
    if (
      !field(value.ledger) ||
      (value.bankMode !== undefined &&
        value.bankMode !== 'shared' &&
        value.bankMode !== 'per-space') ||
      Object.keys(value).some(
        (key) => !['kind', 'bank', 'rules', 'globalDocuments', 'ledger', 'bankMode'].includes(key),
      )
    )
      return invalid()
    return {
      ...shared,
      kind: 'grimoire',
      ledger: resolve(root, value.ledger),
      bankMode: value.bankMode ?? 'shared',
    }
  }
  if (
    value.kind !== 'omp' ||
    (value.operations !== undefined && !field(value.operations)) ||
    Object.keys(value).some(
      (key) =>
        !['kind', 'bank', 'rules', 'globalDocuments', 'documents', 'events', 'operations'].includes(
          key,
        ),
    )
  )
    return invalid()
  const documents = paths(value.documents, root)
  const events = paths(value.events, root)
  const operations = value.operations === undefined ? undefined : resolve(root, value.operations)
  if (documents.length + events.length === 0 && operations === undefined) invalid()
  return { ...shared, kind: 'omp', documents, events, operations }
}

export function readMigrationConfig(
  path: string,
  env: Readonly<NodeJS.ProcessEnv>,
): MigrationConfig {
  const input = json(path, 256 * 1024)
  if (
    !object(input) ||
    input.version !== 1 ||
    !field(input.stateDirectory) ||
    !field(input.defaultOrigin) ||
    !object(input.target) ||
    !Array.isArray(input.inputs) ||
    input.inputs.length === 0 ||
    input.inputs.length > 32 ||
    Object.keys(input).some(
      (key) => !['version', 'stateDirectory', 'defaultOrigin', 'target', 'inputs'].includes(key),
    )
  )
    invalid()
  for (const key of ['singleTagGuard', 'rawlessBankGuard'] as const) {
    if (Object.hasOwn(input.target, key)) {
      throw new MigrationError(
        `Remove target.${key} from the migration configuration; this option was removed and no guard attestation is used`,
      )
    }
  }
  const { url, bank, bankMode, namespace, writer, timeoutMs, apiKeyEnv, sourceKeyEnv } =
    input.target
  if (
    !field(url) ||
    !segment(bank) ||
    (bankMode !== undefined && bankMode !== 'shared' && bankMode !== 'per-space') ||
    !field(namespace) ||
    !field(writer) ||
    (timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 30_000)) ||
    Object.keys(input.target).some(
      (key) =>
        ![
          'url',
          'bank',
          'bankMode',
          'namespace',
          'writer',
          'timeoutMs',
          'apiKeyEnv',
          'sourceKeyEnv',
        ].includes(key),
    )
  )
    invalid()
  const mode = bankMode === undefined ? 'shared' : bankMode
  const apiKey = apiKeyEnv === undefined ? undefined : environment(apiKeyEnv, env)
  const sourceKey = environment(sourceKeyEnv, env)
  const domain = parseSourceDomain({ namespace, writer, sourceKey, apiKey })
  if (domain === undefined) invalid()
  const root = dirname(resolve(path))
  const defaultOrigin = input.defaultOrigin
  const inputs = input.inputs.map((source: unknown) => readInput(source, root, defaultOrigin))
  let artifacts = 0
  for (const source of inputs) {
    artifacts +=
      source.kind === 'grimoire'
        ? 1
        : source.documents.length + source.events.length + Number(source.operations !== undefined)
  }
  if (artifacts > MAX_DOCUMENTS)
    throw new MigrationError('Migration exceeds the offline artifact limit')
  return {
    domain,
    target: { bank, bankMode: mode },
    providerOptions: {
      url,
      bank,
      bankMode: mode,
      apiKey,
      timeoutMs,
      namespace,
      writer,
      sourceKey,
    },
    stateDirectory: resolve(root, input.stateDirectory),
    inputs,
  }
}
