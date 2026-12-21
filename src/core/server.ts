// Starts (or reuses) a llama-server for a model profile. Profiles are tuned on the stage-0 bench
// (scripts/stage0/bench.py, RTX 5060 Ti 16 GB) and can be overridden in ~/.afkllm/cli.json:
//   { "llamaServer": "C:\\Models\\llama.cpp\\b12063\\llama-server.exe",
//     "defaultProfile": "q4-b",  (unset: q4-b with Basalt set up, else flash with 64 GB RAM and Strata — defaultProfileName)
//     "profiles": { "mine": { "model": "D:\\x.gguf", "ctx": 65536, "args": { "n-gpu-layers": "99" } } } }
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, networkInterfaces, totalmem } from 'node:os'
import { join } from 'node:path'
import type { Sampling } from './llm'
import { strataCommand, strataMissing, strataModelName, type StrataSpec } from './strata'
import { basaltCommand, basaltMissing, basaltModelName, type BasaltSpec } from './basalt'

export interface ModelProfile {
  label: string
  model: string
  ctx: number
  args: Record<string, string | null>
  sampling: Sampling
  thinking?: boolean
  /** set: the model runs on the Strata engine (strata.ts) instead of llama-server; `args` are then unused */
  strata?: StrataSpec
  /** set: the model runs on the Basalt engine (basalt.ts) instead of llama-server; `args` are then unused */
  basalt?: BasaltSpec
  /**
   * Thinking budget (tokens) the proxy adds to a chat request at a lower effort that names none of its own: the
   * template's low / medium are only a hint and do not make the thinking reliably shorter. Strata closes the thinking
   * at the budget (wrap-up, </think>, the answer). high / xhigh keep the engine's own ceiling.
   */
  effortBudgets?: Partial<Record<'low' | 'medium', number>>
  /**
   * Client effort -> the template's, for a model whose levels are not Qwen3.8's (xhigh / medium / low): Qwen4 takes
   * xhigh / high / low / off. Unset: mapReasoningEffort's Qwen3.8 table.
   */
  efforts?: Record<string, string>
  /**
   * The engine can hold back letters of a script the chat does not use (Basalt 0.7.2+ `script_filter`): the proxy asks
   * for it per request when that is safe (wantsScriptFilter). Qwen4 slips a Chinese word into Russian text now and then.
   */
  scriptFilter?: boolean
}

const MODELS = process.env.AFK_MODELS_DIR || 'C:\\Models'
/** Qwen4's template levels (xhigh / high / low / off) for the client's */
const QWEN4_EFFORTS: Record<string, string> = {
  xhigh: 'xhigh', max: 'xhigh', high: 'high', medium: 'high', low: 'low', minimal: 'low', none: 'off', off: 'off',
}
const QWEN_CODE: Sampling = { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0 }

