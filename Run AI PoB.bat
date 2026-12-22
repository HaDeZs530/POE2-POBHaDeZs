@echo off
rem Starts this fork of Path of Building with the AI bridge switched on.
rem Your normal Path of Building install is not involved.
set POB_AI_BRIDGE=1
cd /d "%~dp0"
start "" "runtime\Path{space}of{space}Building-PoE2.exe"
