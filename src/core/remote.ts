// afk remote — AFKLLM from a phone, a laptop or another PC over the internet, in a browser:
//   https://<your name>:<port>/   the DeepSeek Harness app running on this PC, in the browser: the same process, so
//                                  the same projects and chats, live on the PC and the phone at once (like Claude's
//                                  remote control); Harness pairs each new device itself (approved on the PC)
//
// What keeps strangers out:
//   - TLS with a Let's Encrypt certificate for the name (DNS check through Cloudflare, renewed by the gateway). A
//     connection that does not ask for exactly that name (scanners going by IP, no SNI) fails in the TLS handshake:
//     nothing of the gateway is shown. Requests with another Host header are refused too.
//   - Sign-in: login + password (scrypt) + a one-time code (TOTP; a code works once). Password and codes are set up
//     only on this PC (afk remote password), never over the web.
//   - Brute force: 5 failures from an address lock it out for 15 min, every next lock twice as long (up to a day);
//     20 failures an hour from all addresses close sign-in for an hour to every device that has not signed in
//     before (devices that did keep a device cookie, so an attacker cannot lock the owner out). Failures are kept on
//     disk across restarts; each sign-in costs ~0.1 s of scrypt and failures wait 0.8 s; one check at a time.
//   - Sessions: cookie __Host-afk (Secure, HttpOnly, SameSite=Strict) together with the device cookie, 3 days idle,
//     7 days at most. Every sign-in and every lockout pops up on this PC (Windows notification) and goes to the log.
//   - Behind the gateway, Harness' own device sign-in. The app and afk api listen on 127.0.0.1 only.
//   - The gateway logs sign-ins, never the content of what passes through it.
//
//   afk remote setup --host <name> [--port 31448]   firewall rule (one UAC prompt), removes the old WireGuard setup
//   afk remote cert [--staging] [--new-token]       Let's Encrypt certificate (asks for a Cloudflare API token once)
//   afk remote password                             login, password and one-time codes (QR code for the app)
//   afk remote serve                                the gateway (the desktop shortcuts start and stop it)
//   afk remote status | sessions | logout-all | off
import { execFileSync, spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecureContext, type SecureContext } from 'node:tls'
import QRCode from 'qrcode'
import { CONFIG_DIR } from './server'
import { certDaysLeft, cfZone, obtainCertificate, protect, unprotect } from './remote-acme'
import { ICON_SVG, LOGIN_HTML, MANIFEST } from './remote-web'

export const REMOTE_DIR = process.env.AFK_REMOTE_DIR || join(CONFIG_DIR, 'remote')
const LOG_DIR = join(CONFIG_DIR, 'logs')
const FW_GROUP = 'AFKLLM remote'
const OLD_TUNNEL = 'afk-wg' // the WireGuard setup of 0.5.6: removed by setup
const WG_EXE = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WireGuard', 'wireguard.exe')
const COOKIE = '__Host-afk'
const DEV_COOKIE = '__Host-afkdev'
const IDLE_MS = 3 * 24 * 3600_000
const MAX_AGE_MS = 7 * 24 * 3600_000
const GATE_COOKIE = '__Host-afkgate'
const LOCK_AFTER = 3
const LOCK_MS = 60 * 60_000
const LOCK_MAX_MS = 24 * 3600_000
const GLOBAL_LOCK_AFTER = 10
// the entry key: 20 letters and digits without look-alikes (l 1 o 0), about 100 bits, typed as xxxxx-xxxxx-xxxxx-xxxxx
const GATE_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'

interface State { host: string; port: number }
interface Auth { login: string; pass: string; totp: string; lastStep?: number }
interface Session { h: string; dev: string; ip: string; created: number; seen: number; ua?: string }
interface Device { h: string; created: number; seen: number; ua?: string; ips: string[] }
interface Fail { n: number; until: number; locks: number; last: number }
interface Fails { ips: Record<string, Fail>; recent: number[]; globalUntil: number }
/** The entry key (hash) and the browsers that opened it; no gate.json = no gate. */
interface Gate { h: string; created: number; tokens: { h: string; created: number; seen: number }[] }

const p = (f: string) => join(REMOTE_DIR, f)
const readJson = <T>(f: string): T | null => { try { return JSON.parse(readFileSync(p(f), 'utf8')) as T } catch { return null } }
function writeJson(f: string, v: unknown): void {
  const tmp = p(f + '.tmp')
  writeFileSync(tmp, JSON.stringify(v, null, 2))
  renameSync(tmp, p(f))
}
function log(msg: string): void {
  const line = `${new Date().toISOString()} ${msg}\n`
  process.stderr.write(line)
  try { mkdirSync(LOG_DIR, { recursive: true }); appendFileSync(join(LOG_DIR, 'remote.log'), line) } catch { /* log is best effort */ }
}
function loadState(): State {
  const s = readJson<State & { endpoint?: string }>('state.json')
  if (!s?.host) throw new Error('удалённый доступ не настроен: afk remote setup --host <имя>')
  return { host: s.host, port: s.port }
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export function newGateKey(): string {
  const bytes = randomBytes(20)
  const k = [...bytes].map((x) => GATE_ALPHABET[x & 31]).join('')
  return k.match(/.{5}/g)!.join('-')
}
/** The key as typed in the address bar: case, dashes and spaces do not matter. */
export const gateKeyHash = (typed: string) => sha('afk-gate:' + decodeURIComponent(typed).toLowerCase().replace(/[^a-z0-9]/g, ''))

/** A Windows notification on this PC (sign-ins, lockouts). */
function toast(title: string, body: string): void {
  if (process.platform !== 'win32' || process.env.AFK_REMOTE_NO_TOAST) return
  const x = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)
  const xml = `<toast><visual><binding template="ToastGeneric"><text>${x(title)}</text><text>${x(body)}</text></binding></visual></toast>`
  const script = [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$x.LoadXml('${xml.replace(/'/g, "''")}')`,
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
  ].join('\n')
  try {
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'ignore', detached: true })
    c.on('error', () => {})
    c.unref()
  } catch { /* no notification */ }
}

// ---------------------------------------------------------------- folder rights, admin steps

