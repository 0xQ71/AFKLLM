# `afk` — AFKLLM in the terminal

A command-line coding agent on top of the new headless core (`src/core`). It runs fully
locally against llama-server.

```powershell
scripts\afk.cmd                      # interactive session in the current folder
scripts\afk.cmd "fix the failing test"
scripts\afk.cmd --auto               # start in AUTO MODE
scripts\afk.cmd -p "what does src/core/agent.ts do?"     # print mode (one shot)
Get-Content task.md | scripts\afk.cmd -p --auto          # multi-line prompt: pipe it (cmd.exe cuts arguments at a newline)
scripts\afk.cmd -m ornith            # pick a model profile
scripts\afk.cmd --url http://127.0.0.1:8080              # use an already running llama-server
npm run afk -- --help
```

## Models

`-m/--model` takes a profile name or a `.gguf` path. Built-in profiles (tuned on the stage-0 bench,
RTX 5060 Ti 16 GB, files under `C:\Models`):

| profile | model | ctx | notes (stage 0, thinking on) |
|---|---|---|---|
| `q4-b` (default on RTX 50xx + 64 GB RAM) | Qwen4-35B-A3B NVFP4 (MoE, Basalt pack 34.4 GB, DFlash 2 drafter) on Basalt 0.10.0 | **512K** | KV nvfp4; 135–300 t/s decode (~150 at 128K deep), 7700–8600 t/s prefill; code 23/24, screenshots 25/25, Harness agent 15/15 and 8/8; 8/8 facts at 383K |
| `flash` (default with 64 GB RAM, no RTX 50xx) | Qwen3.8-Flash-Next IQ3_XXS (MoE, 47 GB of weights) on Strata | 256K (native) | **64 GB RAM**: 55–85 t/s (~60 at 200K deep), 750–1850 t/s prefill (llama.cpp b12063 on the same files: 18.5 / 300); needle 3/3 at 200K; Harness e2e: module + 18 tests in 94 s, a 12-file package + 23 tests + commit in 433 s |

### `q4-b`: the script filter

Qwen4 now and then slips a Chinese word into a Russian answer. Basalt 0.7.2+ can hold back letters of scripts a chat
does not use (`script_filter: "auto"` in a request), but it looks only at the system message and the last turn, and in
an agent's loop that turn is a tool result: after an English one it would hold back Cyrillic too. So `afk api` sends it
per request (`wantsScriptFilter` in `src/core/server.ts`): only when the system message has Cyrillic (the line that
names the model brings it), nothing in the chat or in files it read is in CJK, Hangul, Kana, Arabic, Hebrew, Thai or
Devanagari, and the user does not ask to write in such a language. A request's own `script_filter` wins. Measured 2026-12-13: 3 of 36
Russian answers had foreign letters without it, 0 of 36 with it; translation into such languages and exact copies of
such lines from a file still work. Bench of the profile: `docs/bench/2026-12-13-basalt-073.md`.

### `flash`: a MoE bigger than the GPU, on Strata

[Strata](https://github.com/Niko1221/Strata) (MIT) keeps the hottest experts in VRAM (~8.6 GB) and the rest in pinned
RAM (~40 GB), computed on the CPU, with int8 KV, a DFlash2 drafter and its own prefill kernels. `scripts\strata-setup.cmd`
runs `strata launch` once (model prepared where the GGUF files lie, engine + drafter download, thorough tune at 256K)
and saves the preset `afk-flash`. AFKLLM then starts Strata's own server (`serve/server.py`, the Python of the active
Control: `components\control\<folder>` from `control\active.json` after a `strata update`, else `terminal\current`) on a
copy of that launch config in `~/.afkllm/strata/` with the profile's overrides (`src/core/server.ts`,
`src/core/strata.ts`; engine flags also go to `user_args`, the only ones the server does not rebuild), on
:18301 where llama-server would run. Strata answers llama-server's `/health`, `/props`, `/slots/0?action=save|restore`
and OpenAI `/v1`, so the proxy, model switching and the image GPU swap (slot saved in 0.5 s, unload 1.6 s, reload
~80 s, restore 0.5 s) need no special path; the process tree is killed with `taskkill /T` because the engine is a
child of the Python server.

