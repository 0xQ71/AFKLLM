# Basalt (github.com/jesdga95/basalt, MIT) + its Qwen4-35B-A3B NVFP4 pack for the profile q4-b. Safe to run again:
# done steps are skipped. Called by scripts\setup.cmd -Model q4-b; alone: scripts\basalt-setup.cmd.
#   1. the Windows release and the pack (~34 GB) through scripts\stage0\download-models.py --basalt
#      (engine in C:\Tools\basalt\<version>, the pack under the models folder);
#   2. the junction C:\Tools\basalt\current -> that version (AFKLLM starts current\bin\basalt.exe);
#   3. the server's Python environment: .venv on Python 3.12+ with requirements.txt;
#   4. the CUDA 13 runtime DLLs (cudart, cuBLAS) beside basalt.exe, from NVIDIA's pip wheels (the release ships none).
# Needs an NVIDIA Blackwell card (RTX 50xx, compute capability 12.0) and a current driver.
param([string]$ModelsDir = '', [switch]$Yes)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$root = Split-Path -Parent $PSScriptRoot
if (-not $ModelsDir) { $ModelsDir = if ($env:AFK_MODELS_DIR) { $env:AFK_MODELS_DIR } else { 'C:\Models' } }
$base = 'C:\Tools\basalt'
# the release the downloader fetches (one place: download-models.py BASALT_TAG)
$tag = ([regex]::Match((Get-Content (Join-Path $root 'scripts\stage0\download-models.py') -Raw), 'BASALT_TAG = "([^"]+)"')).Groups[1].Value
$home_ = Join-Path $base $tag
$pack = Join-Path $ModelsDir 'jesdga__Qwen4-35B-A3B-Basalt\Qwen4-35B-A3B-NVFP4.basalt'
$CUDA_WHEELS = @('nvidia-cuda-runtime==13.5.76', 'nvidia-cublas==13.11.0.59')   # tested with Basalt v0.7.1

function Ok([string]$t) { Write-Host "  ✓ $t" -ForegroundColor Green }
function Warn([string]$t) { Write-Host "  ! $t" -ForegroundColor Yellow }

# --- card
$cap = ''
try { $cap = (& nvidia-smi --query-gpu=compute_cap --format=csv,noheader | Select-Object -First 1).Trim() } catch {}
if ($cap -and [double]::Parse($cap, [Globalization.CultureInfo]::InvariantCulture) -lt 12.0) {
  throw "Basalt работает только на видеокартах Blackwell (RTX 50xx, compute capability 12.0), у этой $cap. Возьмите профиль flash (Strata)."
}

# --- 1. engine + pack
$python = Get-Command python -ErrorAction SilentlyContinue
if (-not $python) { throw 'Нужен Python 3.12+ (python.org) для загрузчика и сервера Basalt.' }
if (-not (Test-Path (Join-Path $home_ 'bin\basalt.exe')) -or -not (Test-Path "$pack.verified")) {
  Write-Host "  скачиваю Basalt $tag и пак Qwen4-35B-A3B NVFP4 (~34 ГБ) в $ModelsDir"
  & $python.Source -u (Join-Path $root 'scripts\stage0\download-models.py') --basalt --root $ModelsDir
  if ($LASTEXITCODE) { throw 'загрузка не удалась (запустите ещё раз: докачает)' }
} else { Ok "Basalt $tag и пак Qwen4 на месте" }
if (-not (Test-Path (Join-Path $home_ 'bin\basalt.exe'))) { throw "нет $home_\bin\basalt.exe после распаковки" }

# --- 2. junction current
$cur = Join-Path $base 'current'
$target = if (Test-Path $cur) { (Get-Item $cur).Target } else { $null }
if ($target -and (@($target)[0] -ne $home_)) { cmd.exe /c rmdir "$cur" | Out-Null; $target = $null }
if (-not $target) { New-Item -ItemType Junction -Path $cur -Target $home_ | Out-Null; Ok "C:\Tools\basalt\current → $tag" }
else { Ok "C:\Tools\basalt\current → $tag" }

# --- 3. Python environment of the server
$venvPy = Join-Path $home_ '.venv\Scripts\python.exe'
if (-not (Test-Path $venvPy)) {
  $py = $null
  foreach ($v in '3.13', '3.12') {
    try { & py "-$v" -c 'import sys' 2>$null; if (-not $LASTEXITCODE) { $py = @('py', "-$v"); break } } catch {}
  }
  if (-not $py) {
    $ver = & $python.Source -c 'import sys; print(sys.version_info[0] * 100 + sys.version_info[1])'
    if ([int]$ver -ge 312) { $py = @($python.Source) } else { throw 'Для Basalt нужен Python 3.12 или новее (python.org).' }
  }
  Write-Host "  создаю .venv ($($py -join ' '))"
  & $py[0] @($py | Select-Object -Skip 1) -m venv (Join-Path $home_ '.venv')
  if ($LASTEXITCODE) { throw 'python -m venv не удался' }
}
& $venvPy -m pip install -q --disable-pip-version-check -r (Join-Path $home_ 'requirements.txt')
if ($LASTEXITCODE) { throw 'pip install -r requirements.txt не удался' }
Ok 'окружение сервера Basalt (.venv) готово'

# --- 4. CUDA 13 runtime beside basalt.exe
$bin = Join-Path $home_ 'bin'
if (-not (Test-Path (Join-Path $bin 'cudart64_13.dll')) -or -not (Test-Path (Join-Path $bin 'cublas64_13.dll'))) {
  $tmp = Join-Path $env:TEMP "afk-cuda13-$PID"
  New-Item -ItemType Directory -Force $tmp | Out-Null
  try {
    Write-Host '  скачиваю CUDA 13 runtime (cudart, cuBLAS; ~0.6 ГБ, колёса pip от NVIDIA)'
    & $venvPy -m pip download -q --disable-pip-version-check --no-deps --only-binary=:all: --platform win_amd64 -d $tmp @CUDA_WHEELS
    if ($LASTEXITCODE) { throw 'pip download колёс CUDA не удался' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    foreach ($w in Get-ChildItem $tmp -Filter *.whl) {
      $z = [IO.Compression.ZipFile]::OpenRead($w.FullName)
      try {
        foreach ($e in $z.Entries | Where-Object { $_.FullName -match '/bin/x86_64/[^/]+\.dll$' }) {
          [IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $bin $e.Name), $true)
        }
      } finally { $z.Dispose() }
    }
  } finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
  if (-not (Test-Path (Join-Path $bin 'cudart64_13.dll'))) { throw 'cudart64_13.dll не появилась в bin' }
}
Ok 'CUDA 13 runtime рядом с basalt.exe'

# --- check: the engine starts and sees the card
$probe = & (Join-Path $bin 'basalt.exe') --version 2>&1 | Select-Object -First 1
Ok "basalt: $probe"
