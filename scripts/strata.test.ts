// Which Strata Control afk starts (src/core/strata.ts strataRoot): the one `strata update` installed and named in
// components\control\active.json, else the installer's terminal\current. No Strata needed: a fake folder tree.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { mergeEngineArgs, strataRoot } from '../src/core/strata'

const home = mkdtempSync(join(tmpdir(), 'afk-strata-'))
after(() => rmSync(home, { recursive: true, force: true }))

test('strataRoot: the installer terminal when no update is active', () => {
  assert.equal(strataRoot(home), join(home, 'terminal', 'current'))
})

test('strataRoot: the Control folder named in active.json once it has python and serve', () => {
  const ctl = join(home, 'components', 'control')
  mkdirSync(join(ctl, '0.1.66', 'python'), { recursive: true })
  writeFileSync(join(ctl, 'active.json'), JSON.stringify({ version: '0.1.66', folder: '0.1.66' }))
  // python.exe and serve/ missing: an unfinished install is not used
  assert.equal(strataRoot(home), join(home, 'terminal', 'current'))
  writeFileSync(join(ctl, '0.1.66', 'python', 'python.exe'), '')
  mkdirSync(join(ctl, '0.1.66', 'serve'))
  assert.equal(strataRoot(home), join(ctl, '0.1.66'))
  writeFileSync(join(ctl, 'active.json'), '{broken')
  assert.equal(strataRoot(home), join(home, 'terminal', 'current'))
})

test('mergeEngineArgs replaces, adds and drops flags', () => {
  const base = ['--pack', 'p', '--spec', '4', '--vision']
  assert.deepEqual(mergeEngineArgs(base, { spec: '6', 'kv-grow': null, vision: '__off__' }), ['--pack', 'p', '--spec', '6', '--kv-grow'])
})

test('basaltCommand: serve flags, the pack name as the alias, bare flags', async () => {
  const { basaltCommand, basaltModelName } = await import('../src/core/basalt')
  const spec = { pack: join('C:', 'Models', 'x', 'Qwen4-35B-A3B-NVFP4.basalt'), args: { kv: 'int8', 'ple-io': 'ram', 'some-switch': null } }
  assert.equal(basaltModelName(spec), 'Qwen4-35B-A3B-NVFP4')
  const { args } = basaltCommand(spec, { port: 18301, host: '127.0.0.1', ctx: 262144 })
  assert.deepEqual(args, ['serve', '--model', spec.pack, '--host', '127.0.0.1', '--port', '18301', '--max-context', '262144',
    '--alias', 'Qwen4-35B-A3B-NVFP4', '--kv', 'int8', '--ple-io', 'ram', '--some-switch'])
})

test('rewriteChatBody: a profile effort table (Qwen4) keeps high, maps medium to high', async () => {
  const { rewriteChatBody, mapReasoningEffort } = await import('../src/core/server')
  const q4 = { xhigh: 'xhigh', high: 'high', medium: 'high', low: 'low' }
  assert.equal(mapReasoningEffort('high'), 'xhigh')            // Qwen3.8's table: no high
  assert.equal(mapReasoningEffort('high', q4), 'high')
  const body = Buffer.from(JSON.stringify({ messages: [], chat_template_kwargs: { reasoning_effort: 'medium' } }))
  const out = JSON.parse(rewriteChatBody(body, 'application/json', undefined, undefined, q4).toString())
  assert.equal(out.chat_template_kwargs.reasoning_effort, 'high')
})

test('retargetControl: a preset made with a Control that an update deleted uses the active one', async () => {
  const { retargetControl } = await import('../src/core/strata')
  const root = 'C:\\S\\components\\control\\0.1.79'
  const cfg = {
    cwd: 'C:\\S\\components\\control\\0.1.70', port: 1, nothing: null,
    args: ['--profile', 'C:\\S\\components\\control\\0.1.70\\data\\p.bin', 'C:\\S\\components\\control\\0.1.76\\data\\p.bin'],
    vision: { exe: 'C:\\S\\components\\engine\\0.1.70-win\\v.exe' },
  }
  assert.deepEqual(retargetControl(cfg, root, (d) => d.endsWith('0.1.70')), {
    cwd: root, port: 1, nothing: null, args: ['--profile', root + '\\data\\p.bin', cfg.args[2]], vision: cfg.vision,
  })
})