Strata 0.2.18 → 0.2.20 (engine 0.1.64 → 0.1.66, measured 2026-11-24 through `afk api`, same prompts, fresh caches):
on a 16 GB card 0.1.66 holds back 1280 MiB of VRAM against WDDM paging and keeps prompt chunks at 8192, which cost
36-46 % of prefill here (30K / 125K: 1591 / 1939 → 1020 / 1043 t/s) and some decode. The profile sets
`--vram-reserve-mib 350` (5139 expert slots, ~750 MB of VRAM left, 0.1.64 had 5188 / 738 MB) and `STRATA_NV_CHUNK=16`
(16384-token chunks): 1658 / 1984 t/s, decode 62-64 t/s short and 46-51 t/s deep (0.2.18: 60-66 / 47-52), the
125K needle found. The thorough tune of 0.2.20 itself said "already fastest" (it does not search these two).

Strata 0.2.20 → 0.2.23 (engine 0.1.66 → 0.1.70, measured 2026-11-30, same settings and bench): prefill 30K / 126K
1650-1834 / 1903-1956 t/s (0.2.20 the same day: 1642 / 1934), decode 60-62.5 t/s short and 47-51 t/s deep (0.2.20:
62-64 / 46-55, within run-to-run noise), the needle found, 8 screenshot quiz pages answered the same. The thorough
tune said "already fastest" again; a 600 MiB reserve (738 MB free) and `STRATA_DOT_X4=0` changed nothing, so the
profile is unchanged. Strata 0.2.30 (engine 0.1.73, Control 0.1.79, 2026-12-13) reads and answers the same (1590 / 1955,
64 and 43-52 t/s), and its thorough tune found nothing faster. Model load stays ~55 s: 40 GiB of experts read at the disk's ~0.9 GiB/s.
Strata 0.2.35 (engine 0.1.84, Control 0.1.87, 2026-12-20) decodes ~10 % faster (61 against 55 t/s on the same five
requests), but with ~46 GB of the model in RAM a 64 GB PC has ~4 GB left, and the engine's 3072 MiB RAM reserve kept
prompt chunks at 8192 and left no room to park the conversation: a 47K prompt read at 1333-1397 t/s and was read again
on the next turn. `STRATA_PREFILL_RAM_RESERVE_MIB=2048` (set by the profile) brings back 16384-token chunks: 2035 t/s,
and the repeated prompt is answered from the cache in 1.7 s. Engine 0.1.73 needs the same RAM. The model can live on
another disk (`cli.json` `profiles.flash.model` + `AFK_MODELS_DIR` for `strata-setup.cmd`): from a SATA SSD (870 EVO)
it loads in 125-160 s and answers as fast as from NVMe.