export const BUILTIN_PROFILES: Record<string, ModelProfile> = {
  // ---- Qwen3.8-Flash-Next on Strata (2026-11-22): 512-expert MoE, 10 active, 47 GB of weights in GPU + RAM ----
  // ISTA-DASLab GSQ-RCO IQ3_XXS (LiveCodeBench v6 86.3 vs 87.4 for BF16). Strata keeps ~8.6 GB of the most-routed
  // experts in VRAM and the other ~40 GB in pinned RAM (CPU AVX2 kernels); shard 2 (the 29 GB n-gram table) is read
  // from the NVMe row by row. DFlash2 drafter, int8 KV with 32K cells per layer in VRAM and the rest streamed from RAM.
  // Measured: decode 55-80 t/s, prefill 750-1850 t/s (llama.cpp b12063 on the same files: 18.5 / 297). Load ~55-80 s.
  // 256K check (2026-11-23): a 200K-token prompt read in 108 s, 3/3 needles at 10/50/90 % depth, decode at that
  // depth still 60-63 t/s (sparse attention), the next turn reused 200,071 tokens and answered in 4 s.
  // The preset is made once by scripts\strata-setup.cmd (`strata launch ... --save-preset afk-flash`).
  flash: {
    label: 'Qwen3.8-Flash-Next IQ3_XXS (Strata) @256K',
    model: join(MODELS, 'ISTA-DASLab__Qwen3.8-Flash-Next-GSQ-RCO-GGUF', 'IQ3_XXS', 'Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf'),
    // the model's native window (262,144). Only 12 of 48 layers keep K/V (2 heads x 256, int8): ~12 KB a token,
    // 3.3 GB of pinned RAM for the whole window, 32K cells of it in VRAM
    ctx: 262144,
    args: {},
    strata: {
      preset: 'afk-flash',
      engineArgs: {
        // Park the conversation in RAM when a side request (session title, sub-agent, compaction) takes the slot,
        // instead of re-reading it afterwards (measured without: an 18K prompt re-read in 19 s; ~1.2 GB per 63K tokens).
        // Strata switches it off by itself when the Windows commit limit is tight: it needs RAM + page file >= ~96 GB.
        'conversation-cache-mib': '4096',
        // tiny side requests are not parked: they would push the long conversation out of the slots
        'conversation-cache-min-tokens': '4096',
        // The hybrid model can only rewind to a checkpoint: with the default one every 16K prompt tokens, a client
        // that rewrites its history re-read up to 16K tokens (seen once: a 12K first prompt read twice, 24 s).
        // Same number of checkpoints (--prompt-cache 6, ~118 MB each), just denser.
        'prompt-cache-every': '4096',
        // Strata 0.2.20 (engine 0.1.66) on a 16 GB card holds back 1280 MiB of VRAM against WDDM paging (#6128) and so
        // caches fewer experts: 4572 slots instead of 0.1.64's 5188, with 1.7 GB of VRAM left unused after loading.
        // 350 MiB brings it back to 5139 slots and ~750 MB free (0.1.64 ran stable with 738 MB free).
        'vram-reserve-mib': '350',
        // Keep the checkpoints spread back from the conversation's end (dense near it, thinner further back) instead
        // of only the most recent ones. Harness compaction replays the oldest part of the history byte-for-byte plus
        // a "summarize" message, i.e. it rewinds 20-40K tokens; the hybrid model can only rewind to a checkpoint, and
        // without this the nearest one was the system prompt (12K): seen 2026-11-23, 135-200K re-read in 75-124 s per
        // compaction. Measured 2026-11-30 on a 125K conversation rewound 33K: 8466 reused + 86678 read (45 s) without,
        // 89696 reused + 5446 read (7.6 s) with it. Strata 0.2.23's tune also turns it on; set here so it stays.
        'prompt-cache-spread': null,
      },
      config: {
        // 0.1.66 also keeps prompt chunks at 8192 on 16 GB cards (#5199); 16384 (0.1.64's) is what reads long prompts
        // fast here. Measured 2026-11-24, 30K / 125K prompts: 0.2.18 1591 / 1939 t/s, 0.2.20 as shipped 1020 / 1043,
        // 0.2.20 with these two settings 1658 / 1984; decode the same within noise (62-64 short, 46-51 deep).
        // Strata 0.2.23 (engine 0.1.70, 2026-11-30, same settings; its thorough tune: "already fastest"): 1650-1834 /
        // 1903-1956, decode 60-62.5 short and 47-51 deep, 8 screenshot quiz pages answered the same as on 0.2.20.
        // Tried and dropped: reserve 600 (5143 slots, 738 MB free: no faster), STRATA_DOT_X4=0 (#7075: no change).
        // Strata 0.2.35 (engine 0.1.84, 2026-12-20): with ~46 GB of the model in RAM a 64 GB PC has ~4 GB left, and
        // the engine keeps a 3072 MiB RAM reserve when it sizes prompt chunks: 8192-token chunks, a 47K prompt read
        // at 1333-1397 t/s and no room to park the conversation (the same prompt re-read). A 2048 MiB reserve gives
        // 16384-token chunks again: 2035 t/s, the repeated 47K prompt answered from the cache in 1.7 s. Decode the
        // same (45-68 t/s). Engine 0.1.73 behaves the same in that RAM; 0.1.84 decodes ~10 % faster.
        env: { STRATA_NV_CHUNK: '16', STRATA_PREFILL_RAM_RESERVE_MIB: '2048' },
        // GPU swap for images (swap.ts): the conversation goes to a file and comes back instead of being re-read
        slot_save_path: join(MODELS, '_kv'),
        // a ceiling against runaway thinking, twice the 27B's: the model card puts no limit on thinking and says a
        // shallower analysis costs more agent retries than it saves (~7 min at 75 t/s if a step ever uses it all;
        // agent steps measured 0.1-2.4K). The Harness model entry gives a step 40K: thinking + the answer.
        reasoning_budget_tokens: 32768,
        // screenshots: Strata's CPU reader defaults to 300 image tokens, too few to read text on a screen
        // Images read on the GPU, only while pictures come (Strata's elastic encoder, #533): the expert cache gives the
        // encoder ~0.8 GB while it runs and takes it back 60 s after the last picture. Measured 2026-11-24 on a 36-frame
        // contact sheet: CPU 1K/2K/4K tokens 11 / 31-34 / 77 s to the first token; GPU 2.8 / 4.8 / 10 s (first picture
        // +3-16 s to start the encoder); 2K reads all 18 caption words, 4K also tiny badges (the user's pick: 4K for
        // everything; a picture is ~4.2K tokens of context). While the encoder runs, prefill is ~33 % slower
        // (1120 vs 1665 t/s at 30K), decode unchanged; after the idle stop everything is back (1983 t/s).
        // elastic_idle_s 60 (Strata's default 120): the cache gets its VRAM back a minute sooner; shorter would restart
        // the encoder (+3-16 s) on most pictures of a screenshot loop, where pictures come 30-90 s apart
        vision: { max_tokens: 4096, gpu: true, elastic: true, elastic_idle_s: 60 },
        // also lets POST /v1/vram (on :18301) lend VRAM to another program, e.g. a video render: 35-450 ms to free
        // 5.6-8.2 GB, 0.8-1 s to take it back, the whole cache again (8510 of 8509 MiB). While the image encoder runs it
        // keeps its ~1.3 GB, which the cache gets back at the encoder's idle stop.
        vram_elastic: true,
      },
    },
    // the model card's thinking-mode sampling (also what its agentic evals used): temperature 1.0, not the 27B's 0.6
    sampling: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0 },
    // Measured 2026-11-27 on screenshots of tests (Harness /screen): low / medium / xhigh without a budget all took
    // 5-13 s on ordinary questions, but a Caesar-cipher quest took 9-176 s at any level (medium once thought 10K tokens
    // and answered wrong). low with a 1024 budget: 13-18 s, 3/3 right, ordinary questions unchanged (they think
    // 100-600 tokens). First-year university pages (calculus, linear algebra, ODE, CS, English, Russian; 36 runs):
    // 1024 and 2048 equally right and fast (the model stops by itself at ~300-800 tokens); 2048 = headroom for a long
    // page of questions at no cost on short ones (~17 s more at worst).
    // Harness: low = screenshots and session titles; medium = a capped agent step (steps use 0.1-2.4K).
    effortBudgets: { low: 2048, medium: 4096 },
  },
  // ---- Basalt (basalt.ts): Qwen4 from Basalt's own pack (2026-12-08; Flash-Next stays on Strata: on Basalt 48-50 t/s here) ----
  // Packs in C:\Models next to the GGUFs (models are never run from another disk); the n-gram table is read from RAM
  // (--ple-io ram), the experts that do not fit in VRAM stay in RAM. Effort, sampling and the 32K thinking ceiling as on Strata.
  // Qwen4-35B-A3B: the official BF16 checkpoint, experts NVFP4, MTP + DFlash 2 drafters in the pack. Its template
  // takes xhigh / high / low / off (the Harness sends low / high / xhigh). Native window 1M; KV stays in VRAM (elastic:
  // it takes cells from the expert cache as a chat grows). Measured 2026-12-08 on 16 GB: 512K keeps 195-210 t/s short,
  // 6255 t/s prompt + 117 t/s at 440K with recall; 1M at 834K fell to 1648 / 66 t/s (experts evicted) and lost recall.
  'q4-b': {
    label: 'Qwen4-35B-A3B NVFP4 (Basalt) @512K',
    model: join(MODELS, 'jesdga__Qwen4-35B-A3B-Basalt', 'Qwen4-35B-A3B-NVFP4.basalt'),
    ctx: 524288,
    args: {},
    basalt: {
      pack: join(MODELS, 'jesdga__Qwen4-35B-A3B-Basalt', 'Qwen4-35B-A3B-NVFP4.basalt'),
      args: {
        // kv nvfp4 (Basalt 0.7.3 runs it on the tensor cores): the whole 512K window takes 7.1 GB at most instead of
        // 10.6, so more experts stay in VRAM. Measured 2026-12-13 against int8 on 0.7.1 / 0.7.3: a 128K prompt read at
        // 8494 t/s (6923 / 8106), the decode mix 172 t/s (163 / 169); code tasks 15/18 (int8 12/18), a phrase in a
        // 382K-token prompt 4/4 (2/4). DFlash 2 stays: the fixed MTP head (Qwen's of 2026-12-07, in this pack) is ~5 %
        // faster in chat and prose and ~10 % slower on code, the same over the mix; DMTP is 9 % slower overall.
        // Basalt 0.10.0 (2026-12-20, same flags): the decode mix 191-192 t/s against 161 on 0.7.3 the same evening
        // (chat 139 / 121, code 270 / 217, agent 218 / 173), a 128K prompt 7672-8611 t/s (6835), 8/8 facts at 118K,
        // 213K and 383K, code tasks 11/12. Tried: --spec 12 (DFlash 2 keeps its 8-token window: 196, noise) and
        // --drafter mtp (192.8, but agent 203 and 128K decode 123-130 against 156): DFlash 2 stays.
        kv: 'nvfp4', 'ple-io': 'ram', vision: 'dynamic', 'max-running': '2', 'reasoning-budget-tokens': '32768',
        // conversations parked in RAM (a subagent takes the other slot) and on disk: afk unloads Basalt gracefully
        // (basaltUnload) before an /image swap, a model switch or exit, and the next start restores the chat
        // (195K tokens: 3.8 s instead of a 29 s re-read; ~11 KB a token on disk)
        'conversation-cache-mib': '4096', 'conversation-cache-disk-mib': '12288',
        'conversation-cache-dir': join(MODELS, '_kv', 'basalt'),
      },
    },
    // the model card's thinking sampling
    sampling: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0 },
    efforts: QWEN4_EFFORTS,
    effortBudgets: { low: 2048 },
    scriptFilter: true,
  },
}