function userSid(): string {
  const sid = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim().split(',').pop()!.replace(/"/g, '')
  if (!/^S-1-5-21-[\d-]+$/.test(sid)) throw new Error(`не удалось узнать SID пользователя: ${sid}`)
  return sid
}
/** Only this Windows user, SYSTEM and Administrators may open the folder (by SID: a user named like the PC). */
function lockDown(dir: string): void {
  execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `*${userSid()}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'ignore' })
}
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`

/** Firewall rule for the gateway port (and removal of the old WireGuard tunnel), as administrator: one UAC prompt. */
function applyElevated(s: State | null): void {
  const done = p('apply.done')
  rmSync(done, { force: true })
  const svc = psq('WireGuardTunnel$' + OLD_TUNNEL)
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  if (Get-Service ${svc} -ErrorAction SilentlyContinue) {`,
    `    if (Test-Path ${psq(WG_EXE)}) { & ${psq(WG_EXE)} /uninstalltunnelservice ${OLD_TUNNEL} } else { & sc.exe stop ${svc} | Out-Null; & sc.exe delete ${svc} | Out-Null }`,
    `    for ($i = 0; $i -lt 50 -and (Get-Service ${svc} -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 200 }`,
    '  }',
    `  Get-NetFirewallRule -Group ${psq(FW_GROUP)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
    ...(s ? [`  New-NetFirewallRule -Group ${psq(FW_GROUP)} -DisplayName 'AFKLLM remote: gateway (TCP ${s.port})' -Direction Inbound -Protocol TCP -LocalPort ${s.port} -Action Allow -Profile Any | Out-Null`] : []),
    `  Set-Content -LiteralPath ${psq(done)} -Value 'ok'`,
    `} catch { Set-Content -LiteralPath ${psq(done)} -Value ('error: ' + $_.Exception.Message) }`,
  ].join('\r\n')
  const file = join(tmpdir(), `afk-remote-apply-${process.pid}.ps1`)
  writeFileSync(file, '\ufeff' + script)
  try {
    process.stderr.write('Windows попросит права администратора (брандмауэр)...\n')
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${psq('"' + file + '"')}`], { stdio: 'inherit' })
  } finally { rmSync(file, { force: true }) }
  const r = existsSync(done) ? readFileSync(done, 'utf8').trim() : 'права администратора не даны'
  rmSync(done, { force: true })
  if (r !== 'ok') throw new Error(`брандмауэр не настроен: ${r}`)
}

// ---------------------------------------------------------------- password + one-time codes

function hashPassword(pw: string): string {
  const salt = randomBytes(16)
  const h = scryptSync(pw, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 << 20 })
  return `scrypt$15$${salt.toString('base64')}$${h.toString('base64')}`
}
function checkPassword(pw: string, stored: string): boolean {
  const [, n, salt, h] = stored.split('$')
  const want = Buffer.from(h, 'base64')
  const got = scryptSync(pw, Buffer.from(salt, 'base64'), want.length, { N: 1 << Number(n), r: 8, p: 1, maxmem: 64 << 20 })
  return timingSafeEqual(got, want)
}
const DUMMY_HASH = hashPassword(randomBytes(12).toString('hex')) // an unknown login costs the same scrypt

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function base32(buf: Buffer): string {
  let bits = 0, val = 0, out = ''
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5 } }
  if (bits) out += B32[(val << (5 - bits)) & 31]
  return out
}
function unbase32(s: string): Buffer {
  let bits = 0, val = 0
  const out: number[] = []
  for (const ch of s.replace(/=+$/, '')) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8 } }
  return Buffer.from(out)
}
export function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', unbase32(secret)).update(msg).digest()
  const o = h[h.length - 1] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
/** The step a code matches (now ± 30 s), not used before; null if none. */
function totpStep(secret: string, code: string, last = -1): number | null {
  const now = Math.floor(Date.now() / 30_000)
  for (const s of [now, now - 1, now + 1]) {
    if (s <= last) continue
    if (timingSafeEqual(Buffer.from(totpAt(secret, s)), Buffer.from(code.padEnd(6).slice(0, 6)))) return s
  }
  return null
}

// ---------------------------------------------------------------- terminal helpers

async function qr(text: string): Promise<string> {
  return QRCode.toString(text, { type: 'terminal', small: true, errorCorrectionLevel: 'M' })
}

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    process.stderr.write(question)
    if (!stdin.isTTY) return reject(new Error('нужен терминал: запусти команду в своём окне'))
    let buf = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { done(); return }
        if (ch === '\u0003') { cleanup(); process.stderr.write('\n'); reject(new Error('отменено')); return }
        if (ch === '\u0008' || ch === '\u007f') { if (buf) { buf = buf.slice(0, -1); if (!hidden) process.stderr.write('\b \b') } continue }
        buf += ch
        if (!hidden) process.stderr.write(ch)
      }
    }
    const cleanup = () => { stdin.off('data', onData); stdin.setRawMode(false); stdin.pause() }
    const done = () => { cleanup(); process.stderr.write('\n'); resolve(buf) }
    stdin.on('data', onData)
  })
}

// ---------------------------------------------------------------- commands

/** How to start afk again: the exe, or scripts\afk.cmd from the repo. */
function afkCommand(): { cmd: string; args: string[] } {
  if (/\.ts$/.test(process.argv[1] ?? '')) return { cmd: join(__dirname, '..', '..', 'scripts', 'afk.cmd'), args: [] }
  return { cmd: process.execPath, args: [] }
}

function setup(args: string[]): void {
  const arg = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined }
  mkdirSync(REMOTE_DIR, { recursive: true })
  lockDown(REMOTE_DIR)
  const old = readJson<Partial<State> & { endpoint?: string; peers?: unknown[] }>('state.json')
  const host = (arg('--host') ?? (old?.host || '')).toLowerCase()
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) throw new Error('afk remote setup --host <имя>, например ai.example.ru (A-запись на белый IP роутера)')
  const port = Number(arg('--port') ?? old?.port ?? 31448)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('порт 1024-65535')
  const s: State = { host, port }
  applyElevated(s)
  writeJson('state.json', s)
  // the WireGuard era: tunnel keys, the own CA and its certificate, tunnel-bound sessions
  for (const f of ['wg-server.key', `${OLD_TUNNEL}.conf`, 'ca.crt', 'server.crt', 'server.key']) rmSync(p(f), { force: true })
  if (old?.peers) writeJson('sessions.json', [])
  const afk = afkCommand()
  const vbq = (x: string) => '""' + x.replace(/"/g, '') + '""'
  writeFileSync(p('serve.vbs'), [
    "' AFKLLM: the remote access gateway (afk remote serve), started by scripts\\harness.ps1.",
    `CreateObject("WScript.Shell").Run "${[afk.cmd, ...afk.args, 'remote', 'serve'].map(vbq).join(' ')}", 0, False`,
    '',
  ].join('\r\n'))
  const auth = readJson<Auth>('auth.json')
  process.stderr.write([
    '',
    `Готово: брандмауэр пускает TCP ${port}${old?.peers ? ', туннель WireGuard и его правила удалены' : ''}.`,
    `Адрес: https://${host}:${port}/ (шлюз запускает ярлык «AFKLLM — запустить», останавливает «выключить всё»).`,
    '',
    'Дальше:',
    `  1. На роутере: проброс TCP ${port} → этот ПК, порт ${port}${old?.peers ? ' (старый проброс UDP 51947 можно убрать)' : ''}.`,
    `  2. В DNS: A-запись ${host} → белый IP роутера.`,
    !existsSync(p('tls.crt')) ? '  3. afk remote cert          сертификат Let\'s Encrypt (нужен API-токен Cloudflare)' : '',
    !auth?.login ? '  4. afk remote password      логин, пароль и одноразовые коды' : '',
    '',
  ].filter((x) => x !== '').join('\n') + '\n')
}

async function cert(args: string[]): Promise<void> {
  const s = loadState()
  let token = ''
  if (!args.includes('--new-token') && existsSync(p('cf.token'))) {
    try { token = unprotect(readFileSync(p('cf.token'), 'utf8')) } catch { token = '' }
  }
  if (!token) {
    process.stderr.write([
      'Нужен API-токен Cloudflare с одним правом: Zone → DNS → Edit, только на зону вашего домена.',
      'dash.cloudflare.com → My Profile → API Tokens → Create Token → шаблон «Edit zone DNS» → Zone Resources: ваш домен.',
      'Токен хранится зашифрованным (Windows DPAPI, только эта учётная запись) и нужен для продления раз в ~60 дней.',
      '',
    ].join('\n'))
    token = (await ask('Токен Cloudflare: ', true)).trim()
    if (!/^[\w-]{30,}$/.test(token)) throw new Error('это не похоже на токен Cloudflare')
    const z = await cfZone(token, s.host)
    writeFileSync(p('cf.token'), protect(token))
    process.stderr.write(`токен подходит: зона ${z.name}\n`)
  }
  const staging = args.includes('--staging')
  const r = await obtainCertificate({ dir: REMOTE_DIR, host: s.host, token, staging, say: (m) => process.stderr.write(`  ${m}\n`) })
  process.stderr.write(`Сертификат${staging ? ' (тестовый, staging)' : ''} для ${s.host} получен, действует до ${r.notAfter.toISOString().slice(0, 10)}. Шлюз продлевает его сам за 30 дней до конца.\n`)
}

async function password(): Promise<void> {
  if (!existsSync(p('state.json'))) throw new Error('сначала afk remote setup --host <имя>')
  const login = (await ask('Логин (латиница, цифры, . _ - @, 3-64): ')).trim()
  if (!/^[\w.@-]{3,64}$/.test(login)) throw new Error('логин: латиница, цифры, . _ - @ (3-64 символа)')
  const a = await ask('Пароль (не короче 14 символов): ', true)
  if (a.length < 14) throw new Error('пароль короче 14 символов')
  if (a.toLowerCase().includes(login.toLowerCase())) throw new Error('пароль не должен содержать логин')
  const b = await ask('Ещё раз: ', true)
  if (a !== b) throw new Error('пароли не совпали')
  const secret = base32(randomBytes(20))
  const s = loadState()
  const uri = `otpauth://totp/AFKLLM:${encodeURIComponent(login)}?secret=${secret}&issuer=${encodeURIComponent('AFKLLM ' + s.host)}&algorithm=SHA1&digits=6&period=30`
  process.stderr.write('\nОтсканируй в приложении одноразовых кодов (Google Authenticator, Aegis, 2FAS...):\n\n')
  process.stderr.write(await qr(uri))
  process.stderr.write(`\nИли введи ключ вручную: ${secret.match(/.{1,4}/g)!.join(' ')}\n\n`)
  for (let tries = 0; ; tries++) {
    const code = (await ask('Код из приложения (проверка): ')).replace(/\s/g, '')
    const step = totpStep(secret, code)
    if (step !== null) { writeJson('auth.json', { login, pass: hashPassword(a), totp: secret, lastStep: step } satisfies Auth); break }
    if (tries >= 2) throw new Error('код не подошёл три раза: проверь время на телефоне и запусти afk remote password заново')
    process.stderr.write('не подошёл, ещё раз\n')
  }
  writeJson('sessions.json', [])
  writeJson('devices.json', [])
  process.stderr.write('\x1b[2J\x1b[H') // the QR code and the key leave the screen
  process.stderr.write('Логин, пароль и одноразовые коды сохранены. Все прежние входы и устройства забыты.\n')
}

async function gate(args: string[]): Promise<void> {
  const s = loadState()
  if (args[0] === 'off') {
    rmSync(p('gate.json'), { force: true })
    process.stderr.write('Ключ входа выключен: страница входа снова открывается по адресу без ключа.\n')
    return
  }
  const key = newGateKey()
  writeJson('gate.json', { h: gateKeyHash(key), created: Date.now(), tokens: [] } satisfies Gate)
  const link = `https://${s.host}${s.port === 443 ? '' : ':' + s.port}/${key}`
  process.stderr.write('\nКлюч входа задан. Без него шлюз молча рвёт соединение: ни страницы входа, ни значка.\n')
  process.stderr.write('На новом устройстве откройте ссылку один раз (наведите камеру телефона на QR):\n\n')
  process.stderr.write(await qr(link))
  process.stderr.write(`\n${link}\n\nДальше как обычно: логин, пароль, код. Устройства, где вы уже входили, ключ не спрашивают.\n`)
  process.stderr.write('Не пересылайте ссылку в мессенджерах: их боты открывают ссылки ради превью.\n')
  await ask('\nEnter — убрать ключ с экрана ')
  process.stderr.write('\x1b[2J\x1b[H')
  process.stderr.write('Ключ входа сохранён (на ПК хранится только его хеш). Новый ключ: afk remote gate, выключить: afk remote gate off.\n')
}

function off(): void {
  applyElevated(null)
  rmSync(p('serve.vbs'), { force: true })
  writeJson('sessions.json', [])
  writeJson('devices.json', [])
  process.stderr.write(`Удалённый доступ выключен: правило брандмауэра и запуск шлюза ярлыком удалены, входы закрыты.\nСертификат, токен и пароль остались в ${REMOTE_DIR} (afk remote setup включит всё снова). Проброс порта на роутере убери сам.\n`)
}

function status(): void {
  const s = loadState()
  const auth = readJson<Auth>('auth.json')
  const days = certDaysLeft(p('tls.crt'))
  const sessions = readJson<Session[]>('sessions.json') ?? []
  const fails = readJson<Fails>('fails.json')
  const now = Date.now()
  const locked = Object.entries(fails?.ips ?? {}).filter(([, f]) => f.until > now)
  process.stderr.write([
    `адрес: https://${s.host}:${s.port}/`,
    `сертификат: ${days === null ? 'НЕТ (afk remote cert)' : days < 0 ? 'ИСТЁК (afk remote cert)' : `ещё ${Math.floor(days)} дн.`}`,
    `вход: ${auth?.login ? `логин ${auth.login}, пароль и коды заданы` : 'НЕ задан (afk remote password)'}`,
    `токен Cloudflare: ${existsSync(p('cf.token')) ? 'сохранён' : 'нет'}`,
    `ключ входа: ${existsSync(p('gate.json')) ? `задан, открыт на ${(readJson<Gate>('gate.json')?.tokens ?? []).length} устр. (без ключа соединение рвётся)` : 'нет (afk remote gate)'}`,
    `открытые входы: ${sessions.length}, известные устройства: ${(readJson<Device[]>('devices.json') ?? []).length}`,
    `заблокированные адреса: ${locked.map(([ip, f]) => `${ip} до ${new Date(f.until).toLocaleTimeString('ru-RU')}`).join(', ') || 'нет'}${(fails?.globalUntil ?? 0) > now ? '; вход для новых устройств закрыт до ' + new Date(fails!.globalUntil).toLocaleTimeString('ru-RU') : ''}`,
    `журнал: ${join(LOG_DIR, 'remote.log')}`,
    '',
  ].join('\n'))
}

function listSessions(): void {
  const sessions = readJson<Session[]>('sessions.json') ?? []
  if (!sessions.length) process.stderr.write('открытых входов нет\n')
  for (const x of sessions) process.stderr.write(`${new Date(x.created).toLocaleString('ru-RU')}  ${x.ip.padEnd(16)} последний раз ${new Date(x.seen).toLocaleString('ru-RU')}  ${(x.ua ?? '').slice(0, 70)}\n`)
}

// ---------------------------------------------------------------- the Harness app on this PC

const HARNESS_EXE = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = netConnect(port, '127.0.0.1')
    sock.setTimeout(1500)
    sock.once('connect', () => { sock.destroy(); resolve(true) })
    sock.once('error', () => resolve(false))
    sock.once('timeout', () => { sock.destroy(); resolve(false) })
  })
}