Vision on `flash`: Strata's elastic image encoder on the GPU (`vision: {gpu, elastic, max_tokens 4096,
elastic_idle_s 60}` + `vram_elastic`): it starts with the first picture (3-16 s), the expert cache keeps ~0.8 GB free
for it and takes it back 60 s after the last picture. A 36-frame contact sheet (1800x2665), time to the first token:
CPU 1K / 2K / 4K tokens 11 / 31-34 / 77 s, GPU 2.8 / 4.8 / 10 s; 2K reads all 18 caption words, 4K also a tiny
badge. While the encoder runs prefill is ~33 % slower (1120 vs 1665 t/s at 30K; only big uncached reads notice),
decode unchanged; afterwards the cache is full again. `vram_elastic` also lets another program borrow VRAM without an
unload: `POST :18301/v1/vram {"reserve_mib": N}` frees 5.6-8.2 GB in 35-450 ms, `{"reserve_mib": 0}` takes it back in
0.8-1 s to the full cache (8510 of 8509 MiB); the model keeps working meanwhile (~39 t/s decode with a 1 GB cache).

Profile overrides: `--conversation-cache-mib 4096` + `--conversation-cache-min-tokens 4096` park the conversation in
RAM while a side request (title, sub-agent, compaction) takes the slot (returning: 1.3 s instead of 19 s for 18K);
`--prompt-cache-every 4096` keeps the hybrid model's rewind checkpoints dense, so a client that rewrites its history
re-reads at most ~4K tokens; thinking budget 32768 per step (the Harness entry allows 40960 output tokens a step);
images capped at 1024 tokens. Sampling is the model card's thinking mode: temperature 1.0, top_p 0.95, top_k 20,
min_p 0, presence 0; reasoning effort `xhigh` (Harness "high"), which the card recommends for agent work.

Context: the native 262,144 tokens. Only 12 of the 48 layers keep K/V (2 heads x 256, int8), ~12 KB a token: 3.1 GB
of pinned RAM for the whole window, 32K cells per layer of it in VRAM. Checked at 200K: read in 108 s (1857 t/s),
3/3 needles at 10/50/90 % depth, decode 60-63 t/s at that depth, the next turn reused 200,071 tokens (4 s).
Harness compacts at ~210K.

Quantization: IQ3_XXS weights (3.0 bpw, 18 of 48 layers raised to IQ4_NL; ISTA-DASLab measured 99.4 % of BF16 on their
task average, GPQA-D 91.4 vs 91.9, LCB v6 86.3 vs 87.4); IQ3_S (+7.8 GB) does not fit next to Strata in 64 GB.

Memory: the engine commits ~61 GB, so the Windows commit limit (RAM + page file) must be about 96 GB or more; below
that Strata turns the conversation cache off itself. Update checks are off (`STRATA_UPDATE_CHECK=0`).

Why 104K and not more for the 27B: VRAM, not the model (native 262K). With MTP each 1K of context costs ~29 MiB
(q4 KV, the MTP layer's KV, and two flash-attention buffers that grow with context), and llama-server must stay
under ~15.5 GB dedicated — above that Windows silently moves memory into system RAM and generation drops to
6–40 t/s.

System RAM: llama-server reads the weights instead of memory-mapping them (`--load-mode none`): on Windows the
mapped file stayed resident even though the weights live on the GPU (13 GB working set idle, 23 GB after a long
session). Now it holds ~2 GB plus the prompt cache (`--cache-ram 4096`): when the prompt prefix changes (compaction,
a sub-agent) the old state, ~1.3 GB per 40K tokens, is parked in RAM, and returning to it takes ~3 s instead of ~70 s.
Task Manager still shows ~19 GB "committed" for the process. CUDA reserves that for its GPU buffers; it is not
physical RAM. The model files are built by `scripts/stage0/graft-mtp.py` (MTP layer grafted in, LM head swapped for
unsloth's imatrix Q5_K; tensor bytes are copied, nothing is re-quantized).

### Images (screenshots, photos)

`q4-b` loads its vision encoder into VRAM on the first picture (a 1280×720 test page with an answer at effort low:
~3 s). `flash` keeps its encoder on the GPU only while pictures come in (it borrows ~0.8 GB from the expert cache
and returns it 60 s after the last one). A custom `.gguf` profile sees images with an `mmproj` in its `args`.

- attach in the prompt: `look at @shot.png and fix the layout` (or `@"C:\path with spaces\photo.jpg"`)
- or let the agent open one: the `Read` tool shows `.png .jpg .jpeg .webp .gif .bmp` files to the model

Compaction keeps only the text (`[image]` markers), so pictures do not pile up in a long session.

`afk` starts llama-server itself on port 18300 and stops it on exit (`--keep-server` leaves it running,
and the next `afk` reuses it). Override or add profiles in `~/.afkllm/cli.json`:

```json
{
  "defaultProfile": "q4-b",
  "llamaServer": "C:\\Models\\llama.cpp\\b12063\\llama-server.exe",
  "profiles": { "q4-b": { "ctx": 262144 } }
}
```

## Permission modes (shift+tab cycles)

| mode | edits | commands |
|---|---|---|
| `default` | ask | ask |
| `acceptEdits` | auto | ask |
| `plan` | refused: investigate and present a plan | refused |
| `auto` — **AUTO MODE** | auto | auto |

AUTO MODE is meant for long unattended runs: the agent keeps a todo list and the host pushes it onward
while items are still open. Even in AUTO MODE it still asks before anything that is hard to undo or
leaves the project: writes outside the project folder, `git push`, `git reset --hard`, recursive
deletes of broad paths, registry/system commands, `curl … | sh` and similar. In print mode (`-p`) and
`serve --stdio` without a client answering, those are refused instead.

## Keys and commands

`esc` interrupts the agent · `enter` while it works queues your message · `\`+`enter` or `alt+enter`
for a new line · `ctrl+o` shows the model's thinking · `ctrl+t` shows todos · `ctrl+c` twice exits.

`/help` `/auto` `/plan` `/mode <m>` `/todos` `/compact [focus]` `/clear` `/clear-history` `/sessions` `/resume [id]`
`/status` `/exit`

The ↑/↓ input history lives only while the window is open; nothing you type is written anywhere except the
chat itself (the session). `/clear-history` forgets it without closing. Web searches are cached in memory only.

Sessions are saved to `<project>/.afkllm/sessions/` after every turn; `afk -c` continues the last one.
Project instructions are read from `AFKLLM.md` (or `AGENTS.md`) in the project root.

## Thinking

Thinking is always on: the model reasons before every step, and its reasoning from earlier steps
of the current request is sent back with each call (interleaved thinking), so it does not lose its train of thought
between tool calls. `ctrl+o` prints the reasoning; otherwise the spinner shows its last line.

Each step may think for up to 16384 tokens (`--reasoning-budget`); past that the server tells the model to wrap
up and act. It is a ceiling, not a target: Qwen3.6 typically uses 1–9K. To lift it, set
`"profiles": { "q36": { "args": { "reasoning-budget": "-1" } } }` in `~/.afkllm/cli.json`.

## Tools

`Read`, `Write`, `Edit` (exact string replace; a file must be Read before it is edited), `Glob`, `Grep`,
`Shell` (PowerShell on Windows, with background jobs for dev servers), `TodoWrite`, `Task` (read-only
sub-agent with a fresh context).

## Headless protocol (`afk serve --stdio`)

One JSON object per line. In: `{"type":"run","text":"…"}`, `{"type":"abort"}`,
`{"type":"mode","mode":"auto"}`, `{"type":"permission_response","id":1,"allow":true,"remember":false}`,
`{"type":"compact"}`, `{"type":"clear"}`, `{"type":"state"}`, `{"type":"exit"}`.
Out: `ready`, every `AgentEvent` from `src/core/types.ts`, `permission_request`, `idle`.
This is the seam the desktop app will move onto.

## Backend for an agent harness (`afk api`)

`scripts\afk.cmd api` serves the model and AFKLLM's own tools to an external agent harness (DeepSeek Harness,
opencode, ...) on this PC:

- `http://127.0.0.1:18300/v1`: OpenAI-compatible chat. llama-server itself runs on :18301 with the profile's
  vision projector. A proxy in front of it fills in the profile's sampling (Qwen: temp 0.6, top_p 0.95,
  top_k 20, min_p 0) when the client sends none, maps `reasoning_effort` high/max to the template's `xhigh`, and
  converts WebP images to PNG (llama-server cannot decode WebP). For `flash`, low / medium effort also get a thinking
  budget (`reasoning_budget_tokens` 2048 / 4096, profile `effortBudgets`) unless the request names one: the
  template's levels alone do not make the thinking reliably shorter (a quest screenshot took 9-176 s at any level,
  13-18 s with a 1K budget; first-year university test pages: 5-18 s, all right with 1K and 2K). high keeps the engine's 32K ceiling.
