// afk remote — the AFKLLM agent (DeepSeek Harness' browser UI, `dsh web`) from a phone or another PC away from home.
//
// Three locks, each enough to keep a stranger out on its own:
//   1. WireGuard tunnel "afk-wg" (10.77.0.0/24, this PC = 10.77.0.1): only devices whose key was added here get in.
//      The router forwards one UDP port; nothing else of the PC is reachable from outside. A device sees this PC only
//      (its AllowedIPs = 10.77.0.1/32, Windows does not forward), and Windows Firewall lets the tunnel reach the
//      gateway port and nothing else (SMB, VMware, afk api, dsh web stay closed).
//   2. Gateway (this file, `afk remote serve`): HTTPS on 10.77.0.1 with a certificate of an own CA (name-constrained to
//      10.77.0.0/24, its key deleted after signing), sign-in with a password + a one-time code (TOTP) with a lockout
//      after failed attempts; a session is bound to the tunnel address of the device it was opened from.
//   3. dsh web listens on 127.0.0.1 only and wants its own token; the gateway holds it, the browser never sees it.
//
//   afk remote setup [--endpoint <white IP>]   keys, certificate, tunnel + firewall (asks for admin once)
//   afk remote endpoint <white IP or name>     the router's outside address, for the devices' configs
//   afk remote password                                     password + one-time codes (the app scans a QR code)
//   afk remote device add <name> [--text] | list | remove <name>   a phone / laptop: its tunnel config as a QR code (or text)
//   afk remote serve                                        the gateway (the desktop shortcuts start / stop it)
//   afk remote status | logout-all | off
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import { connect as netConnect, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import QRCode from 'qrcode'
import { CONFIG_DIR } from './server'

export const REMOTE_DIR = join(CONFIG_DIR, 'remote')
const LOG_DIR = join(CONFIG_DIR, 'logs')
const TUNNEL = 'afk-wg'
const NET = '10.77.0'
const SERVER_IP = `${NET}.1`
const CIDR = `${NET}.0/24`
const FW_GROUP = 'AFKLLM remote'
const OLD_STARTUP = join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AFKLLM remote.vbs')
const COOKIE = '__Host-afk'
const IDLE_MS = 3 * 24 * 3600_000 // a session unused for 3 days ends
const MAX_AGE_MS = 14 * 24 * 3600_000 // and any session after 14 days
const LOCK_AFTER = 5 // failed sign-ins from one device -> locked for LOCK_MS
const LOCK_MS = 15 * 60_000
const GLOBAL_LOCK_AFTER = 20 // failed sign-ins in an hour from all devices -> nobody signs in for an hour
const WG_EXE = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WireGuard', 'wireguard.exe')

interface Peer { name: string; ip: string; pub: string; psk: string; added: string }
interface State { endpoint: string; wgPort: number; gwPort: number; serverPub: string; peers: Peer[] }
interface Auth { pass: string; totp: string; lastStep?: number }
interface Session { h: string; ip: string; created: number; seen: number; ua?: string }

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
  const s = readJson<State>('state.json')
  if (!s) throw new Error('удалённый доступ не настроен: afk remote setup')
  return s
}

// ---------------------------------------------------------------- WireGuard

function wgKeyPair(): { priv: string; pub: string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const b64 = (u: string | undefined) => Buffer.from(u ?? '', 'base64url').toString('base64')
  return { priv: b64(privateKey.export({ format: 'jwk' }).d), pub: b64(publicKey.export({ format: 'jwk' }).x) }
}

function serverConf(s: State, priv: string): string {
  const peers = s.peers.map((x) => `\n[Peer]\n# ${x.name}\nPublicKey = ${x.pub}\nPresharedKey = ${x.psk}\nAllowedIPs = ${x.ip}/32\n`)
  // MTU 1280: mobile networks often carry less than the default 1420 inside their own tunnels
  return `# AFKLLM remote access (afk remote). Generated: edit with afk remote, not by hand.\n[Interface]\nPrivateKey = ${priv}\nAddress = ${SERVER_IP}/24\nListenPort = ${s.wgPort}\nMTU = 1280\n${peers.join('')}`
}

function clientConf(s: State, peer: Peer, priv: string): string {
  const ep = /:\d+$/.test(s.endpoint) && !s.endpoint.includes('::') ? s.endpoint : `${s.endpoint}:${s.wgPort}`
  // AllowedIPs = this PC only: the phone's other traffic keeps going its usual way
  return `[Interface]\nPrivateKey = ${priv}\nAddress = ${peer.ip}/32\nMTU = 1280\n\n[Peer]\nPublicKey = ${s.serverPub}\nPresharedKey = ${peer.psk}\nAllowedIPs = ${SERVER_IP}/32\nEndpoint = ${ep}\nPersistentKeepalive = 25\n`
}

