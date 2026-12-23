@echo off
rem Links this PC to Codex (read-only), or unlinks it. See tools\pob-companion\README.md.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\pob-companion\setup.ps1"