- `http://127.0.0.1:18300/mcp`: MCP (Streamable HTTP, stateless) with `generate_image` (Qwen-Image 2.1, GPU swap:
  the LLM is unloaded, ComfyUI draws, the LLM comes back with its KV cache; chat requests that arrive meanwhile
  wait), `screenshot` (a window or the screen) and `web_search` (keyless). Pictures are returned as MCP image
  content, so a vision model sees what it generated or captured.

One click for all of it: `scripts\harness.cmd` (desktop shortcut "AFKLLM + DeepSeek Harness") loads the default
profile (`q4-b`, else `flash`) without asking (`-Ask` asks, `-Model flash` picks one; `afk models` lists them), makes it the
default for new Harness chats, and starts DeepSeek Harness (it also sets `AFKLLM_API_KEY=local` for the user, which
the Harness provider needs). It opens two windows:

- **llama-server** (`scripts\afk-llama.ps1` = `afk llama` on :18301): the model alone, and under it its live work in
  Russian — prompt reading in %, generation speed, MTP acceptance, how full the context is, how long an image took
  to encode, errors. This window owns the model: Ctrl+C or closing it stops the model.
- **AFKLLM: прокси** (`afk api` on :18300): reuses the running llama-server. If the proxy stops or crashes, the
  model and its KV cache stay; start `afk api` again and the agent continues without re-reading the conversation.
  When the proxy has to restart llama (a model switch, an image), the new server is detached, so it keeps that
  property; the llama window keeps showing its progress (same log file) and still stops it on exit.