/** Only this Windows user, SYSTEM (the tunnel service reads its config) and Administrators may open the folder. */
function userSid(): string {
  const sid = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim().split(',').pop()!.replace(/"/g, '')
  if (!/^S-1-5-21-[\d-]+$/.test(sid)) throw new Error(`не удалось узнать SID пользователя: ${sid}`)
  return sid
}

function lockDown(dir: string): void {
  // by SID: a user named like the computer ("iron" on PC "IRON") would otherwise resolve to the computer account
  execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `*${userSid()}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'ignore' })
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`

/** Writes the tunnel config and (re)installs the tunnel service + firewall rules, as administrator (one UAC prompt). */
function applyElevated(s: State, opts: { off?: boolean } = {}): void {
  const conf = p(`${TUNNEL}.conf`)
  if (!opts.off) writeFileSync(conf, serverConf(s, readFileSync(p('wg-server.key'), 'utf8').trim()))
  const done = p('apply.done')
  rmSync(done, { force: true })
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $wg = ${psq(WG_EXE)}`,
    `  if (Get-Service ${psq('WireGuardTunnel$' + TUNNEL)} -ErrorAction SilentlyContinue) {`,
    `    & $wg /uninstalltunnelservice ${TUNNEL}`,
    `    for ($i = 0; $i -lt 50 -and (Get-Service ${psq('WireGuardTunnel$' + TUNNEL)} -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 200 }`,
    '  }',
    `  Get-NetFirewallRule -Group ${psq(FW_GROUP)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
    ...(opts.off ? [] : [
      `  & $wg /installtunnelservice ${psq(conf)}`,
      `  for ($i = 0; $i -lt 50 -and -not (Get-Service ${psq('WireGuardTunnel$' + TUNNEL)} -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 200 }`,
      // the desktop shortcuts start / stop the tunnel: not with Windows, and this user may start / stop (only) this
      // service without admin rights (RP start, WP stop, LC query status, RC read)
      `  & sc.exe config ${psq('WireGuardTunnel$' + TUNNEL)} start= demand | Out-Null`,
      `  $sd = (& sc.exe sdshow ${psq('WireGuardTunnel$' + TUNNEL)} | Where-Object { $_ }) -join ''`,
      `  $ace = '(A;;RPWPLCRC;;;${userSid()})'`,
      '  if ($sd -notlike "*$ace*") {',
      "    $sd = if ($sd -match 'S:') { $sd -replace 'S:', ($ace + 'S:') } else { $sd + $ace }",
      `    & sc.exe sdset ${psq('WireGuardTunnel$' + TUNNEL)} $sd | Out-Null`,
      "    if ($LASTEXITCODE) { throw \"sc sdset: $LASTEXITCODE\" }",
      '  }',
      `  $g = ${psq(FW_GROUP)}`,
      `  New-NetFirewallRule -Group $g -DisplayName 'AFKLLM remote: WireGuard (UDP ${s.wgPort})' -Direction Inbound -Protocol UDP -LocalPort ${s.wgPort} -Action Allow -Profile Any | Out-Null`,
      `  New-NetFirewallRule -Group $g -DisplayName 'AFKLLM remote: gateway (TCP ${s.gwPort} from the tunnel)' -Direction Inbound -Protocol TCP -LocalAddress ${SERVER_IP} -LocalPort ${s.gwPort} -RemoteAddress ${CIDR} -Action Allow -Profile Any | Out-Null`,
      // block rules win over every allow rule: the tunnel reaches the gateway port and nothing else
      `  New-NetFirewallRule -Group $g -DisplayName 'AFKLLM remote: block other TCP from the tunnel' -Direction Inbound -Protocol TCP -LocalPort '1-${s.gwPort - 1}','${s.gwPort + 1}-65535' -RemoteAddress ${CIDR} -Action Block -Profile Any | Out-Null`,
      `  New-NetFirewallRule -Group $g -DisplayName 'AFKLLM remote: block UDP from the tunnel' -Direction Inbound -Protocol UDP -RemoteAddress ${CIDR} -Action Block -Profile Any | Out-Null`,
      `  New-NetFirewallRule -Group $g -DisplayName 'AFKLLM remote: ping from the tunnel' -Direction Inbound -Protocol ICMPv4 -IcmpType 8 -RemoteAddress ${CIDR} -Action Allow -Profile Any | Out-Null`,
    ]),
    `  Set-Content -LiteralPath ${psq(done)} -Value 'ok'`,
    `} catch { Set-Content -LiteralPath ${psq(done)} -Value ('error: ' + $_.Exception.Message) }`,
  ].join('\r\n')
  const file = join(tmpdir(), `afk-remote-apply-${process.pid}.ps1`)
  writeFileSync(file, '\ufeff' + script)
  try {
    process.stderr.write('Windows попросит права администратора (туннель и брандмауэр)...\n')
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${psq('"' + file + '"')}`], { stdio: 'inherit' })
  } finally { rmSync(file, { force: true }) }
  const r = existsSync(done) ? readFileSync(done, 'utf8').trim() : 'права администратора не даны'
  rmSync(done, { force: true })
  if (r !== 'ok') throw new Error(`туннель не настроен: ${r}`)
}

// ---------------------------------------------------------------- certificate

function openssl(): string {
  for (const c of ['C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) if (existsSync(c)) return c
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return 'openssl' } catch { /* below */ }
  throw new Error('нужен openssl (есть в Git для Windows)')
}

/** Own CA, valid for 10.77.0.0/24 only, signs the gateway certificate and is deleted: no other certificate can come from it. */
function makeCertificate(): void {
  const ssl = openssl()
  const run = (args: string[]) => execFileSync(ssl, args, { cwd: REMOTE_DIR, stdio: 'pipe' })
  const tag = new Date().toISOString().slice(0, 10)
  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt',
    '-days', '3650', '-subj', `/CN=AFKLLM remote ${tag}`,
    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-addext', 'nameConstraints=critical,permitted;IP:10.77.0.0/255.255.255.0,permitted;DNS:afk.invalid,permitted;email:afk.invalid'])
  run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/O=AFKLLM remote'])
  writeFileSync(p('server.ext'), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:${SERVER_IP}\n`)
  run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', '0x' + randomBytes(12).toString('hex'),
    '-out', 'server.crt', '-days', '825', '-extfile', 'server.ext'])
  for (const f of ['ca.key', 'server.csr', 'server.ext']) rmSync(p(f), { force: true })
}

function caFingerprint(): string {
  const der = Buffer.from(readFileSync(p('ca.crt'), 'utf8').replace(/-----[^-]+-----|\s/g, ''), 'base64')
  return createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g)!.join(':')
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

function setup(args: string[]): void {
  const i = args.indexOf('--endpoint')
  if (!existsSync(WG_EXE)) throw new Error(`нет WireGuard (${WG_EXE}): поставь его с wireguard.com`)
  const portArg = args.indexOf('--port')
  mkdirSync(REMOTE_DIR, { recursive: true })
  lockDown(REMOTE_DIR)
  let s = readJson<State>('state.json')
  if (!s) {
    const kp = wgKeyPair()
    writeFileSync(p('wg-server.key'), kp.priv + '\n')
    s = { endpoint: '', wgPort: 51947, gwPort: 8443, serverPub: kp.pub, peers: [] }
  }
  if (portArg >= 0) s.wgPort = Number(args[portArg + 1])
  if (i >= 0) s.endpoint = args[i + 1] ?? ''
  writeJson('state.json', s)
  if (!existsSync(p('server.crt'))) makeCertificate()
  applyElevated(s)
  // the gateway starts and stops with the desktop shortcuts: scripts\harness.ps1 runs this launcher (hidden),
  // scripts\afk-stop.ps1 stops it. The tunnel stays up: without the gateway it leads nowhere (firewall).
  const afk = afkCommand()
  const vbq = (x: string) => '""' + x.replace(/"/g, '') + '""'
  writeFileSync(p('serve.vbs'), [
    "' AFKLLM: the remote access gateway (afk remote serve), started by scripts\\harness.ps1.",
    `CreateObject("WScript.Shell").Run "${[afk.cmd, ...afk.args, 'remote', 'serve'].map(vbq).join(' ')}", 0, False`,
    '',
  ].join('\r\n'))
  rmSync(OLD_STARTUP, { force: true }) // earlier builds started it at Windows sign-in
  process.stderr.write([
    '',
    `Готово: туннель ${TUNNEL} (${SERVER_IP}, UDP ${s.wgPort}), брандмауэр, шлюз https://${SERVER_IP}:${s.gwPort}/ (запускается ярлыком «AFKLLM — запустить», останавливается ярлыком «выключить всё»).`,
    `Сертификат шлюза: ${p('ca.crt')}`,
    `  отпечаток SHA-256 ${caFingerprint()}`,
    '',
    'Дальше:',
    !s.endpoint ? '  afk remote endpoint <IP>      внешний (белый) адрес роутера' : '',
    !readJson<Auth>('auth.json') ? '  afk remote password          пароль и одноразовые коды' : '',
    '  afk remote device add phone   телефон (QR-код для приложения WireGuard)',
    '  afk remote serve              запустить шлюз сейчас (или ярлык «AFKLLM — запустить»)',
    '',
  ].join('\n'))
}

/** How to start afk again: the exe, or tsx + main.ts from the repo. */
function afkCommand(): { cmd: string; args: string[] } {
  const self = process.argv[1] ?? ''
  if (/\.ts$/.test(self)) {
    const root = join(__dirname, '..', '..')
    return { cmd: join(root, 'scripts', 'afk.cmd'), args: [] }
  }
  return { cmd: process.execPath, args: [] }
}

async function password(): Promise<void> {
  if (!existsSync(REMOTE_DIR)) throw new Error('сначала afk remote setup')
  const a = await ask('Новый пароль для входа (не короче 12 символов): ', true)
  if (a.length < 12) throw new Error('пароль короче 12 символов')
  const b = await ask('Ещё раз: ', true)
  if (a !== b) throw new Error('пароли не совпали')
  const secret = base32(randomBytes(20))
  const uri = `otpauth://totp/AFKLLM:remote?secret=${secret}&issuer=AFKLLM&algorithm=SHA1&digits=6&period=30`
  process.stderr.write('\nОтсканируй в приложении для одноразовых кодов (Google Authenticator, Aegis, 2FAS...):\n\n')
  process.stderr.write(await qr(uri))
  process.stderr.write(`\nИли введи ключ вручную: ${secret.match(/.{1,4}/g)!.join(' ')}\n\n`)
  for (let tries = 0; ; tries++) {
    const code = (await ask('Код из приложения (проверка): ')).replace(/\s/g, '')
    const step = totpStep(secret, code)
    if (step !== null) { writeJson('auth.json', { pass: hashPassword(a), totp: secret, lastStep: step } satisfies Auth); break }
    if (tries >= 2) throw new Error('код не подошёл три раза: проверь время на телефоне и запусти afk remote password заново')
    process.stderr.write('не подошёл, ещё раз\n')
  }
  writeJson('sessions.json', [])
  process.stderr.write('\x1b[2J\x1b[H') // the QR / key leave the screen
  process.stderr.write('Пароль и одноразовые коды сохранены. Все прежние входы закрыты.\n')
}

async function device(args: string[]): Promise<void> {
  const s = loadState()
  const [sub, name] = args
  if (sub === 'list' || !sub) {
    if (!s.peers.length) process.stderr.write('устройств нет: afk remote device add phone\n')
    for (const x of s.peers) process.stderr.write(`${x.name.padEnd(16)} ${x.ip.padEnd(12)} добавлено ${x.added.slice(0, 10)}\n`)
    return
  }
  if (!name || !/^[\w.-]{1,32}$/.test(name)) throw new Error('имя устройства: буквы, цифры, . _ - (до 32)')
  if (sub === 'remove') {
    const before = s.peers.length
    s.peers = s.peers.filter((x) => x.name !== name)
    if (s.peers.length === before) throw new Error(`нет устройства ${name}`)
    writeJson('state.json', s)
    applyElevated(s)
    const sessions = (readJson<Session[]>('sessions.json') ?? []).filter((x) => s.peers.some((q) => q.ip === x.ip))
    writeJson('sessions.json', sessions)
    process.stderr.write(`${name} удалено: его ключ больше не пускает в туннель, его входы закрыты.\n`)
    return
  }
  if (sub !== 'add') throw new Error('afk remote device add <имя> | list | remove <имя>')
  if (!s.endpoint) throw new Error('сначала внешний адрес роутера: afk remote endpoint <белый IP или имя>')
  // a device added again gets a new key; the old one stops working
  const old = s.peers.find((x) => x.name === name)
  const used = new Set(s.peers.filter((x) => x !== old).map((x) => x.ip))
  let ip = old?.ip
  for (let n = 2; !ip && n < 255; n++) if (!used.has(`${NET}.${n}`)) ip = `${NET}.${n}`
  if (!ip) throw new Error('нет свободных адресов')
  const kp = wgKeyPair()
  const peer: Peer = { name, ip, pub: kp.pub, psk: randomBytes(32).toString('base64'), added: new Date().toISOString() }
  s.peers = s.peers.filter((x) => x !== old).concat(peer)
  writeJson('state.json', s)
  applyElevated(s)
  const conf = clientConf(s, peer, kp.priv)
  if (args.includes('--text')) {
    // another PC: WireGuard for Windows → "Add Tunnel" → "Add empty tunnel..." → paste this
    process.stderr.write(`\nWireGuard на устройстве «${name}»: «Добавить пустой туннель», вставь всё между линиями:\n\n${'-'.repeat(40)}\n${conf}${'-'.repeat(40)}\n`)
  } else {
    process.stderr.write(`\nWireGuard на устройстве «${name}»: «+» → «Сканировать QR-код», имя туннеля любое (например afk).\n\n`)
    process.stderr.write(await qr(conf))
  }
  process.stderr.write(`\nНастройки (ключ этого устройства) нигде не сохранены: когда перенесёшь, нажми Enter, экран очистится.\n`)
  await ask('')
  process.stderr.write('\x1b[2J\x1b[H')
  process.stderr.write([
    `Устройство ${name} (${ip}) добавлено.`,
    'На нём: включи туннель и открой в Chrome',
    `  https://${SERVER_IP}:${s.gwPort}/__afk/ca.crt  — сертификат (предупреждение браузера тут ожидаемо, туннель уже защищён)`,
    '  Android: Настройки → Безопасность → Шифрование и учётные данные → Установить сертификат → Сертификат ЦС',
    `  отпечаток SHA-256 должен быть ${caFingerprint()}`,
    `затем https://${SERVER_IP}:${s.gwPort}/ → вход → меню Chrome → «Добавить на главный экран».`,
    '',
  ].join('\n'))
}

function off(): void {
  const s = loadState()
  applyElevated(s, { off: true })
  rmSync(OLD_STARTUP, { force: true })
  rmSync(p('serve.vbs'), { force: true })
  writeJson('sessions.json', [])
  process.stderr.write(`Удалённый доступ выключен: туннель, правила брандмауэра и запуск шлюза ярлыком удалены, входы закрыты.\nКлючи и сертификат остались в ${REMOTE_DIR} (afk remote setup включит всё снова). Проброс порта на роутере убери сам.\n`)
}

function status(): void {
  const s = loadState()
  let svc = 'нет'
  try { svc = execFileSync('sc.exe', ['query', `WireGuardTunnel$${TUNNEL}`], { encoding: 'utf8' }).match(/STATE\s*:\s*\d+\s+(\w+)/)?.[1] ?? '?' } catch { /* not installed */ }
  const sessions = readJson<Session[]>('sessions.json') ?? []
  process.stderr.write([
    `туннель ${TUNNEL}: ${svc}, ${SERVER_IP}, UDP ${s.wgPort}, адрес снаружи ${s.endpoint}`,
    `шлюз: https://${SERVER_IP}:${s.gwPort}/  пароль: ${readJson<Auth>('auth.json') ? 'задан' : 'НЕ задан (afk remote password)'}`,
    `устройства: ${s.peers.map((x) => `${x.name} ${x.ip}`).join(', ') || 'нет'}`,
    `открытые входы: ${sessions.length}`,
    `журнал: ${join(LOG_DIR, 'remote.log')}`,
    '',
  ].join('\n'))
}

// ---------------------------------------------------------------- gateway

const DSH = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const port = (srv.address() as { port: number }).port; srv.close(() => resolve(port)) })
  })
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = netConnect(port, '127.0.0.1')
    sock.setTimeout(1500)
    sock.once('connect', () => { sock.destroy(); resolve(true) })
    sock.once('error', () => resolve(false))
    sock.once('timeout', () => { sock.destroy(); resolve(false) })
  })
}