// the app's host process (dsh-desktop-host on the profile "desktop") and the port its web server listens on
const FIND_HOST = String.raw`$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and $_.CommandLine -like '*dsh-desktop-host*' -and $_.CommandLine -like '*\profiles\desktop*' } | ForEach-Object { $_.ProcessId })
$main = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' -and $_.CommandLine -notmatch '--type=|--expose-internals' }).Count
$c = Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } | Select-Object -First 1
'{0} {1}' -f $(if ($c) { $c.LocalPort } else { 0 }), $main`

/**
 * The DeepSeek Harness app on this PC. Its host process serves the very UI the app shows on 127.0.0.1:<port>, so the
 * phone works with that same process, like Claude's remote control: the same projects and chats, a running chat live
 * on both, and a message can come from either. Behind the gateway's sign-in the gateway also signs the browser in
 * to Harness: the app has no settings page to approve a device (Harness hides "Remote connection" in the desktop
 * app), so the gateway mints Harness' own browser cookie (see harnessCookie). The app is started when not running.
 */
// Harness' browser sign-in (@deepseek-ai/dsh-host-authentication-token): a cookie named after the request's
// authority, `v1.<base64url JSON {version, authority, issuedAt, expiresAt}>.<base64url HMAC-SHA256>`, signed with the
// secret of the record client-connection/browser-session in ~/.dsh/.credentials.yaml (one file for all profiles).
const DSH_CREDENTIALS = join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '', '.dsh'), '.credentials.yaml')
const b64url = (x: Buffer | string) => Buffer.from(x).toString('base64url')

