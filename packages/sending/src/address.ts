import { SendingError } from '#sending/contract'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const DEPLOYMENT = /^[A-Za-z0-9_-]{1,48}$/u
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u

export function deploymentSchema(deployment: string): string {
  if (typeof deployment !== 'string' || !DEPLOYMENT.test(deployment)) {
    throw new SendingError('invalid')
  }
  // pg-boss permits at most 50 bytes. Quoting preserves case and hyphens without collisions.
  return `"gq${deployment}"`
}

export function checkIdentity(identity: string): void {
  if (typeof identity !== 'string' || !IDENTITY.test(identity)) throw new SendingError('invalid')
}

export function checkId(id: string): void {
  if (typeof id !== 'string' || !UUID.test(id)) throw new SendingError('invalid')
}

export function queueName(partition: string): string {
  if (
    typeof partition !== 'string' ||
    !partition ||
    !partition.isWellFormed() ||
    partition.includes('\0') ||
    Buffer.byteLength(partition) > 512
  ) {
    throw new SendingError('invalid')
  }
  return `delivery_${Buffer.from(partition).toString('base64url')}`
}