const COMMON_ARGS: Record<string, string | null> = {
  'flash-attn': 'on',
  'cache-type-k': 'q8_0',
  'cache-type-v': 'q8_0',
  parallel: '1',
  'batch-size': '2048',
  'ubatch-size': '512',
  jinja: null,
  'no-webui': null,
  // lets the GPU swap (swap.ts) save/restore the KV cache around image generation instead of re-reading the context
  'slot-save-path': join(MODELS, '_kv'),
  // Thinking is always on; a per-step ceiling only stops runaway loops — a model that
  // needs less stops earlier. Stage 0: Qwen3.6 used up to ~9K on hard coding problems and never looped, Ornith 9B
  // looped past 16K on 3 of 16. Override per profile with args: { "reasoning-budget": "-1" } (unlimited).
  'reasoning-budget': '16384',
  'reasoning-budget-message': 'I have thought about this enough. Time to act on it.',
  // Read the weights instead of mapping them. On Windows llama.cpp cannot unmap the parts already copied to the GPU, so
  // with mmap the whole file stayed resident (+12.7 GB working set for a 13 GB model, 13.1 GB vs 2.1 GB idle); load time is the same.
  'load-mode': 'none',
  // Host-RAM prompt cache: when the prompt prefix changes (compaction, a sub-agent) the old slot state is parked here,
  // ~1.3 GB per 40K prompt on Qwen3.8 (KV + recurrent checkpoints), and coming back to it costs 3 s instead of ~70 s.
  // The default 8 GB grew llama-server to 23 GB in a long harness session; 4 GB keeps about three parked prompts.
  'cache-ram': '4096',
}

export interface CliConfig {
  llamaServer?: string
  defaultProfile?: string
  port?: number
  profiles?: Record<string, Partial<ModelProfile>>
}

export const CONFIG_DIR = join(homedir(), '.afkllm')
/** The profile `afk api` loaded last (at start or on a switch): the launcher's default choice (scripts\harness.ps1). */
const LAST_MODEL_FILE = join(CONFIG_DIR, 'last-model')