`scripts\afk-stop.cmd` is the counterpart: it stops Harness (with its MCP children), both windows, any llama-server,
the Strata server and an engine left without it, ComfyUI on :8190 and harness-watch, then reports the freed VRAM
(`-KeepHarness` stops only the model side). Other node/python processes are left alone.

`-Watch` also opens `scripts/harness-watch.mjs`, a live view of the agent's session: its reasoning, tool calls and
results, todo progress with a rough time estimate, context use, compactions, decode speed. `-NoHarness` starts only
the model and the proxy.

Images in agent sessions are the slow part of prompt reading: the vision projector runs on the CPU, and a 1920×1080
screenshot took 36 s and 2107 tokens (ArenaFPS run: prompts with two screenshots read at ~62 t/s instead of
400-700). The Harness profiles send images at most ~1366×768 (`requestImagePixelBudget: 1048576`): 15 s and 1099
tokens, on-screen text stays readable; 1024×576 is 7 s / 643 tokens but misreads small text.

The model thinks in English. The monitor shows the reasoning in Russian, and DeepSeek Harness Desktop translates
expanded reasoning to Russian (its reasoning-translation bundle, `targetLanguage: ru`). Both go to `afk api`'s
offline translator, nothing to Microsoft: the profile points the Harness translator's `bingEndpoint` at
`http://127.0.0.1:18300/translate/translatetext`, and `afk api` answers that endpoint in the Edge protocol
(`src/core/translate.ts`) by forwarding to `scripts/mt-server.py`, a CPU worker it starts on the first request and
that exits after 15 min idle. Models: OPUS-MT tc-big en→zle (with `>>rus<<`) and zle→en (Helsinki-NLP, CC-BY 4.0)
converted to CTranslate2 int8 (235 MB each, `C:\Models\mt`), 4 threads at idle priority, beam 2 (4 threads: a reasoning
block in ~2 s instead of ~3.4 s with 2, Qwen4 on Basalt keeps its speed; beam 1 is faster still but mistranslates). Code spans, paths,
file names, identifiers and symbols the model has no tokens for are swapped for placeholders and put back; a
sentence whose placeholder got lost stays in English. About 600 characters per 0.7 s; while it translates, the
Flash-Next decode on Strata (which uses the CPU for MoE experts) runs ~12 % slower (measured 48 → 42 t/s at 1 and 2
threads alike: the shared resource is memory bandwidth, so 2 threads finish sooner for the same cost). No text is
written to disk or logged: en→ru results stay in the worker's memory; Harness stores a chat's translations in that
chat's session and they go with it. Setup once: `scripts\mt-setup.cmd` (venv in `~/.afkllm/mt`, conversion, self-test).
Not installed → 503, Harness shows the original. `harness-watch.mjs --en` shows the original.

