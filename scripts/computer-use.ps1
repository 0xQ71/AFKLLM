# Computer Use in DeepSeek Harness (0.3.0-rc.3+): the agent sees the screen and works the mouse and the keyboard in any
# program. Off by default in AFKLLM. Its tool (cua_run_code) lives in Harness's own agent mode "ptc", where the model
# calls every tool through TypeScript programs; AFKLLM's own mode keeps plain tool calls, so switching this on adds
# the mode "ptc" to the mode picker next to AFKLLM instead of changing AFKLLM.
#   scripts\computer-use.cmd on       switch on  (Harness plugin ui-cua + the mode "ptc")
#   scripts\computer-use.cmd off      switch off (the default)
#   scripts\computer-use.cmd          show the state
# Harness reads its profile at start: restart it afterwards (the script offers to). The same switch is in Harness:
# Plugins -> Built-in plugin settings -> Computer use (that one does not show the mode "ptc").
param([ValidateSet('on', 'off', 'status', '')][string]$State = '', [switch]$NoRestart)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$begin = '# >>> AFKLLM computer-use (scripts\computer-use.cmd) >>>'
$end = '# <<< AFKLLM computer-use <<<'
$block = @"
$begin
# Computer Use is on: Harness plugin ui-cua (screen, mouse, keyboard) and its agent mode "ptc" in the mode picker.
- id: ui-cua
  config:
    enabled: true
- id: preset-ptc
  disabled: false
$end
"@
$patches = @('desktop', 'web') | ForEach-Object { Join-Path $env:USERPROFILE ".dsh\profiles\$_\cordis.patch.yml" } | Where-Object { Test-Path $_ }
if (-not $patches) { throw 'Нет профиля Harness (~/.dsh/profiles/desktop). Сначала scripts\setup.cmd.' }

function Get-Managed([string]$text) { $text.Contains($begin) }
function Remove-Managed([string]$text) {
  $i = $text.IndexOf($begin)
  if ($i -lt 0) { return $text }
  $j = $text.IndexOf($end, $i)
  if ($j -lt 0) { throw "в профиле начало блока computer-use без конца: исправьте вручную" }
  $j += $end.Length
  while ($j -lt $text.Length -and ($text[$j] -eq "`r" -or $text[$j] -eq "`n")) { $j++ }
  return $text.Substring(0, $i) + $text.Substring($j)
}

if (-not $State -or $State -eq 'status') {
  $on = Get-Managed ([IO.File]::ReadAllText($patches[0]))
  Write-Host ('Computer Use: ' + $(if ($on) { 'включён (режим «ptc» в Harness)' } else { 'выключен' }))
  Write-Host 'Включить: scripts\computer-use.cmd on   Выключить: scripts\computer-use.cmd off'
  exit 0
}

$utf8 = New-Object Text.UTF8Encoding($false)
foreach ($p in $patches) {
  $text = [IO.File]::ReadAllText($p)
  $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  $new = Remove-Managed $text
  if ($State -eq 'on') {
    if (-not $new.EndsWith("`n")) { $new += $nl }
    $new += ($block -replace "`r?`n", $nl) + $nl
  }
  if ($new -ne $text) {
    Copy-Item $p "$p.bak-computer-use" -Force
    [IO.File]::WriteAllText($p, $new, $utf8)
  }
}
Write-Host ('Computer Use ' + $(if ($State -eq 'on') { 'включён: в Harness появится режим «ptc» (управление экраном, мышью и клавиатурой).' } else { 'выключен.' }))

$running = Get-Process | Where-Object { $_.Path -like '*\DeepSeek Harness\DeepSeek Harness.exe' }
if (-not $running) { Write-Host 'Harness не запущен: изменение подействует при следующем запуске.'; exit 0 }
if ($NoRestart) { Write-Host 'Перезапустите Harness, чтобы изменение подействовало.'; exit 0 }
$ans = Read-Host 'Перезапустить Harness сейчас? Открытые чаты сохранятся (y/n)'
if ($ans -notmatch '^(y|д|да|yes)$') { Write-Host 'Перезапустите Harness, чтобы изменение подействовало.'; exit 0 }
$exe = ($running | Select-Object -First 1).Path
$running | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
Start-Sleep 3
Get-Process | Where-Object { $_.Path -like '*\DeepSeek Harness\*' } | ForEach-Object { & taskkill.exe /PID $_.Id /T /F 2>&1 | Out-Null }
Start-Sleep 2
Start-Process $exe
Write-Host 'Harness перезапущен.'