/** dsh web on 127.0.0.1:<free port>, restarted if it exits; the cookie its token buys stays in the gateway. */
class DshWeb {
  port = 0
  cookie = ''
  private child: ChildProcess | null = null
  private ready: Promise<void> | null = null
  constructor(private publicUrl: string) {}

  ensure(): Promise<void> {
    if (!this.ready) this.ready = this.start().catch((e) => { this.ready = null; throw e })
    return this.ready
  }

  private async start(): Promise<void> {
    if (!existsSync(DSH)) throw new Error(`нет DeepSeek Harness (${DSH})`)
    this.port = await freePort()
    // cmd /s /c drops the first and the last quote: the whole line is quoted once more
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${DSH}" --profile web --no-open --host 127.0.0.1 --port ${this.port} --public-url ${this.publicUrl}"`],
      { windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AFKLLM_API_KEY: process.env.AFKLLM_API_KEY ?? 'local' } })
    this.child = child
    const token = await new Promise<string>((resolve, reject) => {
      let out = ''
      const t = setTimeout(() => reject(new Error('dsh web не запустился за 90 с')), 90_000)
      let found = false
      const onData = (d: Buffer) => {
        if (found) return
        out += d.toString()
        const m = /[?&]token=([A-Za-z0-9_-]+)/.exec(out)
        if (m) { found = true; clearTimeout(t); resolve(m[1]) }
      }
      // everything dsh web prints goes to its own log (why it exited, if it does)
      const dshLog = join(LOG_DIR, 'remote-dsh.log')
      const keep = (d: Buffer) => { try { appendFileSync(dshLog, d.toString().replace(/([?&]token=)[A-Za-z0-9_-]+/g, '$1***')) } catch { /* best effort */ } }
      try { mkdirSync(LOG_DIR, { recursive: true }); appendFileSync(dshLog, `\n=== ${new Date().toISOString()} dsh web 127.0.0.1:${this.port}\n`) } catch { /* best effort */ }
      child.stdout!.on('data', (d: Buffer) => { keep(d); onData(d) })
      child.stderr!.on('data', (d: Buffer) => { keep(d); onData(d) })
      child.once('exit', (code) => { clearTimeout(t); reject(new Error(`dsh web вышел (код ${code}): ${out.slice(-500)}`)) })
    })
    child.once('exit', (code) => {
      log(`dsh web вышел (код ${code}), перезапущу при следующем запросе`)
      if (this.child === child) { this.child = null; this.ready = null; this.cookie = '' }
    })
    this.cookie = await new Promise<string>((resolve, reject) => {
      const r = httpRequest({ host: '127.0.0.1', port: this.port, path: `/?token=${token}`, headers: { host: `127.0.0.1:${this.port}` } }, (res) => {
        res.resume()
        const c = (res.headers['set-cookie'] ?? []).map((x) => x.split(';')[0]).filter((x) => x.startsWith('dsh-auth'))
        c.length ? resolve(c.join('; ')) : reject(new Error(`dsh web не выдал cookie (HTTP ${res.statusCode})`))
      })
      r.once('error', reject)
      r.end()
    })
    log(`dsh web: 127.0.0.1:${this.port}`)
  }

  stop(): void {
    const c = this.child
    this.child = null
    if (c?.pid) try { execFileSync('taskkill', ['/T', '/F', '/PID', String(c.pid)], { stdio: 'ignore' }) } catch { /* gone */ }
  }
}

const LOGIN_HTML = (msg: string) => `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">
<title>AFKLLM — вход</title><style>
:root{--bg:#151517;--fg:#e8e8ea;--muted:#9a9aa2;--line:#2c2c31;--accent:#4d8dff;--err:#ff6b6b}
@media (prefers-color-scheme: light){:root{--bg:#f6f6f7;--fg:#17171a;--muted:#5d5d66;--line:#d6d6dc;--accent:#2563eb;--err:#c62828}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.4 system-ui,sans-serif;padding:16px}
form{width:100%;max-width:340px;display:grid;gap:12px}h1{font-size:20px;margin:0 0 4px}
label{display:grid;gap:6px;font-size:14px;color:var(--muted)}
input{font:inherit;padding:12px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg)}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button{font:inherit;padding:12px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:600}
.err{color:var(--err);font-size:14px;min-height:1.4em;margin:0}</style></head><body>
<form method="post" action="/__afk/login"><h1>AFKLLM</h1>
<label>Пароль<input name="password" type="password" autocomplete="current-password" required autofocus></label>
<label>Код из приложения<input name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" autocomplete="one-time-code" required></label>
<button>Войти</button><p class="err">${msg}</p></form></body></html>`

async function serve(): Promise<void> {
  const s = loadState()
  const host = process.env.AFK_REMOTE_HOST ?? SERVER_IP // AFK_REMOTE_HOST=127.0.0.1: try the gateway without the tunnel
  const origin = `https://${host}:${s.gwPort}`
  const dsh = new DshWeb(`${origin}/`)
  const fails = new Map<string, { n: number; until: number; last: number }>()
  let recent: number[] = []
  let globalUntil = 0
  let starting: Promise<void> | null = null

  let sessions: Session[] = readJson<Session[]>('sessions.json') ?? []
  // afk remote password / device remove / logout-all edit the file while the gateway runs
  let sessionsMtime = 0
  const reloadSessions = () => {
    let m = 0
    try { m = statSync(p('sessions.json')).mtimeMs } catch { /* none yet */ }
    if (m !== sessionsMtime) { sessionsMtime = m; sessions = readJson<Session[]>('sessions.json') ?? [] }
  }
  const saveSessions = () => {
    try { writeJson('sessions.json', sessions); sessionsMtime = statSync(p('sessions.json')).mtimeMs } catch (e) { log(`sessions.json: ${(e as Error).message}`) }
  }
  let lastSave = 0

  const clientIp = (req: IncomingMessage) => (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
  const tokenOf = (req: IncomingMessage) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE.replace(/[-]/g, '\\-')}=([A-Za-z0-9_-]{20,})`).exec(req.headers.cookie ?? '')
    return m?.[1]
  }
  const session = (req: IncomingMessage): Session | null => {
    const t = tokenOf(req)
    if (!t) return null
    const h = createHash('sha256').update(t).digest('hex')
    reloadSessions()
    const now = Date.now()
    const x = sessions.find((q) => q.h === h)
    if (!x || x.ip !== clientIp(req) || now - x.seen > IDLE_MS || now - x.created > MAX_AGE_MS) return null
    x.seen = now
    if (now - lastSave > 60_000) { lastSave = now; saveSessions() }
    return x
  }

  /** The model + afk api, as scripts\harness.cmd -NoHarness starts them (their usual windows), if afk api is down. */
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
    // not no-referrer: under it Chrome sends "Origin: null" with a form POST, and the login form checks the origin
    'referrer-policy': 'same-origin',
  }
  const send = (res: ServerResponse, code: number, body: string, headers: OutgoingHttpHeaders = {}) => {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", ...security, ...headers })
    res.end(body)
  }

  const login = async (req: IncomingMessage, res: ServerResponse) => {
    const ip = clientIp(req)
    const now = Date.now()
    if (req.method === 'GET') return send(res, 200, LOGIN_HTML(''))
    if (req.method !== 'POST') return send(res, 405, '')
    if (req.headers.origin && req.headers.origin !== origin) return send(res, 403, '')
    const f = fails.get(ip)
    if (now < globalUntil || (f && now < f.until)) {
      log(`вход ${ip}: заблокирован`)
      return send(res, 429, LOGIN_HTML('Слишком много попыток. Подожди 15 минут.'))
    }
    let body = ''
    for await (const chunk of req) { body += chunk; if (body.length > 4096) return send(res, 413, '') }
    const form = new URLSearchParams(body)
    const auth = readJson<Auth>('auth.json')
    const pw = form.get('password') ?? ''
    const code = (form.get('code') ?? '').replace(/\s/g, '')
    let ok = false
    if (auth && pw && /^\d{6}$/.test(code)) {
      const step = totpStep(auth.totp, code, auth.lastStep)
      const passOk = checkPassword(pw, auth.pass) // always computed: the reply takes as long either way
      if (passOk && step !== null) { ok = true; writeJson('auth.json', { ...auth, lastStep: step }) }
    }
    if (!ok) {
      // a lock that ran out, or an hour without failures, starts the count again
      const fresh = !f || (f.until > 0 && now >= f.until) || now - f.last > 3600_000
      const n = (fresh ? 0 : f.n) + 1
      fails.set(ip, { n, until: n >= LOCK_AFTER ? now + LOCK_MS : 0, last: now })
      recent = recent.filter((t) => now - t < 3600_000).concat(now)
      if (recent.length >= GLOBAL_LOCK_AFTER) { globalUntil = now + 3600_000; log('вход: слишком много неудач со всех устройств, вход закрыт на час') }
      log(`вход ${ip}: неверно (${n})`)
      await new Promise((r) => setTimeout(r, 800))
      return send(res, 401, LOGIN_HTML(auth ? 'Неверный пароль или код.' : 'Пароль не задан: на ПК выполни afk remote password.'))
    }
    fails.delete(ip)
    const token = randomBytes(32).toString('base64url')
    reloadSessions()
    sessions = sessions.filter((x) => now - x.seen <= IDLE_MS && now - x.created <= MAX_AGE_MS)
      .concat({ h: createHash('sha256').update(token).digest('hex'), ip, created: now, seen: now, ua: String(req.headers['user-agent'] ?? '').slice(0, 160) })
    saveSessions()
    const peer = loadState().peers.find((x) => x.ip === ip)
    log(`вход ${ip}${peer ? ` (${peer.name})` : ''}: успешно`)
    ensureModel()
    send(res, 303, '', { location: '/', 'set-cookie': `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE_MS / 1000}` })
  }

  const upstreamHeaders = (req: IncomingMessage): OutgoingHttpHeaders | null => {
    const up = `127.0.0.1:${dsh.port}`
    const h: OutgoingHttpHeaders = { ...req.headers }
    h.host = up
    if (req.headers.origin) {
      if (req.headers.origin !== origin) return null
      h.origin = `http://${up}`
    }
    if (typeof req.headers.referer === 'string') h.referer = req.headers.referer.replace(origin, `http://${up}`)
    const own = (req.headers.cookie ?? '').split(/;\s*/).filter((c) => c && !c.startsWith(COOKIE + '=') && !c.startsWith('dsh-auth'))
    h.cookie = [...own, dsh.cookie].join('; ')
    return h
  }