Switching models: `afk api` loads the profile a chat request names as its `model` (a profile name, or a `.gguf`
path = the first profile using that file). DeepSeek Harness lists `q4-b` (512K) and `flash` (256K) in its
model picker; choosing one swaps the engine (`q4-b` ~55 s, `flash` ~60-80 s; the conversation is re-read) while requests wait. Image
generation and switches take turns on the GPU. `GET /v1/models` lists the profiles with the loaded one marked.

In DeepSeek Harness, search runs through the harness's own `web_search` tool, so it gets the harness's search card
(how many results from which engines, then the sources with links): `harness/dsh-web-search-afkllm` is a search
provider for the harness that calls `GET http://127.0.0.1:18300/search?q=…` (JSON: `sources`, `engines`, `failed`).
Install it once per profile with `dsh plugin --profile desktop add link:<путь к AFKLLM>/harness/dsh-web-search-afkllm`;
the profile patch pins `web.searchProvider: afkllm` and connects MCP as `/mcp?exclude=web_search` so the model
does not see two search tools. Other MCP clients keep `web_search` on `/mcp`.

The search asks Yahoo, Bing, DuckDuckGo, Brave and Mojeek at once and fuses the rankings, plus Read the Docs (when the
query names a project hosted there, e.g. Godot), MDN (web topics), Stack Overflow, Wikipedia and GitHub. No keys. An
engine that answers with a captcha or a rate limit is left alone for a while (5 min, doubling up to an hour) and
the result says which engines did not answer; blocks are never worked around.

Godot API index: `node scripts/godot-api-index.mjs <godot.exe>` runs the engine's `--doctool` and writes
`~/.dsh/knowledge/godot-<version>-api.txt`, one line per class member (26K lines for 4.7.2). The harness rules
(`~/.dsh/AGENTS.md`) tell the agent to grep it before using a Godot name it is not sure of.

`--lan` also listens on the LAN for `/v1`; `/mcp` always answers this PC only. The DeepSeek Harness profile
used with it lives in `~/.dsh/profiles/desktop/cordis.patch.yml` (provider `afkllm`, one agent preset `afkllm`;
the shipped ones, `standard`, `ptc`, `minimal` and `cordis`, are switched off). What it adds over `standard`:

- MCP `context7` (`https://mcp.context7.com/mcp`, keyless): current docs and code examples of libraries and engines
  (`resolve-library-id`, then `query-docs`); the query text goes to context7.com. The rules in `~/.dsh/AGENTS.md`
  tell the agent to look an API up there before writing code against it.
- not used: bundle `dsh-experimental-terminal-bundle` (persistent PTY terminals). On this PC `terminal_open` fails
  with "PTY shell exited during startup" with Windows PowerShell 5.1 and with a portable PowerShell 7.6.9 alike
  (2026-11-13, workspace-write sandbox); background jobs (`job_output` / `job_kill`) cover dev servers instead.
- MCP `browser` = Playwright MCP 0.0.84 (`~/.dsh/mcp/playwright`, driving the installed Microsoft Edge): open a
  page, click, type, read the console and network, screenshots. Its 25 tools cost ~6K tokens of every prompt, cheap
  for the cached prefix of the 512K `q4-b`, so it is part of the one preset and the agent uses it when it needs to.
