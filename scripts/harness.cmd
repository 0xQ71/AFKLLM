@echo off
rem Local model (llama-server window + afk api proxy window) + DeepSeek Harness. Options: -NoAsk, -Model q4-b, -Watch, -NoHarness (see harness.ps1)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0harness.ps1" %*
if errorlevel 1 pause
