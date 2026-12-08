// afk remote: brute-force guard and one-time codes. npx tsx --test scripts/remote.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Guard, totpAt } from '../src/core/remote'

test('TOTP matches RFC 6238 (SHA-1, 6 digits)', () => {
  // RFC 6238 appendix B, secret "12345678901234567890" = base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ, T = 59 s -> step 1
  assert.equal(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082')
  assert.equal(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1111111109 / 30)), '081804')
})

test('5 failures lock an address for 15 min, every next lock twice as long, up to a day', () => {
  let now = 1_000_000
  const g = new Guard(() => {}, null, () => now)
  for (let i = 0; i < 4; i++) assert.equal(g.fail('1.2.3.4').lockMs, 0)
  assert.equal(g.fail('1.2.3.4').lockMs, 15 * 60_000)
  assert.ok(g.blocked('1.2.3.4', true) > 0)
  assert.equal(g.blocked('5.6.7.8', false), 0)
  now += 15 * 60_000 + 1
  assert.equal(g.blocked('1.2.3.4', false), 0)
  for (let i = 0; i < 4; i++) g.fail('1.2.3.4')
  assert.equal(g.fail('1.2.3.4').lockMs, 30 * 60_000)
  for (let k = 0; k < 10; k++) { now += 25 * 3600_000 - 1; for (let i = 0; i < 4; i++) g.fail('1.2.3.4'); g.fail('1.2.3.4') }
  assert.ok(g.blocked('1.2.3.4', false) <= 24 * 3600_000)
  g.ok('1.2.3.4')
  assert.equal(g.blocked('1.2.3.4', false), 0)
})

test('20 failures an hour from all addresses close sign-in to unknown devices only', () => {
  let now = 5_000_000
  const g = new Guard(() => {}, null, () => now)
  let global = false
  for (let i = 0; i < 20; i++) global = g.fail(`10.0.0.${i}`).global || global
  assert.ok(global)
  assert.ok(g.blocked('9.9.9.9', false) > 0, 'a new device waits')
  assert.equal(g.blocked('9.9.9.9', true), 0, 'a device that signed in before is not locked out')
  now += 3600_000 + 1
  assert.equal(g.blocked('9.9.9.9', false), 0)
})

test('lock state survives a restart (saved and loaded)', () => {
  let saved: any = null
  const now = () => 7_000_000
  const g = new Guard((f) => { saved = JSON.parse(JSON.stringify(f)) }, null, now)
  for (let i = 0; i < 5; i++) g.fail('1.1.1.1')
  const g2 = new Guard(() => {}, saved, now)
  assert.ok(g2.blocked('1.1.1.1', false) > 0)
})