function harnessSecret(): Buffer | null {
  try {
    const text = readFileSync(DSH_CREDENTIALS, 'utf8').replace(/\r\n/g, '\n')
    const m = /^ {2}client-connection\/browser-session:\n(?: {4,}.*\n)*? {6}secret: *['"]?([A-Za-z0-9_-]{43})['"]?\s*$/m.exec(text)
    return m ? Buffer.from(m[1], 'base64url') : null
  } catch { return null }
}

/** Cookie header pair that signs a request to 127.0.0.1:<port> in to Harness as its owner, or null without a secret. */
export function harnessCookie(port: number, secret: Buffer | null = harnessSecret(), now = Date.now()): string | null {
  if (!secret || secret.length !== 32) return null
  const authority = `127.0.0.1:${port}`
  const body = b64url(JSON.stringify({ version: 1, authority, issuedAt: now - 60_000, expiresAt: now + 86_400_000 }))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  return `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}=v1.${body}.${sig}`
}

class DesktopHost {
  port = 0
  private signed = { port: 0, at: 0, cookie: null as string | null }

  /** The sign-in for the current port, re-minted every hour (the secret is read from disk then too). */
  cookie(): string | null {
    const now = Date.now()
    if (this.signed.port !== this.port || now - this.signed.at > 3_600_000 || !this.signed.cookie) {
      const cookie = harnessCookie(this.port)
      if (!cookie) log(`Harness: нет ключа входа в ${DSH_CREDENTIALS} (запустите приложение Harness хотя бы раз)`)
      this.signed = { port: this.port, at: now, cookie }
    }
    return this.signed.cookie
  }
  private launched = 0
  private finding: Promise<number> | null = null

  /** The port, or 0 while the app is not up (it is started then). */
  async ensure(): Promise<number> {
    if (this.port && await portOpen(this.port)) return this.port
    this.finding ??= this.find().finally(() => { this.finding = null })
    return this.finding
  }

  private async find(): Promise<number> {
    let port = 0, main = 0
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', FIND_HOST], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }).trim().split(/\s+/)
      port = Number(out[0]) || 0; main = Number(out[1]) || 0
    } catch (e) { log(`Harness: не удалось найти приложение (${(e as Error).message.split('\n')[0]})`) }
    if (port && port !== this.port) log(`Harness на ПК: 127.0.0.1:${port}`)
    this.port = port
    if (!port && !main && Date.now() - this.launched > 180_000 && existsSync(HARNESS_EXE)) {
      this.launched = Date.now()
      log('Harness на ПК не запущен: запускаю приложение')
      spawn(HARNESS_EXE, [], { detached: true, stdio: 'ignore' }).unref()
    }
    return port
  }
}

