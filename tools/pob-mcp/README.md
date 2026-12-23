# Path of Building AI bridge

This fork adds an opt-in bridge that lets an AI assistant read and edit the build that is open in the
Path of Building window, using PoB's own calculations. It is not part of upstream Path of Building.

## How it fits together

    AI app (Claude Code, Codex CLI, Claude desktop)
        |  MCP over stdio
    tools/pob-mcp/server.js
        |  request / response files in src/ai-bridge/
    src/Modules/AIBridge.lua  (inside the running PoB window)

There is no network listener. The bridge accepts a fixed list of commands (`src/Modules/AIBridgeCommands.lua`)
and has no command that runs code.

## Start PoB with the bridge on

Double-click `Run AI PoB.bat` in the repository root. The window title shows `[AI bridge on]`.
Started any other way, the bridge is off and this fork behaves like normal PoB.

This copy keeps its own builds and settings under `src/`, separate from an installed Path of Building.

## Connect an AI app

Replace the path with where this repository is on your computer.

Claude Code:

    claude mcp add pob -- node "C:\Users\you\Documents\GitHub\POE2-POBHaDeZs\tools\pob-mcp\server.js"

Codex CLI (`~/.codex/config.toml`):

    [mcp_servers.pob]
    command = "node"
    args = ["C:\\Users\\you\\Documents\\GitHub\\POE2-POBHaDeZs\\tools\\pob-mcp\\server.js"]

## Rules the bridge enforces

- Edits must name the build and calculation revision they were prepared against; anything stale, or meant for
  a different build, is refused. The MCP server fills this in from the last state it saw.
- A request delivered twice runs once.
- Previews are built on a copy in the Compare tab and never change the open build.
- Nothing is saved unless the `save` command is sent, and dev-mode save-on-close is forced off.
- A request PoB does not answer in time is withdrawn so it cannot run later.

## Self-test

From `src/`, with LuaJIT and the `lua-utf8` module available:

    luajit ../tools/pob-mcp/test/bridge_selftest.lua /path/to/empty/scratch/folder/