- permissions: `danger-full-access` («Полный доступ») by default, like Claude Code: no sandbox (its Low integrity
  level keeps browsers and many programs from starting) and no prompts; the hooks guard blocks what is dangerous.
  `workspace-auto` (writes only inside the project, no prompts), `workspace-write` (asks) and `read-only` remain.
- skills in `~/.dsh/skills`: `init`, `review`, `security-review`, `test`, `debug`, `godot`, `commit`, `remember`, `simplify`, `browser-test`.

The headless profile `~/.dsh/profiles/afk-headless` has Context7 too.

Hooks in the style of Claude Code: plugin `harness/dsh-hooks-afkllm` (linked into both profiles; row `hooks-afkllm`,
config `guard` / `check` / `stopCheck` / `stopMaxContinues` / `notify` / `checkers`). It uses the Harness's own
extension points: `ctx.tools.guard()` (built-in denials: deleting a drive root or the profile, formatting,
diskpart, reboot, Defender off, HKLM deletes, writes to the hook / profile settings), `tools/pre-execute` (`ask` before
`git push --force`, `reset --hard`, `clean -f`, `branch -D`, download-and-run; user PreToolUse commands),
`fs/write-intent` + `fs/edit-intent` (which files a tool call changed), `tools/post-execute` (syntax check of those
files: Python `ast`, `node --check`, TypeScript `transpileModule` from the project's `node_modules`, JSON, the
PowerShell parser, merge-conflict markers, `checkers: { ".ext": "command {file}" }`; problems are appended to the tool
result; user PostToolUse commands), `agent/turn-stopping` (re-check of the turn's edited files and user Stop commands;
a failure goes back to the agent with `agent.inject()`, at most `stopMaxContinues` = 3 times per turn; subagents are
skipped) and `turn/end` (a Windows toast as "DeepSeek Harness" after turns of `notify.minSeconds` = 60 s or more; off
in afk-headless). User hooks: `~/.dsh/hooks.json` and `<project>/.dsh/hooks.json`, Claude Code's format (`matcher`
is a regex over the Harness tool name or its Claude Code alias: `Bash` = `pwsh`, `Edit` = `edit` / `apply_patch`,
`Write` = `write`); a command runs through cmd.exe in the project folder with the event JSON on stdin; exit 2 blocks
with stderr, JSON stdout (`decision`, `hookSpecificOutput.permissionDecision` / `additionalContext`) works too; a
hook's `allow` never bypasses the Harness approval. Stop hooks run only in turns that edited files unless
`"always": true`. The project file runs only when its SHA-256 is in `~/.dsh/hooks-trust.json` (`/hooks trust`), so a
cloned repo or the agent itself cannot add commands that run outside the sandbox. Tests: `node --test
harness/dsh-hooks-afkllm/index.test.mjs`.