  const proxy = async (req: IncomingMessage, res: ServerResponse) => {
    try { await dsh.ensure() } catch (e) { log((e as Error).message); return send(res, 502, 'DeepSeek Harness не запустился, см. журнал afk remote') }
    const headers = upstreamHeaders(req)
    if (!headers) return send(res, 403, '')
    const up = httpRequest({ host: '127.0.0.1', port: dsh.port, method: req.method, path: req.url, headers }, (ur) => {
      const h: OutgoingHttpHeaders = { ...security, ...ur.headers } // dsh's own headers win
      const cookies = (ur.headers['set-cookie'] ?? [])
      const renewed = cookies.map((x) => x.split(';')[0]).filter((x) => x.startsWith('dsh-auth'))
      if (renewed.length) dsh.cookie = renewed.join('; ')
      const rest = cookies.filter((x) => !x.startsWith('dsh-auth'))
      if (rest.length) h['set-cookie'] = rest; else delete h['set-cookie']
      if (typeof h.location === 'string') h.location = h.location.replace(`http://127.0.0.1:${dsh.port}`, origin)
      res.writeHead(ur.statusCode ?? 502, h)
      ur.pipe(res)
    })
    up.on('error', (e) => { if (!res.headersSent) send(res, 502, ''); else res.destroy(); log(`proxy: ${e.message}`) })
    req.pipe(up)
  }

