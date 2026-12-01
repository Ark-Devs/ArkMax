# ArkMax

A Windows terminal for AI coding agents, plus **ArkMax Remote** for Android. Inspired by
[cmux](https://cmux.com) (macOS, GPL): an agent launcher, vertical workspaces with live agent status, split panes, saved
sessions, and a phone remote paired by QR code.

Version: **0.4.0** (see [CHANGELOG.md](CHANGELOG.md)).

```
shared/     theme.css (all styling), agents.js (agent list + colors), rc.js (encrypted relay), ui.js, config.js, logo.svg
desktop/    Electron app: main.js (shells, agent hooks, inventory, saved state), renderer.js (UI), index.html
android/    Java WebView app; UI in app/src/main/assets/index.html, LiveService.java = live notification
sync.js     copies shared/ + fonts + web libs into both apps; run after editing shared/
dist/       ArkMax Setup <ver>.exe, ArkMax <ver>.exe (portable), arkmax-remote.apk   (not in git)
```

## What it does

- **Agent launcher.** Every new workspace asks what to run: Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode or a
  plain shell, and in which folder (recent folders remembered). Missing agents show their install command.
- **Live status per workspace.** Sidebar shows agent, folder, git branch, `RUNNING` / `NEEDS INPUT` / `DONE`, and the
  agent's latest output line. Claude Code reports exact status through hooks ArkMax passes with `--settings`; other
  agents use an output-activity guess.
- **Saved workspaces.** Names, layout, folders and scrollback survive closing the app. Agents restart and resume: Claude
  Code reopens the exact chat (`--resume <id>` or `--continue`), Codex `resume --last`, others start fresh in the same
  folder. Saved to `%APPDATA%\ArkMax\workspaces.json`.
- **Phone remote, no account.** Settings > Pairing shows a QR code; scan it with ArkMax Remote. The code holds a random
  channel id and a 256-bit key; every message is AES-GCM encrypted on the device, Supabase only relays ciphertext.
- **On the phone:** live session cards, an ongoing notification showing what the running agent is doing, alerts when
  one needs input or finishes, a live terminal that can fit itself to phone width, and launching or closing sessions.
- **Settings** lists your Claude Code plugins and skills, Codex skills, detected agent CLIs and shortcuts (read only).

## Relay

`shared/config.js` holds the Supabase URL and publishable key. Pairing uses public Realtime channels, so in the Supabase
dashboard Realtime > Settings > **Allow public access** must stay on.

## Build

```powershell
cd desktop; npm install; node node_modules/electron/install.js; npm start      # run in dev
```

Build the Windows installer from a short path. node-pty's bundled ConPTY (`OpenConsole.exe`) sits deep in
`node_modules`, and past Windows' 260-character path limit it silently goes missing from the package:

```powershell
node ../sync.js; npx electron-builder --win nsis portable --config.directories.output=$env:TEMP\arkmaxdist
```

```powershell
node sync.js; cd android; gradle assembleDebug     # APK at app/build/outputs/apk/debug/app-debug.apk
```

If an APK build fails with "file is being used by another process", run `gradle --stop` and build again.

## Versioning

Git tracks the source. Releases follow semver: bump `desktop/package.json` `version` and `android/app/build.gradle`
`versionName` + `versionCode` together, add a CHANGELOG entry, commit, and tag `vX.Y.Z`.

## Customize

- Look: `shared/theme.css` (colors, fonts, terminal ANSI palette `--t-*`). Agent colors: `shared/agents.js`.
- Logo: `shared/logo.svg`; Windows icon `desktop/icon.ico`; Android icon `res/drawable/ic_launcher.xml`.
- Shell: set `ARKMAX_SHELL` (e.g. `pwsh.exe`, `wsl.exe`). Scripts in an ArkMax terminal can raise an alert with
  `Invoke-RestMethod -Method Post -Uri $env:ARKMAX_HOOK -Body '{"message":"Build finished"}'`.

## Shortcuts (Windows)

| Action | Keys |
|---|---|
| New workspace (agent launcher) | Ctrl Shift T |
| Launch agent in launcher | 1-6 |
| Add pane (auto grid) | Ctrl Shift D |
| Zoom pane / back to grid | Ctrl Shift Enter, or double-click its header |
| Pin or auto-hide sidebar | Ctrl Shift B |
| Close pane / workspace | Ctrl Shift W / X |
| Next / previous workspace | Ctrl Shift ] / [ |
| Jump to workspace | Ctrl 1-9 |
| Paste / copy selection | Ctrl V / Ctrl C, or right-click |
| Settings | Ctrl , |
| Rename workspace | double-click it |

## Known limits

- Running programs can't survive quitting the app; agents restart and resume their chat instead.
- The phone keeps its connection while the live notification runs; if Android kills the app anyway, alerts stop until
  you reopen it (true push would need FCM).
- Panes tile automatically (no manual drag-resizing yet). No built-in browser pane yet.
- The APK is debug-signed: fine to sideload, needs a release key for the Play Store.
