// afk remote: brute-force guard and one-time codes. npx tsx --test scripts/remote.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, createHmac } from 'node:crypto'
import { Guard, gateKeyHash, harnessCookie, newGateKey, totpAt } from '../src/core/remote'

test('TOTP matches RFC 6238 (SHA-1, 6 digits)', () => {
  // RFC 6238 appendix B, secret "12345678901234567890" = base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ, T = 59 s -> step 1
  assert.equal(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082')
  assert.equal(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1111111109 / 30)), '081804')
})

test('3 failures lock an address for an hour, every next lock twice as long, up to a day', () => {
  let now = 1_000_000
  const g = new Guard(() => {}, null, () => now)
  for (let i = 0; i < 2; i++) assert.equal(g.fail('1.2.3.4').lockMs, 0)
  assert.equal(g.fail('1.2.3.4').lockMs, 60 * 60_000)
  assert.ok(g.blocked('1.2.3.4', true) > 0, 'a known device from a locked address waits too')
  assert.equal(g.blocked('5.6.7.8', false), 0)
  now += 60 * 60_000 + 1
  assert.equal(g.blocked('1.2.3.4', false), 0)
  for (let i = 0; i < 2; i++) g.fail('1.2.3.4')
  assert.equal(g.fail('1.2.3.4').lockMs, 2 * 60 * 60_000)
  for (let k = 0; k < 10; k++) { now += 25 * 3600_000 - 1; for (let i = 0; i < 2; i++) g.fail('1.2.3.4'); g.fail('1.2.3.4') }
  assert.ok(g.blocked('1.2.3.4', false) <= 24 * 3600_000)
  g.ok('1.2.3.4')
  assert.equal(g.blocked('1.2.3.4', false), 0)
})

test('10 failures an hour from all addresses close sign-in to unknown devices only', () => {
  let now = 5_000_000
  const g = new Guard(() => {}, null, () => now)
  let global = false
  for (let i = 0; i < 10; i++) global = g.fail(`10.0.0.${i}`).global || global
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
  for (let i = 0; i < 3; i++) g.fail('1.1.1.1')
  const g2 = new Guard(() => {}, saved, now)
  assert.ok(g2.blocked('1.1.1.1', false) > 0)
})

test('entry key: 4 groups of 5 without look-alikes, about 100 bits; case, dashes and spaces do not matter', () => {
  const k = newGateKey()
  assert.match(k, /^[a-km-np-z2-9]{5}(-[a-km-np-z2-9]{5}){3}$/)
  assert.notEqual(newGateKey(), k)
  const h = gateKeyHash(k)
  assert.equal(gateKeyHash(k.toUpperCase()), h)
  assert.equal(gateKeyHash(k.replace(/-/g, '')), h)
  assert.equal(gateKeyHash(k.replace(/-/g, '%20')), h)
  assert.notEqual(gateKeyHash(k.slice(0, -1) + (k.endsWith('a') ? 'b' : 'a')), h)
})

test('Harness sign-in cookie: named after the authority, v1 payload, HMAC-SHA256 like dsh-host-authentication-token', () => {
  const secret = Buffer.alloc(32, 7), now = 1_800_000_000_000
  const pair = harnessCookie(58516, secret, now)!
  const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]
  assert.equal(name, 'dsh-auth-' + createHash('sha256').update('127.0.0.1:58516').digest('base64url'))
  const [v, body, sig] = value.split('.')
  assert.equal(v, 'v1')
  assert.equal(sig, createHmac('sha256', secret).update(body).digest('base64url'))
  const p = JSON.parse(Buffer.from(body, 'base64url').toString())
  assert.deepEqual(Object.keys(p), ['version', 'authority', 'issuedAt', 'expiresAt'])
  assert.equal(p.version, 1); assert.equal(p.authority, '127.0.0.1:58516')
  assert.ok(p.issuedAt < now && p.expiresAt > now && p.expiresAt - p.issuedAt <= 30 * 86_400_000)
  assert.equal(harnessCookie(58516, null), null)
  assert.equal(harnessCookie(58516, Buffer.alloc(16)), null)
})