  const server = createHttpsServer({ key: readFileSync(p('server.key')), cert: readFileSync(p('server.crt')), minVersion: 'TLSv1.2' }, (req, res) => {
    const url = req.url ?? '/'
    if (url === '/__afk/ca.crt') {
      // the certificate itself is public; inside the tunnel the channel is already authenticated by WireGuard
      res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="afkllm-remote-ca.crt"', ...security })
      return res.end(readFileSync(p('ca.crt')))
    }
    if (url.startsWith('/__afk/login')) return void login(req, res).catch((e) => { log(`login: ${(e as Error).message}`); if (!res.headersSent) send(res, 500, '') })
    if (url.startsWith('/__afk/logout')) {
      const t = tokenOf(req)
      if (t) { const h = createHash('sha256').update(t).digest('hex'); reloadSessions(); sessions = sessions.filter((x) => x.h !== h); saveSessions() }
      return send(res, 303, '', { location: '/__afk/login', 'set-cookie': `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` })
    }
    if (!session(req)) {
      const nav = req.method === 'GET' && /text\/html/.test(String(req.headers.accept ?? ''))
      return nav ? send(res, 303, '', { location: '/__afk/login' }) : send(res, 401, '')
    }
    if (req.method === 'GET' && (url === '/' || url.startsWith('/?'))) ensureModel()
    void proxy(req, res)
  })