export function rememberModel(name: string): void {
  try { mkdirSync(CONFIG_DIR, { recursive: true }); writeFileSync(LAST_MODEL_FILE, name + '\n') } catch { /* only a default */ }
}

export function lastModel(): string | undefined {
  try { return readFileSync(LAST_MODEL_FILE, 'utf8').trim() || undefined } catch { return undefined }
}

export function loadConfig(): CliConfig {
  const p = join(CONFIG_DIR, 'cli.json')
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {} } catch { return {} }
}

/** RAM the `flash` profile needs: Strata pins ~40 GB of experts + the K/V and commits ~61 GB. */
export const FLASH_MIN_RAM_GB = 60

/**
 * The profile used when none is named: `defaultProfile` from cli.json, else the best one this PC can run —
 * `q4-b` (Qwen4-35B-A3B on Basalt, 512K) once Basalt and its pack are there (A/B 2026-12-08: 2-4x Strata's speed,
 * code / screenshots / agent tasks as good or better than Flash-Next), then `flash` (Qwen3.8-Flash-Next on Strata,
 * 256K) with 60+ GB of RAM once Strata and its preset are set up (scripts\setup.cmd). Neither set up: `q4-b`, so the
 * first request says what to install (scripts\setup.cmd).
 */
export function defaultProfileName(cfg: CliConfig = loadConfig()): string {
  if (cfg.defaultProfile) return cfg.defaultProfile
  const all = profiles(cfg)
  const q4b = all['q4-b']
  if (q4b?.basalt && existsSync(q4b.model) && !basaltMissing(q4b.basalt)) return 'q4-b'
  const flash = all.flash
  const ramGb = totalmem() / 1024 ** 3
  if (flash?.strata && ramGb >= FLASH_MIN_RAM_GB - 4 && existsSync(flash.model) && !strataMissing(flash.strata)) return 'flash'
  return 'q4-b'
}

export function profiles(cfg: CliConfig): Record<string, ModelProfile> {
  const out: Record<string, ModelProfile> = { ...BUILTIN_PROFILES }
  for (const [k, v] of Object.entries(cfg.profiles ?? {})) {
    const base = out[k] ?? { label: k, model: '', ctx: 32768, args: { 'n-gpu-layers': '99' }, sampling: QWEN_CODE }
    out[k] = { ...base, ...v, args: { ...base.args, ...(v.args ?? {}) }, sampling: { ...base.sampling, ...(v.sampling ?? {}) } } as ModelProfile
  }
  return out
}

/** Non-loopback IPv4 addresses of this machine (LAN). Link-local 169.254.x.x is skipped. */
export function lanIPv4(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const n of list ?? []) {
      const v4 = n.family === 'IPv4' || (n.family as unknown) === 4
      if (!v4 || n.internal) continue
      if (n.address.startsWith('169.254.')) continue
      out.push(n.address)
    }
  }
  return out
}

async function lanReachable(port: number): Promise<boolean> {
  const ips = lanIPv4()
  if (!ips.length) return false
  const checks = await Promise.all(ips.map(async (ip) => {
    try {
      const r = await fetch(`http://${ip}:${port}/health`, { signal: AbortSignal.timeout(1500) })
      return r.ok
    } catch {
      return false
    }
  }))
  return checks.some(Boolean)
}

export function findLlamaServer(cfg: CliConfig): string | null {
  const candidates = [
    process.env.AFK_LLAMA_SERVER,
    cfg.llamaServer,
    join(MODELS, 'llama.cpp', 'b12063', 'llama-server.exe'),
  ].filter(Boolean) as string[]
  return candidates.find((c) => existsSync(c)) ?? null
}

/**
 * The server answers (anyLoad) or answers with its model loaded. Strata's /health is ok with "loaded": false when it
 * runs unloaded (lazy / idle unload): it loads on the next request, so it counts as running, not as a free port.
 */
async function health(url: string, anyLoad = false): Promise<boolean> {
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) })
    if (!r.ok) return false
    if (anyLoad) return true
    const j = (await r.json().catch(() => ({}))) as { loaded?: boolean }
    return j.loaded !== false
  } catch {
    return false
  }
}

/** What a running server serves: llama-server's model path, or "strata:<model name>". '' when unknown. */
async function servedModel(url: string): Promise<string> {
  try {
    const h = (await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).json().catch(() => ({}))) as any
    if (h?.service === 'strata') return `strata:${h.model ?? ''}`
    if (h?.service === 'basalt') return `basalt:${h.model ?? ''}`
    const r = await fetch(`${url}/props`, { signal: AbortSignal.timeout(2000) })
    const j = (await r.json()) as any
    return String(j?.model_path ?? '')
  } catch {
    return ''
  }
}

/** servedModel's value for a profile. */
function servedId(profile: ModelProfile): string {
  if (profile.basalt) return `basalt:${basaltModelName(profile.basalt)}`
  return profile.strata ? `strata:${strataModelName(profile.strata)}` : profile.model
}

export interface RunningServer {
  url: string
  reused: boolean
  logPath?: string
  stop: () => void
  /** resolves true when the spawned process has ended by itself within `ms` (false: still running, or not ours) */
  waitExit?: (ms: number) => Promise<boolean>
}

/**
 * Reuses a healthy server already serving the same model on the port, otherwise spawns one.
 * onProgress gets short status lines while the model loads.
 * detached: the spawned llama-server outlives this process (afk api restarting a model that `afk llama` owned:
 * the proxy may crash or restart, the model and its KV cache stay). Its output goes straight to the log file, so
 * nothing breaks when the parent is gone; whoever owns the port stops it (`afk llama` on exit: killListener).
 */
