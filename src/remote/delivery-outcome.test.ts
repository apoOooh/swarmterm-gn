import { expect, test } from 'vitest'
import { DeliveryError, deliveryOutcome } from './delivery-error'
import { notSent, leftOnPc } from './protocol'

test('delivery status takes priority over wording and supports older desktops', () => {
  expect(notSent({ delivery: 'unknown', error: 'Not sent' })).toBe(false)
  expect(notSent({ delivery: 'unsent', error: 'Offline' })).toBe(true)
  expect(notSent({ delivery: 'sent' })).toBe(false)
  expect(leftOnPc({ delivery: 'left', error: 'Draft remains' })).toBe(true)
  expect(leftOnPc({ delivery: 'unknown', error: 'Enter was not sent.' })).toBe(false)
  expect(leftOnPc({ error: 'Enter was not sent.' })).toBe(true)
  expect(notSent({ error: 'No text sent.' })).toBe(true)
  expect(notSent({ error: 'Delivery uncertain.' })).toBe(false)
})

test('unknown failures cannot authorize repeating an action', () => {
  expect(deliveryOutcome(new Error('Not sent'))).toBe('unknown')
  expect(deliveryOutcome(new DeliveryError('held'))).toBe('unsent')
  expect(deliveryOutcome(new DeliveryError('unproven'))).toBe('left')
  expect(deliveryOutcome(new DeliveryError('hidden'))).toBe('unknown')
})