// ---------------------------------------------------------------- gateway

/** Sign-in attempts: per address with growing lockouts, and all together; kept on disk across restarts. */
export class Guard {
  f: Fails
  constructor(private save: (f: Fails) => void, init: Fails | null, private now = () => Date.now()) {
    this.f = init ?? { ips: {}, recent: [], globalUntil: 0 }
  }
  /** ms until this address (or, for an unknown device, anyone) may try again; 0 = now */
  blocked(ip: string, knownDevice: boolean): number {
    const t = this.now()
    const own = Math.max(0, (this.f.ips[ip]?.until ?? 0) - t)
    return knownDevice ? own : Math.max(own, this.f.globalUntil - t)
  }
  /** a failure: returns the lockout it caused (ms), 0 if none */
  fail(ip: string): { lockMs: number; global: boolean } {
    const t = this.now()
    const prev = this.f.ips[ip]
    const fresh = !prev || t - prev.last > 24 * 3600_000
    const x: Fail = fresh ? { n: 0, until: 0, locks: 0, last: t } : { ...prev }
    if (x.until && t >= x.until) { x.until = 0; x.n = 0 } // a lock that ran out: count again (the next lock is longer)
    x.n++; x.last = t
    let lockMs = 0
    if (x.n >= LOCK_AFTER) { lockMs = Math.min(LOCK_MS * 2 ** x.locks, LOCK_MAX_MS); x.until = t + lockMs; x.locks++; x.n = 0 }
    this.f.ips[ip] = x
    this.f.recent = this.f.recent.filter((r) => t - r < 3600_000).concat(t)
    let global = false
    if (this.f.recent.length >= GLOBAL_LOCK_AFTER && this.f.globalUntil <= t) { this.f.globalUntil = t + 3600_000; global = true }
    // forget addresses quiet for a week
    for (const [k, v] of Object.entries(this.f.ips)) if (t - v.last > 7 * 24 * 3600_000 && v.until < t) delete this.f.ips[k]
    this.save(this.f)
    return { lockMs, global }
  }
  ok(ip: string): void { delete this.f.ips[ip]; this.save(this.f) }
}