  server.on('upgrade', async (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    if (!session(req)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return }
    try { await dsh.ensure() } catch { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return }
    const headers = upstreamHeaders(req)
    if (!headers) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
    const up = netConnect(dsh.port, '127.0.0.1', () => {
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

  const listen = (): void => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRNOTAVAIL') { setTimeout(listen, 5000); return } // the tunnel is not up yet (Windows is starting)
      log(`шлюз: ${e.message}`)
      process.exit(1)
    })
    server.listen(s.gwPort, host, () => log(`шлюз: https://${host}:${s.gwPort}/ (устройства: ${s.peers.map((x) => x.name).join(', ') || 'нет'})`))
  }
  listen()
  const stop = () => { dsh.stop(); process.exit(0) }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(sig, stop)
  process.on('exit', () => dsh.stop())
  await new Promise<void>(() => {})
}

export async function remoteMain(args: string[]): Promise<number> {
  const [cmd, ...rest] = args
  switch (cmd) {
    case 'setup': setup(rest); return 0
    case 'password': await password(); return 0
    case 'device': await device(rest); return 0
    case 'serve': await serve(); return 0
    case 'status': status(); return 0
    case 'endpoint': {
      // only the devices' configs carry it: no admin rights, devices added before keep their old address
      const s = loadState()
      if (!rest[0] || !/^[\w.:[\]-]+$/.test(rest[0])) throw new Error('afk remote endpoint <белый IP или имя>')
      s.endpoint = rest[0]
      writeJson('state.json', s)
      process.stderr.write(`внешний адрес: ${s.endpoint} (UDP ${s.wgPort}). Устройства, добавленные раньше, добавь заново.\n`)
      return 0
    }
    case 'logout-all': writeJson('sessions.json', []); process.stderr.write('все входы закрыты\n'); return 0
    case 'off': off(); return 0
    default:
      process.stderr.write(`afk remote — агент AFKLLM с телефона или другого ПК вне дома

  afk remote setup [--endpoint <белый IP>]                туннель WireGuard, сертификат, брандмауэр, запуск шлюза ярлыком
  afk remote password                                     пароль и одноразовые коды для входа
  afk remote device add <имя> [--text] | list | remove <имя>   устройства (QR-код или текст для WireGuard)
  afk remote serve                                        шлюз https://${SERVER_IP}:8443/ (его запускает ярлык «AFKLLM — запустить»)
  afk remote endpoint <белый IP или имя>                  внешний адрес роутера (для настроек устройств)
  afk remote status                                       что включено
  afk remote logout-all                                   закрыть все входы
  afk remote off                                          удалить всё (туннель, брандмауэр, запуск шлюза ярлыком)
`)
      return cmd ? 2 : 0
  }
}
