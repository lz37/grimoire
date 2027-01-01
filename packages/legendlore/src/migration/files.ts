import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'

export const MAX_FILE_BYTES = 8 * 1024 * 1024
export const MAX_DOCUMENTS = 1024
export const MAX_FACTS_PER_DOCUMENT = 512

/** CLI errors are safe to display without any input values or upstream diagnostics. */
export class MigrationError extends Error {}

export function readBounded(path: string, maximum = MAX_FILE_BYTES): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maximum)
      throw new MigrationError('Input is not a bounded file')
    const bytes = Buffer.allocUnsafe(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (n === 0) break
      offset += n
    }
    if (offset !== info.size) throw new MigrationError('Input changed while it was being read')
    return bytes.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function field(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || value.trim() === '') return false
  for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) < 32) return false
  return true
}

export function segment(value: unknown): value is string {
  return field(value) && value !== '.' && value !== '..' && !/[\\/]/u.test(value)
}

export function hexDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
}

export function logicalSpace(value: unknown): value is string {
  return field(value) && (value === 'global' || /^(?:node|project):[^:]+$/u.test(value))
}

export function date(value: unknown): value is string {
  return field(value) && /^\d{4}-\d\d-\d\dT/u.test(value) && Number.isFinite(Date.parse(value))
}

export function json(path: string, maximum?: number): unknown {
  try {
    return JSON.parse(readBounded(path, maximum).toString('utf8'))
  } catch {
    throw new MigrationError('Cannot read bounded migration JSON')
  }
}