async function serve(): Promise<void> {
  const s = loadState()
  const origin = `https://${s.host}${s.port === 443 ? '' : ':' + s.port}`
  const hostHeaders = new Set([`${s.host}:${s.port}`, ...(s.port === 443 ? [s.host] : [])])
  const harness = new DesktopHost()
  const mt = (f: string) => { try { return statSync(p(f)).mtimeMs } catch { return 0 } }
  let failsMt = 0
  const guard = new Guard((f) => { try { writeJson('fails.json', f); failsMt = mt('fails.json') } catch { /* in memory still */ } }, readJson<Fails>('fails.json'))
  failsMt = mt('fails.json')
  const reloadFails = () => { // afk remote unlock edits the file while the gateway runs
    const m = mt('fails.json')
    if (m !== failsMt) { guard.f = readJson<Fails>('fails.json') ?? { ips: {}, recent: [], globalUntil: 0 }; failsMt = m }
  }
  let starting: Promise<void> | null = null
  let queue: Promise<unknown> = Promise.resolve() // one password check at a time

  // ---- TLS: only for the configured name; no SNI or another name -> the handshake fails
  let ctx: SecureContext | null = null
  let certMtime = 0
  const loadCert = () => {
    try {
      const m = statSync(p('tls.crt')).mtimeMs
      if (m === certMtime && ctx) return
      ctx = createSecureContext({ key: readFileSync(p('tls.key')), cert: readFileSync(p('tls.crt')), minVersion: 'TLSv1.2' })
      certMtime = m
      log(`сертификат: ещё ${Math.floor(certDaysLeft(p('tls.crt')) ?? 0)} дн.`)
    } catch (e) { if (!ctx) throw new Error(`нет сертификата (${(e as Error).message}): afk remote cert`) }
  }
  loadCert()
  let renewing = false
  const renew = async () => {
    const days = certDaysLeft(p('tls.crt')) ?? 0
    if (days > 30 || renewing || !existsSync(p('cf.token'))) return
    renewing = true
    try {
      log('сертификат: продлеваю')
      await obtainCertificate({ dir: REMOTE_DIR, host: s.host, token: unprotect(readFileSync(p('cf.token'), 'utf8')) })
      loadCert()
    } catch (e) {
      log(`сертификат не продлён: ${(e as Error).message}`)
      if (days < 10) toast('AFKLLM: сертификат не продлён', `${Math.floor(days)} дн. до конца. Запусти afk remote cert.`)
    } finally { renewing = false }
  }
  setInterval(loadCert, 60_000).unref()
  setInterval(() => void renew(), 12 * 3600_000).unref()
  void renew()

  // ---- sessions and known devices
  let sessions: Session[] = readJson<Session[]>('sessions.json') ?? []
  let devices: Device[] = readJson<Device[]>('devices.json') ?? []
  let mtimes = { s: 0, d: 0 }
  const reload = () => { // afk remote password / logout-all edit the files while the gateway runs
    const ms = mt('sessions.json'), md = mt('devices.json')
    if (ms !== mtimes.s) sessions = readJson<Session[]>('sessions.json') ?? []
    if (md !== mtimes.d) devices = readJson<Device[]>('devices.json') ?? []
    mtimes = { s: ms, d: md }
  }
  const persist = () => {
    try { writeJson('sessions.json', sessions); writeJson('devices.json', devices); mtimes = { s: mt('sessions.json'), d: mt('devices.json') } } catch (e) { log(`сохранение входов: ${(e as Error).message}`) }
  }
  let lastSave = 0

  const clientIp = (req: IncomingMessage) => (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
  const cookie = (req: IncomingMessage, name: string) => {
    const m = new RegExp(`(?:^|;\\s*)${name.replace(/-/g, '\\-')}=([A-Za-z0-9_-]{20,})`).exec(req.headers.cookie ?? '')
    return m?.[1]
  }
  const deviceOf = (req: IncomingMessage): Device | undefined => {
    const d = cookie(req, DEV_COOKIE)
    if (!d) return undefined
    reload()
    const h = sha(d)
    return devices.find((x) => x.h === h)
  }
  const session = (req: IncomingMessage): Session | null => {
    const t = cookie(req, COOKIE), d = cookie(req, DEV_COOKIE)
    if (!t || !d) return null
    reload()
    const now = Date.now()
    const x = sessions.find((q) => q.h === sha(t))
    if (!x || x.dev !== sha(d) || now - x.seen > IDLE_MS || now - x.created > MAX_AGE_MS) return null
    x.seen = now
    if (now - lastSave > 60_000) { lastSave = now; persist() }
    return x
  }

  // ---- the entry key: without it (or a device that signed in before) the connection is dropped without a word
  let gateFile: Gate | null = null
  let gateMt = -1
  const loadGate = () => { const m = mt('gate.json'); if (m !== gateMt) { gateFile = m ? readJson<Gate>('gate.json') : null; gateMt = m } return gateFile }
  const saveGate = (g: Gate) => { try { writeJson('gate.json', g); gateMt = mt('gate.json') } catch (e) { log(`ключ входа: ${(e as Error).message}`) } }
  const gateOpen = (req: IncomingMessage): boolean => {
    const g = loadGate()
    if (!g) return true
    if (deviceOf(req)) return true
    const t = cookie(req, GATE_COOKIE)
    return !!t && g.tokens.some((x) => x.h === sha(t))
  }
  /** GET /<key>: the browser gets the gate cookie and goes on to the sign-in page. */
  const gateKey = (req: IncomingMessage, res: ServerResponse, path: string): boolean => {
    const g = loadGate()
    if (!g || req.method !== 'GET' || path.length < 21 || path.length > 80 || path.indexOf('/', 1) !== -1) return false
    let h: string
    try { h = gateKeyHash(path.slice(1)) } catch { return false }
    if (!timingSafeEqual(Buffer.from(h), Buffer.from(g.h))) return false
    const ip = clientIp(req), now = Date.now()
    const token = randomBytes(32).toString('base64url')
    g.tokens = [...g.tokens, { h: sha(token), created: now, seen: now }].slice(-100)
    saveGate(g)
    log(`ключ входа: открыт с ${ip} (${String(req.headers['user-agent'] ?? '').slice(0, 60)})`)
    toast('AFKLLM: ключ входа', `Открыт с ${ip}. Дальше нужен логин, пароль и код.`)
    send(res, 303, '', { location: '/__afk/login', 'referrer-policy': 'no-referrer',
      'set-cookie': `${GATE_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${400 * 86400}` })
    return true
  }
  /** Nothing is listening, as far as a scanner can tell. */
  const drop = (req: IncomingMessage) => { req.socket.destroy() }

  /** The model + afk api, as scripts\harness.cmd -NoHarness starts them, if afk api is down. */
  const ensureModel = () => {
    if (starting) return
    starting = (async () => {
      if (await portOpen(18300)) return
      const ps1 = join(__dirname, '..', '..', 'scripts', 'harness.ps1')
      if (!existsSync(ps1)) { log('afk api не запущен, а scripts\\harness.ps1 не найден: запусти модель сам'); return }
      log('afk api не запущен: запускаю модель (scripts\\harness.ps1 -NoHarness)')
      const c = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-NoHarness', '-NoAsk'], { detached: true, stdio: 'ignore', windowsHide: true })
      c.unref()
    })().finally(() => { setTimeout(() => { starting = null }, 120_000) })
  }

  const security = {
    'strict-transport-security': 'max-age=31536000',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'x-robots-tag': 'noindex, nofollow',
  }
  const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
  const send = (res: ServerResponse, code: number, body: string | Buffer, headers: OutgoingHttpHeaders = {}) => {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': CSP, ...security, ...headers })
    res.end(body)
  }
  const asset = (res: ServerResponse, type: string, body: string) => send(res, 200, body, { 'content-type': type, 'cache-control': 'no-cache' })
  const sameOrigin = (req: IncomingMessage) => (!req.headers.origin || req.headers.origin === origin) && req.headers['sec-fetch-site'] !== 'cross-site'

  const readBody = async (req: IncomingMessage, max: number): Promise<Buffer | null> => {
    const parts: Buffer[] = []
    let n = 0
    for await (const c of req) { n += (c as Buffer).length; if (n > max) return null; parts.push(c as Buffer) }
    return Buffer.concat(parts)
  }

  const login = async (req: IncomingMessage, res: ServerResponse) => {
    const ip = clientIp(req)
    if (req.method === 'GET') return send(res, 200, LOGIN_HTML(''))
    if (req.method !== 'POST') return send(res, 405, '')
    if (!sameOrigin(req)) return send(res, 403, '')
    const dev = deviceOf(req)
    reloadFails()
    const wait = guard.blocked(ip, !!dev)
    if (wait > 0) {
      log(`вход ${ip}: заблокирован ещё ${Math.ceil(wait / 60_000)} мин`)
      return send(res, 429, LOGIN_HTML(`Слишком много попыток. Попробуйте через ${Math.ceil(wait / 60_000)} мин.`))
    }
    const body = await readBody(req, 4096)
    if (!body) return send(res, 413, '')
    const form = new URLSearchParams(body.toString())
    const ok = await (queue = queue.then(() => {
      // again here: parallel requests all passed the check above before the first of them failed
      if (guard.blocked(ip, !!dev) > 0) return 'blocked'
      const auth = readJson<Auth>('auth.json')
      const user = (form.get('login') ?? '').trim()
      const pw = form.get('password') ?? ''
      const code = (form.get('code') ?? '').replace(/\s/g, '')
      if (!auth?.login) return false
      const userOk = timingSafeEqual(Buffer.from(sha(user.toLowerCase())), Buffer.from(sha(auth.login.toLowerCase())))
      const passOk = checkPassword(pw, userOk ? auth.pass : DUMMY_HASH) && userOk // scrypt either way: same time
      const step = /^\d{6}$/.test(code) ? totpStep(auth.totp, code, auth.lastStep) : null
      if (passOk && step !== null) { writeJson('auth.json', { ...auth, lastStep: step }); return true }
      return false
    }).catch((e) => { log(`login: ${(e as Error).message}`); return false })) as boolean | 'blocked'
    if (ok === 'blocked') {
      const left = Math.max(1, Math.ceil(guard.blocked(ip, !!dev) / 60_000))
      return send(res, 429, LOGIN_HTML(`Слишком много попыток. Попробуйте через ${left} мин.`))
    }
    const ua = String(req.headers['user-agent'] ?? '').slice(0, 160)
    if (!ok) {
      const r = guard.fail(ip)
      log(`вход ${ip}: неверно${r.lockMs ? `, адрес закрыт на ${r.lockMs / 60_000} мин` : ''} (${ua.slice(0, 60)})`)
      if (r.lockMs) toast('AFKLLM: подбор пароля', `${ip}: ${LOCK_AFTER} неудачных входов, адрес закрыт на ${r.lockMs / 60_000} мин.`)
      if (r.global) { log('вход: 20 неудач за час, новым устройствам вход закрыт на час'); toast('AFKLLM: много неудачных входов', 'Вход с новых устройств закрыт на час. Ваши устройства входят как обычно.') }
      await new Promise((r2) => setTimeout(r2, 800))
      return send(res, 401, LOGIN_HTML(readJson<Auth>('auth.json')?.login ? 'Неверный логин, пароль или код.' : 'Вход не настроен: на ПК выполните afk remote password.'))
    }
    guard.ok(ip)
    const now = Date.now()
    reload()
    let devToken = cookie(req, DEV_COOKIE)
    let d = dev
    const newDevice = !d
    if (!d) {
      devToken = randomBytes(32).toString('base64url')
      d = { h: sha(devToken), created: now, seen: now, ua, ips: [] }
      devices.push(d)
    }
    const newIp = !d.ips.includes(ip)
    d.seen = now; d.ua = ua; d.ips = [ip, ...d.ips.filter((x) => x !== ip)].slice(0, 10)
    const token = randomBytes(32).toString('base64url')
    sessions = sessions.filter((x) => now - x.seen <= IDLE_MS && now - x.created <= MAX_AGE_MS)
      .concat({ h: sha(token), dev: d.h, ip, created: now, seen: now, ua })
    persist()
    log(`вход ${ip}: успешно${newDevice ? ', новое устройство' : ''} (${ua.slice(0, 60)})`)
    if (newDevice || newIp) toast('AFKLLM: вход', `${newDevice ? 'Новое устройство' : 'Новый адрес'}: ${ip}. Если это не вы: afk remote logout-all и afk remote password.`)
    ensureModel()
    const cookies = [`${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE_MS / 1000}`,
      `${DEV_COOKIE}=${devToken}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${400 * 86400}`]
    send(res, 303, '', { location: '/', 'set-cookie': cookies })
  }

  // ---- the agent: the Harness app on this PC behind the sign-in
  const upstreamHeaders = (req: IncomingMessage, port: number): OutgoingHttpHeaders | null => {
    const up = `127.0.0.1:${port}`
    const h: OutgoingHttpHeaders = { ...req.headers }
    h.host = up
    if (req.headers.origin) {
      if (req.headers.origin !== origin) return null
      h.origin = `http://${up}`
    }
    if (typeof req.headers.referer === 'string') h.referer = req.headers.referer.replace(origin, `http://${up}`)
    // the gateway's own cookies stay here; Harness' sign-in is the gateway's (the browser never holds it)
    const own = (req.headers.cookie ?? '').split(/;\s*/).filter((c) => c && !c.startsWith(COOKIE + '=') && !c.startsWith(DEV_COOKIE + '=') && !c.startsWith('dsh-auth'))
    const signed = harness.cookie()
    if (signed) own.push(signed)
    if (own.length) h.cookie = own.join('; '); else delete h.cookie
    return h
  }
  const STARTING = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="refresh" content="5"><title>AFKLLM</title></head><body style="font:16px system-ui;background:#131316;color:#ddd;display:grid;place-items:center;min-height:90vh">' +
    '<p>DeepSeek Harness на ПК запускается, страница обновится сама…</p></body></html>'
  const proxy = async (req: IncomingMessage, res: ServerResponse) => {
    const port = await harness.ensure()
    if (!port) return send(res, 503, STARTING, { 'content-type': 'text/html; charset=utf-8' })
    const headers = upstreamHeaders(req, port)
    if (!headers) return send(res, 403, '')
    const up = httpRequest({ host: '127.0.0.1', port, method: req.method, path: req.url, headers }, (ur) => {
      const h: OutgoingHttpHeaders = { ...security, ...ur.headers }
      const rest = (ur.headers['set-cookie'] ?? []).filter((x) => !x.startsWith('dsh-auth'))
      if (rest.length) h['set-cookie'] = rest; else delete h['set-cookie']
      if (typeof h.location === 'string') h.location = h.location.replace(`http://127.0.0.1:${port}`, origin)
      res.writeHead(ur.statusCode ?? 502, h)
      ur.pipe(res)
    })
    up.on('error', (e) => { harness.port = 0; if (!res.headersSent) send(res, 502, ''); else res.destroy(); log(`proxy: ${e.message}`) })
    req.pipe(up)
  }

  const server = createHttpsServer({
    minVersion: 'TLSv1.2',
    handshakeTimeout: 10_000,
    SNICallback: (name, cb) => {
      if (ctx && name.toLowerCase() === s.host) cb(null, ctx)
      else cb(new Error('unknown server name'), undefined)
    },
  }, (req, res) => {
    if (!hostHeaders.has(String(req.headers.host ?? '').toLowerCase())) { res.writeHead(421); res.end(); return }
    const url = req.url ?? '/'
    const path = url.split('?')[0]
    if (gateKey(req, res, path)) return
    if (!gateOpen(req)) return drop(req)
    // public behind the entry key: the sign-in page and what a browser fetches with it
    if (path === '/__afk/login') return void login(req, res).catch((e) => { log(`login: ${(e as Error).message}`); if (!res.headersSent) send(res, 500, '') })
    if (path === '/__afk/icon.svg') return asset(res, 'image/svg+xml', ICON_SVG)
    if (path === '/__afk/manifest.webmanifest') return asset(res, 'application/manifest+json', MANIFEST)
    if (path === '/robots.txt') return asset(res, 'text/plain', 'User-agent: *\nDisallow: /\n')
    if (path === '/__afk/logout') {
      const t = cookie(req, COOKIE)
      if (t) { reload(); sessions = sessions.filter((x) => x.h !== sha(t)); persist() }
      return send(res, 303, '', { location: '/__afk/login', 'set-cookie': `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` })
    }
    if (!session(req)) {
      const nav = req.method === 'GET' && /text\/html/.test(String(req.headers.accept ?? ''))
      return nav ? send(res, 303, '', { location: '/__afk/login' }) : send(res, 401, '')
    }
    // the old start page and quick chat (before 2026-12-08): everything is DeepSeek Harness now, its chats shared
    // with the PC and every device
    if (path === '/__afk' || path === '/__afk/' || path === '/__afk/chat') return send(res, 303, '', { location: '/' })
    if (path.startsWith('/__afk/')) return send(res, 404, '')
    if (req.method === 'GET' && path === '/') ensureModel()
    void proxy(req, res)
  })
  server.headersTimeout = 20_000
  server.requestTimeout = 600_000
  server.keepAliveTimeout = 10_000
  server.maxConnections = 256
  // at most 64 connections from one address
  const perIp = new Map<string, number>()
  server.on('connection', (sock: Socket) => {
    const ip = (sock.remoteAddress ?? '').replace(/^::ffff:/, '')
    const n = (perIp.get(ip) ?? 0) + 1
    if (n > 64) { sock.destroy(); return }
    perIp.set(ip, n)
    sock.once('close', () => { const k = (perIp.get(ip) ?? 1) - 1; if (k) perIp.set(ip, k); else perIp.delete(ip) })
  })

  server.on('upgrade', async (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    if (!gateOpen(req)) { socket.destroy(); return }
    if (!hostHeaders.has(String(req.headers.host ?? '').toLowerCase()) || !session(req)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return }
    const port = await harness.ensure()
    if (!port) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return }
    const headers = upstreamHeaders(req, port)
    if (!headers) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
    const up = netConnect(port, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [k, v] of Object.entries(headers)) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) lines.push(`${k}: ${x}`)
      up.write(lines.join('\r\n') + '\r\n\r\n')
      if (head.length) up.write(head)
      up.pipe(socket)
      socket.pipe(up)
    })
    up.on('error', () => socket.destroy())
    socket.on('close', () => up.destroy())
  })
  server.on('clientError', (_e, sock) => sock.destroy())
  server.on('tlsClientError', () => { /* scanners without our name: nothing to say */ })

  const listenHost = process.env.AFK_REMOTE_LISTEN ?? '0.0.0.0'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(s.port, listenHost, () => { log(`шлюз: ${origin}/ (слушает ${listenHost}:${s.port})`); resolve() })
  }).catch((e) => { log(`шлюз: ${(e as Error).message}`); process.exit(1) })
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(sig, () => process.exit(0))
  await new Promise<void>(() => {})
}

