@echo off
rem Basalt + Qwen4-35B-A3B NVFP4 for the AFKLLM profile q4-b (see basalt-setup.ps1). Safe to run again.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0basalt-setup.ps1" %*
if errorlevel 1 pause