/**
 * Strata loads the experts into RAM only when that much is free; else it reads them from the model file on every token
 * (2026-12-20: 11-18 t/s and a 300 t/s prompt instead of ~60 and ~2000). Windows can hold 10-15 GB of recently read
 * files in its own working set, which only a reboot or an admin tool gives back, so after a long session this can
 * happen with nothing else running. Say so in the model window (afk-llama.ps1) instead of running slow without a word.
 */
export function strataLowRam(engineLog: string): string | undefined {
  const text = engineLog.replace(/\u0000/g, '')
  const last = text.lastIndexOf('engine started')
  const run = last >= 0 ? text.slice(last) : text
  const m = /not enough RAM for the expert arena \(it needs ([\d.]+) GiB and ([\d.]+) GiB is available/.exec(run)
  return m ? `${m[1]} ${m[2]}` : undefined
}

function warnStrataLowRam(engineLog: string, serverLog: string): void {
  try {
    const low = strataLowRam(readFileSync(engineLog, 'latin1'))
    if (!low) return
    appendFileSync(serverLog, `[afk] low-ram ${low}\n`)
    console.error(`[afk] Strata: not enough free RAM for the experts (needs/available GiB: ${low}); they are read from disk, ` +
      'answers are several times slower. Close other programs (torrents, copying) or restart Windows, then reload the model.')
  } catch { /* no engine log: nothing to say */ }
}

export async function ensureServer(profile: ModelProfile, cfg: CliConfig, opts: {
  port?: number; ctx?: number; host?: string; onProgress?: (msg: string) => void; signal?: AbortSignal; detached?: boolean
} = {}): Promise<RunningServer> {
  const port = opts.port ?? cfg.port ?? 18300
  // Probe and the returned url stay on loopback. `host` is only the bind address (0.0.0.0 = LAN).
  const host = !opts.host || opts.host === 'localhost' ? '127.0.0.1' : opts.host
  const url = `http://127.0.0.1:${port}`
  if (await health(url, true)) {
    const served = await servedModel(url)
    if (served && served.toLowerCase() !== servedId(profile).toLowerCase()) {
      throw new Error(`port ${port} is busy with another model (${served}). Stop it or pass --port.`)
    }
    if (host !== '127.0.0.1' && !(await lanReachable(port))) {
      throw new Error(`port ${port} already has llama-server on localhost only. Stop it, then run \`afk api\` again so it listens on the LAN.`)
    }
    return { url, reused: true, stop: () => {} }
  }
  if (!profile.basalt && !existsSync(profile.model)) throw new Error(`model file not found: ${profile.model}`)
  const logDir = join(CONFIG_DIR, 'logs')
  mkdirSync(logDir, { recursive: true })
  mkdirSync(join(MODELS, '_kv'), { recursive: true })
  const logPath = join(logDir, `llama-server-${port}.log`)
  const name = profile.basalt ? 'Basalt' : profile.strata ? 'Strata' : 'llama-server'

  let exe: string, args: string[], cwd: string
  let env: NodeJS.ProcessEnv | undefined
  if (profile.basalt) {
    const missing = basaltMissing(profile.basalt)
    if (missing) throw new Error(missing)
    ;({ exe, args, cwd } = basaltCommand(profile.basalt, { port, host, ctx: opts.ctx ?? profile.ctx }))
    env = { ...process.env, ...(profile.basalt.env ?? {}), PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
  } else if (profile.strata) {
    const missing = strataMissing(profile.strata)
    if (missing) throw new Error(missing)
    ;({ exe, args, cwd } = strataCommand(profile.strata, { port, host, ctx: opts.ctx ?? profile.ctx, configDir: join(CONFIG_DIR, 'strata'), logDir }))
    // no daily update-feed read: nothing leaves the PC while serving
    env = { ...process.env, STRATA_UPDATE_CHECK: '0', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
  } else {
    const found = findLlamaServer(cfg)
    if (!found) throw new Error('llama-server.exe not found. Set AFK_LLAMA_SERVER or "llamaServer" in ~/.afkllm/cli.json, or pass --url.')
    exe = found
    cwd = join(exe, '..')
    args = ['-m', profile.model, '--host', host, '--port', String(port)]
    const all = { ...COMMON_ARGS, ...profile.args, 'ctx-size': String(opts.ctx ?? profile.ctx) }
    for (const [k, v] of Object.entries(all)) {
      if (v === '__off__') continue
      args.push(`--${k}`)
      if (v !== null) args.push(v)
    }
  }
  // the server writes the log file itself (not through a pipe of this process): `afk llama`'s window tails it,
  // and a detached server keeps logging after its parent exits
  const fd = openSync(logPath, 'w')
  writeSync(fd, `${exe} ${args.join(' ')}\n\n`)
  const child: ChildProcess = spawn(exe, args, { windowsHide: true, cwd, env, stdio: ['ignore', fd, fd], detached: !!opts.detached })
  closeSync(fd)
  if (opts.detached) child.unref()
  let exited: number | null | undefined
  const gone = new Promise<void>((r) => child.on('exit', (c) => { exited = c; r() }))
  const waitExit = (ms: number) => Promise.race([gone.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())])
  const stop = () => {
    if (exited === undefined && child.pid) {
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      else child.kill()
    }
  }

  const t0 = Date.now()
  while (Date.now() - t0 < 600_000) {
    if (opts.signal?.aborted) { stop(); throw new Error('aborted') }
    if (exited !== undefined) throw new Error(`${name} exited with code ${exited} while loading; see ${logPath}`)
    if (await health(url)) {
      if (profile.strata) warnStrataLowRam(join(logDir, `strata-engine-${port}.log`), logPath)
      return { url, reused: false, logPath, stop, waitExit }
    }
    opts.onProgress?.(`loading ${profile.label} · ${Math.round((Date.now() - t0) / 1000)}s`)
    await new Promise((r) => setTimeout(r, 1000))
  }
  stop()
  throw new Error(`${name} did not become ready in 10 min; see ${logPath}`)
}

/** Qwen3.8's chat template only accepts xhigh, medium, and low. Clients often send OpenAI's "high". A profile's own
 * table (ModelProfile.efforts) wins; a level it does not name passes as sent. */
export function mapReasoningEffort(level: string, table?: Record<string, string>): string {
  if (table) return table[level.toLowerCase()] ?? level
  switch (level.toLowerCase()) {
    case 'medium': return 'medium'
    case 'low': case 'minimal': return 'low'
    case 'xhigh': case 'high': case 'max': return 'xhigh'
    default: return 'xhigh'
  }
}

/** The effort a chat body asks for (top-level, `reasoning.effort` or the template kwarg), mapped; undefined: none. */
function bodyEffort(body: Record<string, unknown>, table?: Record<string, string>): string | undefined {
  const r = body.reasoning, k = body.chat_template_kwargs
  const raw = [body.reasoning_effort, r && typeof r === 'object' ? (r as Record<string, unknown>).effort : undefined,
    k && typeof k === 'object' ? (k as Record<string, unknown>).reasoning_effort : undefined]
    .find((v): v is string => typeof v === 'string' && v.length > 0)
  return raw === undefined ? undefined : mapReasoningEffort(raw, table)
}

/** What the proxy tells the model about itself: the profile label, e.g. "Qwen4-35B-A3B NVFP4 (Basalt) @512K". */
export function modelIdentity(label: string): string {
  return `[AFKLLM] The model answering in this chat is ${label}, running locally on this PC. If asked which model you are (по-русски: какая ты модель), ` +
    'name exactly this one; older model names elsewhere in this prompt are outdated.'
}

/** Scripts Basalt's guard watches, without Cyrillic: Hebrew, Arabic, Devanagari, Thai, Hangul, Kana, CJK. */
const FOREIGN_SCRIPT = /[\u0590-\u06ff\u0750-\u077f\u08a0-\u08ff\u0900-\u097f\u0e00-\u0e7f\u1100-\u11ff\u3000-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\ua8e0-\ua8ff\uac00-\ud7af\uf900-\ufaff\ufb1d-\ufb4f\uff01-\uff9f\ud840-\ud87a]/
/** a request to write in such a language; "убери китайские слова" is not one */
const FOREIGN_LANGUAGE = /(?:на|по)[- ](?:китайск|японск|корейск|арабск|тайск)|на (?:иврит|хинди)|иероглифами|(?:in|to|into) (?:simplified |traditional )?(?:chinese|japanese|korean|arabic|hebrew|thai|hindi|mandarin|kanji)\b/i

/** Harness' own hint in a sandbox error names a menu item in Chinese too: not text the chat works with. */
const HARNESS_UI_HINT = /\(Chinese UI: [^)\n]{1,40}\)/g

function messageText(m: Record<string, unknown>): string {
  if (typeof m.content === 'string') return m.content
  if (!Array.isArray(m.content)) return ''
  return (m.content as Record<string, unknown>[]).map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
}

/**
 * Whether Basalt's `script_filter: auto` is safe for this chat. The engine lets through only the scripts of the system
 * message and of the last user turn, and in an agent's loop that turn is a tool result: after an English one it would
 * hold back the Cyrillic of a Russian answer, and it would damage the first character of foreign text being copied from
 * a file. So: only when the system message has Cyrillic (modelIdentity brings it), nothing the model reads holds
 * another guarded script, and the user does not ask to write in a language that uses one. The model's own messages do not count: one
 * slip there must not switch the filter off.
 */
export function wantsScriptFilter(messages: Record<string, unknown>[]): boolean {
  let cyrillic = false
  for (const m of messages) {
    if (m.role === 'assistant') continue
    const text = messageText(m).replace(HARNESS_UI_HINT, '')
    if (FOREIGN_SCRIPT.test(text)) return false
    if (m.role === 'user' && FOREIGN_LANGUAGE.test(text)) return false
    if ((m.role === 'system' || m.role === 'developer') && /[\u0400-\u04ff]/.test(text)) cyrillic = true
  }
  return cyrillic
}

function mapEffortField(value: unknown, table?: Record<string, string>): { value: string; changed: boolean } | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const mapped = mapReasoningEffort(value, table)
  return { value: mapped, changed: mapped !== value }
}

