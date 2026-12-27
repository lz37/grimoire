import { expect, it } from 'vitest'

import { ActivationLedger } from '#arcanist/runtime/activation'

it('wakes waiters only for the current activation and only once at completion', () => {
  const ledger = new ActivationLedger()
  const old = ledger.begin('child', 'parent')
  ledger.removeParent('parent')
  const current = ledger.begin('child', 'parent')
  const wakes: (string | undefined)[] = []
  const stop = ledger.onChange(() => {
    wakes.push(ledger.get('child')?.status)
  })

  ledger.settle(old, { stopReason: 'error', diagnostic: 'stale result' })
  ledger.settle(current, { stopReason: 'completed', text: 'current answer' })
  ledger.settle(current, { stopReason: 'error', diagnostic: 'duplicate result' })
  stop()

  expect(wakes).toEqual(['completed'])
  expect(ledger.get('child')).toMatchObject({
    status: 'completed',
    stopReason: 'completed',
    text: 'current answer',
  })
})
