import { symbols } from '@deepseek-ai/cordis'

function identity(value: object): object {
  const original: unknown = Reflect.get(value, symbols.original)
  return (typeof original === 'object' && original !== null) || typeof original === 'function'
    ? identity(original)
    : value
}

/** Cordis traces each service access through a fresh proxy; keep the scoped views for calls. */
export function sameCordisIdentity(expected: object, current: object | undefined): boolean {
  return current === expected || (current !== undefined && identity(current) === identity(expected))
}
