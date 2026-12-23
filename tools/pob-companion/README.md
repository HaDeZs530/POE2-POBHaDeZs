# Codex link

Lets Codex ask for a few live numbers from the build you have open in Path of Building. Nothing about the build is sent until Codex asks. It is read-only: it cannot edit, save or switch a build.

## Install on a PC

You need this repository downloaded with GitHub Desktop, and the three values made for **this** PC: the bridge address, the Client ID and the Client Secret.

1. Double-click `Set up Codex link.bat` in the main folder.
2. If it offers to install Node.js, type `Y` and press Enter.
3. Paste the three values when asked. It checks them and says "Done".
4. Start Path of Building with `Run AI PoB.bat`, as usual.

A small window called "Codex link (read-only)" opens minimised in the taskbar. It says "Connected", adds a line each time Codex asks, and closes by itself after Path of Building closes. Close it at any time to stop sharing.

To replace the token or unlink the PC, run `Set up Codex link.bat` again.

## What is sent

Only when Codex asks, and only while a build is open: a random session number, a scrambled build ID, this repository's commit, whether there are unsaved changes, an answer counter, the calculation number, character level, Life, Energy Shield, Spirit, unreserved Spirit, and any spectre costs you have overridden (monster ID, your cost, PoB's cost).

Never sent: the build's name or file path, build XML, items, passives, account or character names, or credentials (other than this PC's own token, which goes only to Cloudflare to sign in).

## How it works

- `companion.js` starts the existing `tools/pob-mcp/server.js` and can call only `status`, `get_build` and `get_stats`.
- It reads the status before and after the numbers. If the build or its calculation changed in between, it reads again and never sends a mix.
- It opens one outgoing encrypted connection and signs in again at least once an hour. Nothing can connect to the PC. While idle, only the word "ping" passes. After a network drop it reconnects by itself, waiting up to a minute between tries.
- `credential.ps1` keeps the token in Windows Credential Manager for the signed-in Windows user. It is never written to a file, command line or log.

## Test

```
node --test tools/pob-companion/test/companion.test.js
```

The full path through the bridge is tested in `codex-bridge` with `npm test`. Set `LUAJIT` to a LuaJIT with `lua-utf8` to use the real PoB engine with a synthetic build there.
