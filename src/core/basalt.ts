// Basalt (github.com/jesdga95/basalt, MIT) as a model server for the Qwen4-Exp MoE models on a Blackwell card: its own
// .basalt packs (NVFP4 experts, the n-gram table read from the SSD or RAM, MTP and DFlash 2 drafters inside), experts
// that do not fit in VRAM in RAM. The Windows release archive is unpacked into C:\Tools\basalt\<version> with a .venv
// (Python 3.12+, requirements.txt) and the CUDA 13 runtime DLLs (cudart, cuBLAS) beside bin\basalt.exe; `current` is a
// junction to the version in use. `basalt serve` speaks /health (loaded, service "basalt"), OpenAI /v1 and takes the
// chat template's reasoning_effort from chat_template_kwargs, so the proxy and the Harness work unchanged.
import { existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'

export interface BasaltSpec {
  /** the .basalt pack */
  pack: string
  /** `basalt serve` flags: { "kv": "int8" }, null = a bare flag */
  args?: Record<string, string | null>
  /** environment for the engine */
  env?: Record<string, string>
}

export const BASALT_HOME = process.env.AFK_BASALT_DIR || 'C:\\Tools\\basalt\\current'

export function basaltExe(home: string = BASALT_HOME): string {
  return join(home, 'bin', 'basalt.exe')
}

/** What is missing before this profile can start, as a message with the fix; undefined when ready. */
export function basaltMissing(spec: BasaltSpec): string | undefined {
  if (!existsSync(basaltExe())) return `Basalt is not installed (${basaltExe()}). Unpack its Windows release there (scripts\\stage0\\download-models.py --basalt).`
  if (!existsSync(join(BASALT_HOME, '.venv'))) return `Basalt has no .venv (${BASALT_HOME}): python -m venv .venv && .venv\\Scripts\\pip install -r requirements.txt`
  if (!existsSync(spec.pack)) return `Basalt pack not found: ${spec.pack}`
  return undefined
}

/** The model name the server reports (`--alias`): the pack's file name without .basalt. */
export function basaltModelName(spec: BasaltSpec): string {
  return basename(spec.pack).replace(/\.basalt$/i, '')
}

export function basaltCommand(spec: BasaltSpec, opts: { port: number; host: string; ctx: number }): {
  exe: string; args: string[]; cwd: string
} {
  const args = ['serve', '--model', spec.pack, '--host', opts.host, '--port', String(opts.port),
    '--max-context', String(opts.ctx), '--alias', basaltModelName(spec)]
  for (const [k, v] of Object.entries(spec.args ?? {})) {
    args.push(`--${k}`)
    if (v !== null) args.push(v)
  }
  const dir = spec.args?.['conversation-cache-dir']
  if (dir) mkdirSync(dir, { recursive: true })
  return { exe: basaltExe(), args, cwd: BASALT_HOME }
}

/** The server's /health when it is Basalt, else undefined. */
export async function basaltHealth(url: string): Promise<{ loaded?: boolean; model?: string } | undefined> {
  try {
    const h = await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).json() as { service?: string; loaded?: boolean }
    return h?.service === 'basalt' ? h : undefined
  } catch { return undefined }
}

/**
 * Unload the model gracefully before its process is killed: Basalt then writes the parked conversations to its disk
 * tier (`--conversation-cache-disk-mib`), and the next start restores a long chat in seconds instead of re-reading it
 * (195K tokens: 3.8 s instead of 29 s). Only for a server that says it is Basalt; false when nothing was unloaded.
 */
export async function basaltUnload(url: string, timeoutMs = 120_000): Promise<boolean> {
  try {
    const h = await basaltHealth(url)
    if (!h?.loaded) return false
    const r = await fetch(`${url}/unload`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(timeoutMs),
    })
    return r.ok
  } catch { return false }
}