/**
 * Rewrite an OpenAI chat body for llama-server: reasoning_effort "high" → the template's "xhigh" (it 500s on others),
 * and the profile's sampling (Qwen: temp 0.6, top_p 0.95, top_k 20, min_p 0) for every field the client did not set —
 * harness clients send none, and llama-server's own defaults (temp 0.8, top_k 40, min_p 0.05) are worse for code.
 */
export function rewriteChatBody(raw: Buffer, contentType?: string, sampling?: Sampling,
  effortBudgets?: ModelProfile['effortBudgets'], efforts?: ModelProfile['efforts'], identity?: string, scriptFilter?: boolean): Buffer {
  if (contentType && !contentType.toLowerCase().includes('json')) return raw
  if (!raw.length) return raw
  const text = raw.toString('utf8')
  const fill = Object.entries(sampling ?? {}).filter(([, v]) => typeof v === 'number')
  if (!text.includes('reasoning') && !fill.length && !identity) return raw
  let body: Record<string, unknown>
  try { body = JSON.parse(text) as Record<string, unknown> } catch { return raw }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return raw
  let changed = false
  const top = mapEffortField(body.reasoning_effort, efforts)
  if (top?.changed) { body.reasoning_effort = top.value; changed = true }
  const reasoning = body.reasoning
  if (reasoning && typeof reasoning === 'object') {
    const effort = mapEffortField((reasoning as Record<string, unknown>).effort, efforts)
    if (effort?.changed) { (reasoning as Record<string, unknown>).effort = effort.value; changed = true }
  }
  const kwargs = body.chat_template_kwargs
  if (kwargs && typeof kwargs === 'object') {
    const effort = mapEffortField((kwargs as Record<string, unknown>).reasoning_effort, efforts)
    if (effort?.changed) { (kwargs as Record<string, unknown>).reasoning_effort = effort.value; changed = true }
  }
  if (Array.isArray(body.messages)) {
    for (const [k, v] of fill) {
      if (body[k] === undefined || body[k] === null) { body[k] = v; changed = true }
    }
    // which model answers: a model does not know its own weights and believes the prompt, so the proxy, which knows
    // the profile it serves, says it at the end of the system message (constant per model: the cached prefix stays)
    if (identity) {
      const msgs = body.messages as Record<string, unknown>[]
      const sys = msgs[0]
      if (sys && (sys.role === 'system' || sys.role === 'developer')) {
        if (typeof sys.content === 'string') {
          if (!sys.content.includes(identity)) { sys.content = `${sys.content}\n\n${identity}`; changed = true }
        } else if (Array.isArray(sys.content)) {
          if (!JSON.stringify(sys.content).includes(JSON.stringify(identity).slice(1, -1))) { sys.content.push({ type: 'text', text: identity }); changed = true }
        }
      } else { msgs.unshift({ role: 'system', content: identity }); changed = true }
    }
    if (scriptFilter && body.script_filter == null && wantsScriptFilter(body.messages as Record<string, unknown>[])) {
      body.script_filter = 'auto'
      changed = true
    }
    const effort = bodyEffort(body, efforts)
    const budget = effort === 'low' || effort === 'medium' ? effortBudgets?.[effort] : undefined
    if (budget && body.reasoning_budget_tokens == null && body.thinking_budget_tokens == null) {
      body.reasoning_budget_tokens = budget
      changed = true
    }
  }
  return changed ? Buffer.from(JSON.stringify(body)) : raw
}

