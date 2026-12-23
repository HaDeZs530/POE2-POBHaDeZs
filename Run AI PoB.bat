@echo off
rem Starts this fork of Path of Building with the AI bridge switched on.
rem Your normal Path of Building install is not involved.
set POB_AI_BRIDGE=1
cd /d "%~dp0"
start "" "runtime\Path{space}of{space}Building-PoE2.exe"

rem Read-only Codex link. It closes by itself unless "Set up Codex link.bat" has been run on this PC.
set "POB_NODE=%ProgramFiles%\nodejs\node.exe"
for %%N in (node.exe) do if not "%%~$PATH:N"=="" set "POB_NODE=%%~$PATH:N"
if exist "%POB_NODE%" start "Codex link (read-only)" /min "%POB_NODE%" "tools\pob-companion\companion.js"
