@echo off
rem Computer Use in DeepSeek Harness: scripts\computer-use.cmd on | off | (state). See computer-use.ps1.
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0computer-use.ps1" %*