Private images straight from a prompt: `/image [WxH] [seed=N] <prompt>` (plugin `harness/dsh-image-afkllm`, linked
into the desktop profile) sends the prompt as written to `generate_image` on `afk api`, without the language model.
Nothing leaves the PC (only 127.0.0.1). The prompt is not in the Harness session log (`recordInput: false`), not
in the proxy console (`private` flag, not in the tool schema the model sees), and not inside the PNG: afk strips
the PNG text chunks where ComfyUI writes its workflow and prompt, and deletes ComfyUI's copy in
`~/.afkllm/comfy-output` (both for every generated image). Pictures go to `~/.afkllm/private-images/chat-<session id>` (outside the
Pictures library, one folder per chat, marked "not content indexed" so Windows Search keeps no entries) and open in
the default viewer (opening through the file association adds no "Recent" item; checked with Windows Photo Viewer).
`/image-clean` deletes this chat's pictures, their Windows "Recent" shortcuts and their ComfyUI copies (afk api names
them `afk_<chat folder>_<file>`; normally deleted right after each image, left only by a crash); other chats are not
touched. `/image-clean all` does it for every chat plus older pictures and any ComfyUI leftovers. Explorer's shared
thumbnail cache is not touched. The session itself is deleted in the Harness session list. The agent's own `generate_image`
is unchanged. Harness telemetry is off in the desktop profile: product analytics, product telemetry and the remote settings request
of Harness 0.3.0 (it sends the anonymous user id) disabled,
session telemetry `DISABLED` (`FEEDBACK_ONLY` would upload the whole session after a rating or `/feedback`). A
prompt with Cyrillic is first translated to English by the offline translator (`/translate/translatetext?from=ru&to=en`
on 127.0.0.1; Qwen-Image follows English much better). The English text goes to `generate_image` and into the
command's reply, so it is in that chat's session file until the chat is deleted (Harness logs a command's reply
verbatim and has no "show but do not record" option; the typed prompt itself stays unrecorded). The translator keeps
no copy (the ru→en direction has no cache at all); config `translate: false` turns translation off.
`/image-clean` does not touch the translator: it holds no prompts, and its en→ru cache holds no chat's data (each
chat's reasoning translations live in that chat). `POST /translate/forget` empties that cache by hand.

Screen reading (plugin `harness/dsh-screen-afkllm`, linked into the desktop profile): a global hotkey (default
`Ctrl+Alt+S`, config `hotkey`) pressed in any window, e.g. a test page or a game quest, captures that window and
sends it to the last-used chat as an ordinary user message: the picture (stored like a pasted image) plus the task
"read the text, solve it, put `Ответ: …` first, then explain" (config `prompt`). The answer lands in the chat, and its
`Ответ:` line also shows up as a Windows notification, so a game does not have to be left (config `notify`).
`/screen [question]` typed in Harness captures the window right behind Harness (the one used before switching);
`/screen status` shows the hotkey state and makes this chat the hotkey's target. A screenshot turn runs at its own
thinking level, then the chat gets its own level back (`agent.model.select`, this chat only; a busy chat switches
when its running turn ends): `low` by default (an answer in ~5-18 s), `/screen effort low|medium|high|chat` changes it
(saved in `~/.afkllm/screen.json`, config `effort`), `/screen high [question]` sets it for one capture. Capture is `capture.ps1` (GDI, no
modules): the window's area of the screen, or the window drawing itself (`PrintWindow`) when it is behind Harness on
the same monitor. Exclusive-fullscreen games can come out black: run them borderless/windowed. The temporary PNG
(%TEMP%\afkllm-screen) is deleted once it is in the chat. Needs a model with image input (q4-b, flash). Tests:
`node --test harness/dsh-screen-afkllm/index.test.mjs`.

## Design notes

- The system prompt is built once and never edited, so llama-server reuses the KV cache for the whole
  prefix. Stage 0 measured why: on Qwen3.6-35B-A3B an appended turn re-processed 26 tokens (1.3 s),
  a changed system prompt re-processed 15.7K tokens (50 s).
- Mode changes and host nudges ride on user messages as `<system-reminder>` blocks.
- At 80 % of the context the conversation is compacted into a summary plus the todo list.

## Project folder

`afk` works in the folder it is started from (or `--cwd <dir>`), like `git`. Reading, searching or writing outside that
folder asks first, in every mode. Starting in a risky place (a drive root, your user folder, Desktop / Downloads /
Documents, AppData, Windows, Program Files) asks whether to work there, pick another folder or exit; `-p` and `serve`
refuse such folders unless `AFK_ALLOW_FOLDER=1` is set. The desktop app asks the same when a folder is chosen, and
keeps sessions in `<project>/.afkllm/sessions`.

## Building for Windows

- `npm run build:cli` → `release/cli/afk.exe`: one file, no Node needed (esbuild bundle + Node single executable).
- `npm run dist` → `release/AFKLLM-<version>-x64-setup.exe`: the desktop installer.
