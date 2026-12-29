import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unit(home: string, name: string, table: string) {
  const file = path.join(home, 'storages', `${name}.json`)
  const text = fs.readFileSync(file, 'utf8')
  const document: unknown = JSON.parse(text)
  assert(record(document) && record(document.unit) && document.unit.name === name)
  assert(record(document.tables))
  const records = document.tables[table]
  assert(record(records), `missing official JSON table ${name}.${table}`)
  return { file, document, header: document.unit, records }
}

export function localReleases(home: string): unknown {
  return Object.entries(unit(home, 'grimoire_releases', 'releases').records)
}

export function breakLocalJournal(home: string): void {
  const { file, document, header } = unit(home, 'grimoire_releases', 'releases')
  assert.equal(header.version, 1, 'expected one v1 release unit')
  header.version = 0
  fs.writeFileSync(file, `${JSON.stringify(document)}\n`)
}

export function removeLocalAccess(home: string, id: string): void {
  const { file, document, records } = unit(home, 'grimoire_agents', 'agents')
  assert(Object.hasOwn(records, id), 'expected exactly one managed grant')
  delete records[id]
  fs.writeFileSync(file, `${JSON.stringify(document)}\n`)
}
