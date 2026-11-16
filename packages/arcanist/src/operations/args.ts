import type { Json } from '#arcanist/domain/errors'
import type { ValidatedArgs } from '#arcanist/tools/pipeline'

function invariant(name: string, expected: string): never {
  throw new Error(`validated argument ${name} is not ${expected}`)
}

export function requiredString(args: ValidatedArgs, name: string): string {
  const value = args[name]
  if (typeof value !== 'string') invariant(name, 'a string')
  return value
}

export function optionalString(args: ValidatedArgs, name: string): string | undefined {
  const value = args[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string') invariant(name, 'a string')
  return value
}

export function requiredNumber(args: ValidatedArgs, name: string): number {
  const value = args[name]
  if (typeof value !== 'number') invariant(name, 'a number')
  return value
}

export function optionalNumber(args: ValidatedArgs, name: string): number | undefined {
  const value = args[name]
  if (value === undefined) return undefined
  if (typeof value !== 'number') invariant(name, 'a number')
  return value
}

export function optionalBoolean(args: ValidatedArgs, name: string): boolean | undefined {
  const value = args[name]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invariant(name, 'a boolean')
  return value
}

function isStrings(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

export function optionalStrings(args: ValidatedArgs, name: string): readonly string[] | undefined {
  const value = args[name]
  if (value === undefined) return undefined
  if (!isStrings(value)) invariant(name, 'a string array')
  return value
}

export function optionalObject(
  args: ValidatedArgs,
  name: string,
): Readonly<Record<string, Json>> | undefined {
  const value = args[name]
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invariant(name, 'an object')
  }
  return value
}
