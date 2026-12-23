# Codex link

Lets Codex see a few live numbers from the build you have open in Path of Building. It is read-only: it cannot edit, save or switch a build.

## Install on a PC

You need this repository downloaded with GitHub Desktop, and the three values made for **this** PC: the bridge address, the Client ID and the Client Secret.

1. Double-click `Set up Codex link.bat` in the main folder.
2. If it offers to install Node.js, type `Y` and press Enter.
3. Paste the three values when asked. It checks them and says "Done".
4. Start Path of Building with `Run AI PoB.bat`, as usual.

A small window called "Codex link (read-only)" opens minimised in the taskbar. It says "Connected" once you open a build, and closes by itself after Path of Building closes. Close it at any time to stop sharing.

To replace the token or unlink the PC, run `Set up Codex link.bat` again.

## What is sent

Every 15 seconds while a build is open: a random session number, a scrambled build ID, this repository's commit, whether there are unsaved changes, a message counter, the calculation number, character level, Life, Energy Shield, Spirit, unreserved Spirit, and any spectre costs you have overridden (monster ID, your cost, PoB's cost).

Never sent: the build's name or file path, build XML, items, passives, account or character names, or credentials (other than this PC's own token, which goes only to Cloudflare to sign in).

## How it works

- `companion.js` starts the existing `tools/pob-mcp/server.js` and can call only `status`, `get_build` and `get_stats`.
- It reads the status before and after the numbers. If the build or its calculation changed in between, it reads again and never sends a mix.
- It only makes outgoing HTTPS requests. Nothing can connect to it.
- `credential.ps1` keeps the token in Windows Credential Manager for the signed-in Windows user. It is never written to a file, command line or log.

## Test

```
node --test tools/pob-companion/test/
```

Set `LUAJIT` to a LuaJIT with `lua-utf8` to include the end-to-end test with the real PoB engine and a synthetic build.