export async function remoteMain(args: string[]): Promise<number> {
  const [cmd, ...rest] = args
  switch (cmd) {
    case 'setup': setup(rest); return 0
    case 'cert': await cert(rest); return 0
    case 'password': await password(); return 0
    case 'gate': await gate(rest); return 0
    case 'unlock':
      writeJson('fails.json', { ips: {}, recent: [], globalUntil: 0 } satisfies Fails)
      process.stderr.write('блокировки за перебор сняты\n'); return 0
    case 'serve': await serve(); return 0
    case 'status': status(); return 0
    case 'sessions': listSessions(); return 0
    case 'logout-all':
      writeJson('sessions.json', []); writeJson('devices.json', [])
      { const g = readJson<Gate>('gate.json'); if (g) writeJson('gate.json', { ...g, tokens: [] }) }
      process.stderr.write('все входы закрыты, устройства забыты (вход снова по логину, паролю и коду)\n'); return 0
    case 'off': off(); return 0
    default:
      process.stderr.write(`afk remote — AFKLLM с телефона, ноутбука или другого ПК через интернет, в браузере

  afk remote setup --host <имя> [--port 31448]   правило брандмауэра (один запрос UAC); убирает старый туннель WireGuard
  afk remote cert [--staging] [--new-token]       сертификат Let's Encrypt через DNS Cloudflare (продлевается сам)
  afk remote password                             логин, пароль и одноразовые коды (только на этом ПК)
  afk remote gate [off]                           ключ входа: без него шлюз молча рвёт соединение
  afk remote serve                                шлюз (его запускает ярлык «AFKLLM — запустить»)
  afk remote status                               что настроено, сертификат, блокировки
  afk remote sessions                             открытые входы
  afk remote logout-all                           закрыть все входы и забыть устройства (и ключ на них)
  afk remote unlock                               снять блокировки за перебор пароля
  afk remote off                                  выключить (правило брандмауэра, запуск ярлыком)
`)
      return cmd ? 2 : 0
  }
}
