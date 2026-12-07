# ArkMax 1.0: Tauri (Rust) rebuild, same UI

## Why

The Electron build is 282 MB installed and uses about 540 MB of RAM, and its bundled Chromium (Electron 33)
crashes at launch on PCs where its GPU sandbox is denied access. Tauri uses Rust for the app and the Edge WebView2
that Windows already ships, so the installer drops from 85 MB to an expected 10 to 15 MB, memory drops by more than
half, and the GPU process is Edge's, which already works on those PCs. The first Rust build ships as **v1.0.0**,
the first stable (non-beta) release.

## What stays

- The whole UI: `desktop/index.html`, `desktop/renderer.js`, `shared/*` (theme, icons, agents list, `rc.js`
  pairing/encryption, config). The renderer keeps calling `window.pty.*`; only what is behind it changes.
- Phone pairing over Supabase Realtime (supabase-js runs in WebView2 as it does in Electron).
- The Android app (ArkMax Remote 0.6.1). No change needed: the wire format lives in `shared/rc.js`.
- App data in `%APPDATA%\ArkMax` (`workspaces.json`, `usage-cache.json`, backups), untouched.

## Architecture decisions

| Area | Electron today | Tauri 1.0 | Why |
|---|---|---|---|
| Terminals | `@lydell/node-pty` + bundled ConPTY | `portable-pty` (wezterm's crate) + the same bundled `conpty.dll` / `OpenConsole.exe` next to the exe | portable-pty loads a local `conpty.dll` when present, which keeps the Windows 10 cursor/ghost-letter fix |
| Pane output to UI | IPC event per chunk | one Tauri `Channel` per pane, bytes batched every ~8 ms | Channels are the fast path for streams; batching avoids flooding the WebView |
| `window.pty` API | `preload.js` over Electron IPC | `bridge.js` (same 30 methods) over `invoke` / `listen` | the renderer does not change |
| Agent hooks + `/v1` API | Node `http` server | `tiny_http` on 127.0.0.1, same routes, per-pane tokens, Host/Origin checks | same security rules, no async runtime needed for a handful of local requests |
| `arkmax` CLI | Node script on `ELECTRON_RUN_AS_NODE` | small Rust `arkmax.exe` next to the app, on every pane's PATH | no runtime to start, works from PowerShell, cmd and Git Bash |
| History / usage scans | Node `fs` | Rust (`walkdir`, `serde_json`), same cache file | faster first scan |
| Clipboard | Electron clipboard + PowerShell for file lists | `arboard` (text, image) + `clipboard-win` (Explorer file list) | no PowerShell spawn on paste |
| Drop files on a pane | `webUtils.getPathForFile` | Tauri drag-drop event (gives paths) | built in |
| Folder picker, attention flash, full screen | Electron | `tauri-plugin-dialog`, `request_user_attention`, `set_fullscreen` | built in |
| Renderer settings (`localStorage`: groups, project names, sort, imported list...) | Electron's localStorage | a `settings.json` in `%APPDATA%\ArkMax`, through `store` | WebView2 has its own storage, so settings move to a file the app owns; imported once from Electron's localStorage (LevelDB) on first launch |
| Installers | NSIS, MSI (WiX), portable | Tauri bundler: NSIS `.exe` and MSI, both with uninstallers, plus the bare `ArkMax.exe` as portable | WebView2 is preinstalled on Windows 10 (current builds) and 11; the installers bootstrap it if missing |
| GPU crash fallback (0.8.4) | relaunch with GPU sandbox off | not needed | WebView2 is Edge's engine |

## Layout

```
app/                     Tauri project (replaces desktop/ once 1.0 ships)
  src-tauri/
    Cargo.toml
    tauri.conf.json      identifier com.arkmax.app, product ArkMax, version 1.0.0
    src/main.rs          window, commands, app data paths
    src/pty.rs           panes: spawn, write, resize, kill, output channels, env (tokens, PATH)
    src/agents.rs        agent launch commands (Claude hooks + system prompt file, Codex flags, resume)
    src/server.rs        hooks + /v1 API server, tokens, rate limits, forwarding to the UI
    src/history.rs       Claude/Codex session import, app titles, usage scan + cache
    src/clip.rs          clipboard read/write, images to temp PNG, file lists
    src/store.rs         workspaces.json (atomic), settings.json, LevelDB import
    src/inventory.rs     plugins/skills listing, agent detection, git branch
    bin/arkmax.rs        the CLI
    resources/           conpty.dll, OpenConsole.exe, arkmax-agent.md
  ui/                    built from desktop/ + shared/ by sync.js, plus bridge.js
```

## Tasks (in order)

1. **Scaffold** `app/` with Tauri 2, window settings matching Electron (frameless/dark, min size, icon), loading
   the existing UI with `bridge.js` in place of `preload.js`. Done when the sidebar renders with no panes.
2. **Terminals** (`pty.rs`): spawn PowerShell/agents with the same env as `main.js:145-180` (`ARKMAX_*`, token,
   PATH with the CLI dir), bundled ConPTY, output Channel, write/resize/kill, exit events. Done when typing in a
   shell pane works, including the Windows 10 cursor fix.
3. **Agent launch** (`agents.rs`): port `agentCommand` (Claude `--settings` hooks JSON, `--append-system-prompt-file`,
   `--resume`/`--continue`; Codex `-c` flags, `resume`). Done when Claude and Codex panes start and resume.
4. **Hooks + API server** (`server.rs`): port the routes, tokens, Host/Origin checks, 8-pane cap, 10/min rate limit,
   `api:req`/`api:reply` round trip. Done when live status works and `arkmax panes/new-pane/send/read --wait-idle`
   pass the existing e2e script.
5. **CLI** (`bin/arkmax.rs`): same commands and `--json` output as `cli/arkmax-cli.js`.
6. **State + settings** (`store.rs`): load/save `workspaces.json` atomically, save on window close, `settings.json`
   for the renderer's store, one-time import of Electron localStorage. Done when 0.8.4's 195 workspaces, groups,
   pins, sort and project names all come back.
7. **History, usage, inventory, clipboard, dialogs** (`history.rs`, `inventory.rs`, `clip.rs`): port the rest of the
   IPC surface. Done when Import, Usage, Plugins/Skills pages and paste/drop work.
8. **Phone remote check**: pair the Android app with the Tauri build; replay test still passes.
9. **Packaging**: NSIS + MSI + portable, icon, file version 1.0.0; installs over 0.8.x in place (same app id) and
   keeps `%APPDATA%\ArkMax`. Measure installer size, install size and RAM against 0.8.4.
10. **Release v1.0.0** (stable): README/CHANGELOG, GitHub release with Setup, MSI, portable and the APK; ArkStore
    then serves 1.0.0 as the current version. Remove `desktop/` (Electron) from the repo after the release.

## Testing

- The existing CDP scripts keep working: WebView2 accepts `--remote-debugging-port` through
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, so `cdp.js`, the grid, rename, import and e2e scripts run unchanged.
- `node tests/rc-replay.test.js` (unchanged).
- Rust unit tests for the pieces with logic: token/Origin checks, rate limit, history title extraction, LevelDB
  import, clipboard file-list parsing.
- Side-by-side check before release: same profile in 0.8.4 and 1.0.0; every page screenshotted and compared.

## Risks

- **ConPTY on Windows 10**: the bundled `conpty.dll` must be picked up by portable-pty; verified in task 2 before
  anything else is built on it.
- **Settings import**: Electron's localStorage is LevelDB; if a key fails to import, that setting falls back to its
  default (workspaces themselves live in `workspaces.json` and are not at risk).
- **WebView2 missing** on old Windows 10 builds: the installers bootstrap it; the portable exe needs it present.
