// Let's Encrypt certificate for the remote-access gateway, proved by DNS (dns-01) through the Cloudflare API, so no
// port 80 / 443 is needed. A minimal ACME client (RFC 8555) on node:crypto: account key P-256 (ES256), the CSR from
// openssl (already needed by afk remote). The Cloudflare token is kept encrypted with Windows DPAPI (this user only).
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync, sign, X509Certificate, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { promises as dnsPromises } from 'node:dns'
import { join } from 'node:path'

export const LE_PROD = 'https://acme-v02.api.letsencrypt.org/directory'
export const LE_STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory'
const CF = 'https://api.cloudflare.com/client/v4'

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url')

// ---------------------------------------------------------------- DPAPI (CurrentUser)

function ps(script: string, input: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf8', windowsHide: true }).trim()
}
export function protect(secret: string): string {
  return ps("Add-Type -AssemblyName System.Security; $s = [Console]::In.ReadToEnd(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s), $null, 'CurrentUser'))", secret)
}
export function unprotect(blob: string): string {
  return ps("Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser'))", blob)
}

// ---------------------------------------------------------------- Cloudflare DNS

async function cf<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(CF + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const j = await r.json().catch(() => ({})) as { success?: boolean; result?: T; errors?: { message: string }[] }
  if (!r.ok || !j.success) throw new Error(`Cloudflare ${method} ${path.split('?')[0]}: ${j.errors?.map((e) => e.message).join('; ') || `HTTP ${r.status}`}`)
  return j.result as T
}

/** The zone holding the name (ai.example.ru -> example.ru), checked with the token; throws with a reason a person can act on. */
export async function cfZone(token: string, host: string): Promise<{ id: string; name: string; ns: string[] }> {
  const parts = host.split('.')
  for (let i = 0; i < parts.length - 1; i++) {
    const name = parts.slice(i).join('.')
    const z = await cf<{ id: string; name: string; name_servers?: string[] }[]>(token, 'GET', `/zones?name=${encodeURIComponent(name)}`)
    if (z.length) return { id: z[0].id, name: z[0].name, ns: z[0].name_servers ?? [] }
  }
  throw new Error(`токен не видит зону для ${host}: нужен токен с правом Zone → DNS → Edit на эту зону`)
}

/**
 * The TXT values of `name` straight from the zone's own name servers (what Let's Encrypt asks too). Not DNS over HTTPS
 * and not the system resolver: a VPN or a filter may intercept those (seen: a TLS-intercepted DoH, a fake-IP DNS).
 * null = the servers could not be asked at all.
 */
async function authoritativeTxt(name: string, nameServers: string[]): Promise<string[] | null> {
  const ips: string[] = []
  for (const ns of nameServers) ips.push(...await dnsPromises.resolve4(ns).catch(() => [] as string[]))
  if (!ips.length) return null
  const r = new dnsPromises.Resolver({ timeout: 3000, tries: 2 })
  r.setServers(ips)
  try { return (await r.resolveTxt(name)).map((x) => x.join('')) } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENODATA' || code === 'ENOTFOUND' ? [] : null
  }
}

// ---------------------------------------------------------------- ACME

interface Jwk { crv: string; kty: string; x: string; y: string }

export class Acme {
  private nonce = ''
  private kid = ''
  private dir: Record<string, string> = {}
  private jwk: Jwk
  constructor(private directory: string, private key: KeyObject) {
    const j = key.export({ format: 'jwk' }) as Record<string, string>
    this.jwk = { crv: j.crv, kty: j.kty, x: j.x, y: j.y }
  }
  get thumbprint(): string {
    return b64u(createHash('sha256').update(JSON.stringify({ crv: this.jwk.crv, kty: this.jwk.kty, x: this.jwk.x, y: this.jwk.y })).digest())
  }
  async init(): Promise<void> {
    this.dir = await (await fetch(this.directory)).json() as Record<string, string>
    const r = await fetch(this.dir.newNonce, { method: 'HEAD' })
    this.nonce = r.headers.get('replay-nonce') ?? ''
  }
  async post(url: string, payload: unknown, accept = 'application/json'): Promise<{ status: number; headers: Headers; body: any; text: string }> {
    for (let attempt = 0; ; attempt++) {
      const prot = { alg: 'ES256', nonce: this.nonce, url, ...(this.kid ? { kid: this.kid } : { jwk: this.jwk }) }
      const p64 = b64u(JSON.stringify(prot))
      const pay = payload === '' ? '' : b64u(JSON.stringify(payload))
      const sig = sign('sha256', Buffer.from(`${p64}.${pay}`), { key: this.key, dsaEncoding: 'ieee-p1363' })
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/jose+json', accept }, body: JSON.stringify({ protected: p64, payload: pay, signature: b64u(sig) }) })
      this.nonce = r.headers.get('replay-nonce') ?? this.nonce
      const text = await r.text()
      let body: any = null
      try { body = JSON.parse(text) } catch { /* the certificate is PEM */ }
      if (r.status === 400 && body?.type === 'urn:ietf:params:acme:error:badNonce' && attempt < 3) continue
      if (r.status >= 400) throw new Error(`ACME ${url.split('/').slice(-2).join('/')}: ${body?.detail ?? text.slice(0, 200)}`)
      return { status: r.status, headers: r.headers, body, text }
    }
  }
  async account(): Promise<void> {
    // no contact address: nothing personal goes to the CA (expiry mails are not needed, the gateway renews itself)
    const r = await this.post(this.dir.newAccount, { termsOfServiceAgreed: true })
    this.kid = r.headers.get('location') ?? ''
  }
  async poll(url: string, until: (b: any) => boolean, what: string, ms = 120_000): Promise<any> {
    const t0 = Date.now()
    for (;;) {
      const r = await this.post(url, '')
      if (until(r.body)) return r.body
      if (r.body?.status === 'invalid') throw new Error(`${what}: ${JSON.stringify(r.body?.error ?? r.body?.challenges?.find((c: any) => c.error)?.error ?? r.body).slice(0, 300)}`)
      if (Date.now() - t0 > ms) throw new Error(`${what}: нет ответа за ${ms / 1000} с`)
      await new Promise((res) => setTimeout(res, 3000))
    }
  }
  get newOrder(): string { return this.dir.newOrder }
}