/**
 * WebP → PNG results by the WebP payload's hash, most recently used last. A chat resends every image it still holds
 * with each step (Harness: up to 50), so without this the proxy decoded and re-encoded all of them every time:
 * measured 41 ms per 1395x750 screenshot, ~2 s per step at 50 images (2026-11-30). Capped by size, not count.
 */
const pngCache = new Map<string, string>()
let pngCacheBytes = 0
const PNG_CACHE_MAX_BYTES = 384 * 1024 * 1024

function cachePng(key: string, png: string): void {
  pngCache.set(key, png)
  pngCacheBytes += png.length
  for (const [k, v] of pngCache) {
    if (pngCacheBytes <= PNG_CACHE_MAX_BYTES || k === key) break
    pngCache.delete(k)
    pngCacheBytes -= v.length
  }
}

/**
 * llama-server (stb_image) cannot decode WebP, but harness clients re-encode images to WebP (alpha) before sending.
 * Turn every data:image/webp URL in a chat body into PNG (each distinct image once: pngCache). Needs @napi-rs/canvas
 * (absent in the single-file exe: then the body passes unchanged). Returns the original buffer when there is nothing
 * to convert.
 */
export async function webpToPng(raw: Buffer): Promise<Buffer> {
  if (!raw.includes('data:image/webp')) return raw
  let canvas: typeof import('@napi-rs/canvas')
  try { canvas = await import('@napi-rs/canvas') } catch { return raw }
  let body: unknown
  try { body = JSON.parse(raw.toString('utf8')) } catch { return raw }
  let changed = 0
  const convert = async (url: string): Promise<string> => {
    const m = /^data:image\/webp;base64,(.+)$/s.exec(url)
    if (!m) return url
    const key = createHash('sha1').update(m[1]).digest('hex')
    const hit = pngCache.get(key)
    if (hit) {
      pngCache.delete(key)
      pngCache.set(key, hit)
      changed++
      return hit
    }
    try {
      const img = await canvas.loadImage(Buffer.from(m[1], 'base64'))
      const c = canvas.createCanvas(img.width, img.height)
      c.getContext('2d').drawImage(img, 0, 0)
      changed++
      const png = 'data:image/png;base64,' + c.toBuffer('image/png').toString('base64')
      cachePng(key, png)
      return png
    } catch { return url }
  }
  const walk = async (v: unknown): Promise<void> => {
    if (Array.isArray(v)) { for (const x of v) await walk(x); return }
    if (!v || typeof v !== 'object') return
    const o = v as Record<string, unknown>
    for (const [k, x] of Object.entries(o)) {
      if (typeof x === 'string' && (k === 'url' || k === 'image_url') && x.startsWith('data:image/webp')) o[k] = await convert(x)
      else if (x && typeof x === 'object') await walk(x)
    }
  }
  await walk((body as Record<string, unknown>)?.messages)
  return changed ? Buffer.from(JSON.stringify(body)) : raw
}

/** The `model` field of a JSON chat request, if any. */
export function chatModel(body: Buffer): string | undefined {
  try { const m = JSON.parse(body.toString('utf8'))?.model; return typeof m === 'string' && m ? m : undefined } catch { return undefined }
}