function opensslPath(): string {
  for (const c of ['C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) if (existsSync(c)) return c
  return 'openssl'
}

/**
 * Gets a certificate for `host` into dir/tls.key + dir/tls.crt (full chain). The account key is kept in dir/acme.key.
 * say() reports progress in Russian.
 */
export async function obtainCertificate(o: { dir: string; host: string; token: string; staging?: boolean; say?: (s: string) => void }): Promise<{ notAfter: Date }> {
  const say = o.say ?? (() => {})
  const accFile = join(o.dir, o.staging ? 'acme-staging.key' : 'acme.key')
  if (!existsSync(accFile)) writeFileSync(accFile, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const acme = new Acme(o.staging ? LE_STAGING : LE_PROD, createPrivateKey(readFileSync(accFile)))
  const zone = await cfZone(o.token, o.host)
  say(`зона Cloudflare ${zone.name}`)
  await acme.init()
  await acme.account()
  const ord = await acme.post(acme.newOrder, { identifiers: [{ type: 'dns', value: o.host }] })
  const orderUrl = ord.headers.get('location') ?? ''
  const order = ord.body
  for (const authUrl of order.authorizations as string[]) {
    const auth = (await acme.post(authUrl, '')).body
    if (auth.status === 'valid') continue
    const ch = (auth.challenges as any[]).find((c) => c.type === 'dns-01')
    if (!ch) throw new Error('Let\'s Encrypt не предложил проверку через DNS')
    const value = b64u(createHash('sha256').update(`${ch.token}.${acme.thumbprint}`).digest())
    const name = `_acme-challenge.${auth.identifier.value}`
    const rec = await cf<{ id: string }>(o.token, 'POST', `/zones/${zone.id}/dns_records`, { type: 'TXT', name, content: value, ttl: 60, comment: 'AFKLLM remote: ACME, removed after the check' })
    try {
      say(`запись ${name} добавлена, жду, пока DNS её покажет`)
      const t0 = Date.now()
      for (;;) {
        const got = await authoritativeTxt(name, zone.ns)
        if (got?.includes(value)) break
        // Cloudflare publishes a record on all its servers in seconds. From here DNS may not tell the truth: a VPN
        // that takes over port 53 answers itself and keeps a cached "no such record". So after 30 s go on anyway.
        if (Date.now() - t0 > 30_000) { say('DNS отсюда не подтвердил запись (VPN или фильтр DNS?), продолжаю: Cloudflare публикует её за секунды'); break }
        await new Promise((r) => setTimeout(r, 3000))
      }
      await new Promise((r) => setTimeout(r, 5000)) // all of the zone's servers
      await acme.post(ch.url, {})
      say('Let\'s Encrypt проверяет запись')
      await acme.poll(authUrl, (b) => b?.status === 'valid', 'проверка домена')
    } finally {
      await cf(o.token, 'DELETE', `/zones/${zone.id}/dns_records/${rec.id}`).catch(() => say('не удалось удалить TXT-запись: удали её в Cloudflare сам'))
    }
  }
  // the server key and its CSR
  const keyFile = join(o.dir, 'tls.key.new')
  writeFileSync(keyFile, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const csr = execFileSync(opensslPath(), ['req', '-new', '-key', keyFile, '-subj', `/CN=${o.host}`, '-addext', `subjectAltName=DNS:${o.host}`, '-outform', 'DER'], { windowsHide: true })
  await acme.post(order.finalize, { csr: b64u(csr) })
  const done = await acme.poll(orderUrl, (b) => b?.status === 'valid' && b?.certificate, 'выпуск сертификата')
  const pem = (await acme.post(done.certificate, '', 'application/pem-certificate-chain')).text
  const notAfter = new Date(new X509Certificate(pem).validTo)
  const suffix = o.staging ? '.staging' : ''
  writeFileSync(join(o.dir, `tls${suffix}.crt`), pem)
  writeFileSync(join(o.dir, `tls${suffix}.key`), readFileSync(keyFile))
  rmSync(keyFile, { force: true })
  return { notAfter }
}

/** Days the certificate in `file` is still valid (negative: expired), or null without one. */
export function certDaysLeft(file: string): number | null {
  try { return (new Date(new X509Certificate(readFileSync(file)).validTo).getTime() - Date.now()) / 86_400_000 } catch { return null }
}