/**
 * Which profile a client's `model` names: a profile name, or a .gguf path (the first profile using that file, so the
 * plain path means the default profile of that file). Anything else (llama's own id, "gpt-4") names none.
 */
export function profileForModel(model: string | undefined, all: Record<string, ModelProfile>): string | undefined {
  if (!model) return undefined
  if (all[model]) return model
  const m = model.toLowerCase()
  return Object.keys(all).find((k) => all[k].model.toLowerCase() === m)
}

export interface LanProxy {
  port: number
  stop: () => void
  /**
   * Resolves when no request is running on the model server any more (or after `ms`): an image swap or a model switch
   * waits for it, so it does not cut off an answer being written (a subagent's, a second chat's). Requests that arrive
   * meanwhile wait at the gate and do not count.
   */
  idle: (ms: number) => Promise<void>
}

/** A path the proxy answers itself instead of forwarding to llama-server (e.g. /mcp). Gets the whole body. */
export type ProxyRoute = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>

export interface LanProxyOptions {
  listenHost?: string
  listenPort: number
  upstreamPort: number
  /** sampling defaults filled into chat requests that do not set them (a function: read per request, after onChat) */
  sampling?: Sampling | (() => Sampling | undefined)
  /** thinking budgets for low / medium effort (ModelProfile.effortBudgets), read per request like `sampling` */
  effortBudgets?: () => ModelProfile['effortBudgets']
  /** the profile's effort table (ModelProfile.efforts), read per request */
  efforts?: () => ModelProfile['efforts']
  /** a line naming the model that answers, appended to the system message (read per request, after onChat) */
  identity?: () => string | undefined
  /** the engine knows `script_filter` (ModelProfile.scriptFilter), read per request */
  scriptFilter?: () => boolean | undefined
  /**
   * Called for each chat request with its `model` field once the gate is open, before the request is forwarded:
   * `afk api` loads the profile the client asked for here (the request waits). A throw answers 503.
   */
  onChat?: (model: string | undefined) => Promise<void>
  /** resolves when llama-server may take requests (pending while the GPU swap has it unloaded) */
  gate?: () => Promise<void>
  /** exact paths (no query) answered by the proxy */
  routes?: Record<string, ProxyRoute>
}

/**
 * LAN front for a localhost llama-server. The public port is this proxy; llama-server stays on loopback.
 * Chat requests get reasoning_effort mapped and sampling defaults filled in (rewriteChatBody); while the gate is
 * closed (image generation swapped the LLM out) requests wait instead of failing.
 */
export function startLanProxy(opts: LanProxyOptions): Promise<LanProxy> {
  const host = opts.listenHost ?? '127.0.0.1'
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const path = (req.url ?? '/').split('?')[0]
      const route = opts.routes?.[path]
      if (route) {
        Promise.resolve(route(req, res, body)).catch((e) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: (e as Error).message, type: 'server_error' } }))
        })
        return
      }
      const chat = /\/chat\/completions$/.test(path)
      const gate = () => (opts.gate ? opts.gate().catch(() => {}) : Promise.resolve())
      if (!chat) { gate().then(() => forwardToLlama(req, res, body, opts.upstreamPort)); return }
      ;(async () => {
        await gate()
        if (opts.onChat) await opts.onChat(chatModel(body))
        const sampling = typeof opts.sampling === 'function' ? opts.sampling() : opts.sampling
        const out = rewriteChatBody(body, req.headers['content-type'], sampling, opts.effortBudgets?.(), opts.efforts?.(), opts.identity?.(), opts.scriptFilter?.())
        forwardToLlama(req, res, await webpToPng(out).catch(() => out), opts.upstreamPort)
      })().catch((e) => {
        if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: (e as Error).message, type: 'server_error' } }))
      })
    })
  })
  server.requestTimeout = 0
  server.headersTimeout = 0
  server.keepAliveTimeout = 120_000
  return new Promise((resolve, reject) => {
    const fail = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`port ${opts.listenPort} is already in use. Stop the previous afk api (llama-server is still bound there) and run it again.`))
      } else reject(err)
    }
    server.once('error', fail)
    server.listen(opts.listenPort, host, () => {
      server.removeListener('error', fail)
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : opts.listenPort
      resolve({ port, stop: () => { server.closeAllConnections?.(); server.close() }, idle })
    })
  })
}

/** requests forwarded to the model server and not finished yet (LanProxy.idle) */
let inFlight = 0
const idleWaiters = new Set<() => void>()
function idle(ms: number): Promise<void> {
  if (!inFlight) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => { clearTimeout(t); idleWaiters.delete(done); resolve() }
    const t = setTimeout(done, ms)
    idleWaiters.add(done)
  })
}

function forwardToLlama(req: IncomingMessage, res: ServerResponse, body: Buffer, upstreamPort: number): void {
  inFlight++
  res.once('close', () => { if (--inFlight === 0) for (const w of [...idleWaiters]) w() })
  const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: `127.0.0.1:${upstreamPort}` }
  delete headers['transfer-encoding']
  headers['content-length'] = String(body.length)
  const up = httpRequest({
    hostname: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers,
  }, (upstream) => {
    res.writeHead(upstream.statusCode ?? 502, upstream.headers)
    upstream.pipe(res)
  })
  // the client hung up (agent cancelled): stop llama-server generating for nobody
  res.on('close', () => { if (!res.writableFinished) up.destroy() })
  up.on('error', () => {
    if (res.headersSent) { res.end(); return }
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'llama-server is not reachable', type: 'server_error' } }))
  })
  up.end(body)
}
