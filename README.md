<p align="center">
  <img src="logo-1024.png" width="96" alt="ArkMax logo">
</p>

<h1 align="center">ArkMax</h1>

<p align="center">
  <b>A terminal for AI coding agents on Windows, with a phone remote.</b><br>
  Open source · GPL-3.0 · Windows 10/11 · Android 8+
</p>

---

ArkMax runs Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode, or a plain shell side by side. Each workspace is a
grid of agent panes with live status, and ArkMax Remote on Android lets you watch and drive every pane from your phone.

![A workspace with four panes, and the sidebar with pinned projects and custom groups](screenshots/1-workspace.png)

| Pick an agent | Group projects your way | Every agent CLI on your PC |
|---|---|---|
| ![Launch agent screen](screenshots/2-launch-agent.png) | ![Custom project groups with icon and color](screenshots/3-project-groups.png) | ![Agents settings page](screenshots/4-agents.png) |

**Download:** [latest release](https://github.com/Ark-Devs/ArkMax/releases) (installer or portable `.exe`), also on ArkStore.

## A fork of cmux

ArkMax is a Windows fork of **[cmux](https://cmux.com)** ([manaflow-ai/cmux](https://github.com/manaflow-ai/cmux)), the
open-source macOS terminal for AI agents. It carries over cmux's core ideas: vertical workspaces, agent attention
rings, split panes, a mobile companion, and agent-aware notifications.

cmux is a native Swift app built on libghostty for macOS, so ArkMax is a **from-scratch reimplementation** for Windows
(Rust with Tauri 2 on Windows' Edge WebView2, xterm.js, and the modern ConPTY). It contains no cmux source code. All credit for the original
concept goes to the cmux authors; go use cmux on a Mac.

## Features

- **Agents drive ArkMax.** Tell Claude "open a Codex pane and ask it to review this" and it does. Every pane has an
  `arkmax` command (`panes`, `new-pane`, `send`, `read`, `context`, `notify`, `close`), and every agent is taught it
  automatically. See [Agent control](#agent-control).
- **Shared context.** A workspace's agents share notes and can see what each pane is doing.
- **Workspaces name themselves.** A new workspace starts as its number and takes its name from the first prompt or the
  agent's own conversation title. Newest on top, one tag per agent type, rename any time.
- **Agent launcher.** Every new workspace asks what to run and in which folder (recent folders remembered). Missing
  agents show their install command.
- **Auto-tiling grid.** 1 pane full size, 2 side by side, 3 as two over one, 4 as 2×2, then three per row. Drag the
  lines to resize, zoom any pane, close it from its header, move between panes with Ctrl+Alt+Arrows.
- **Zen and full screen.** Ctrl+Shift+F hides everything but the panes, and F11 goes full screen.
- **Live status per workspace.** The sidebar shows agent, folder, git branch, `RUNNING` / `NEEDS INPUT` / `DONE`, and the
  agent's latest output line. Claude Code reports exact status through hooks; other agents use an activity heuristic.
- **Saved workspaces.** Layout, folders and scrollback survive restarts. Claude Code reopens the exact chat, and Codex
  resumes its last session.
- **Phone remote, no account.** Pair by scanning a QR code. Every message is AES-256-GCM encrypted on the device, and the
  relay only sees ciphertext. You get live session cards, an ongoing "agent is working" notification, alerts when an
  agent needs you, and a terminal that can fit itself to phone width.
- **Settings** lists your Claude Code plugins and skills, Codex skills, detected agent CLIs and shortcuts.
- **Windows-native feel.** Ctrl+V and right-click paste, Ctrl+C copies a selection, the bundled ConPTY fixes cursor
  glitches on Windows 10, and the sidebar can be pinned or auto-hidden.

## Agent control

Inside any ArkMax pane (PowerShell, cmd, or an agent's bash tool):

```text
arkmax panes                                   list panes in this workspace
arkmax new-pane --agent codex --prompt "..."   open a pane and give that agent a first message
arkmax send 2 "text"                           type into pane 2 and press Enter
arkmax read 2 --wait-idle 120                  wait for pane 2 to finish, then read its screen
arkmax context add "decision: use JWT"         shared notes for every agent in the workspace
arkmax context get
arkmax notify "tests are green"                ping you
arkmax close 3                                 close a pane you opened
arkmax help                                    the manual agents read
```

- **How agents learn it:** Claude Code gets the manual through `--append-system-prompt-file`, and Codex through
  `developer_instructions`. Other agents are pointed at `arkmax help`.
- **Safety:**
  - Each pane has its own secret token and can only act inside its workspace.
  - The first time an agent opens or messages panes in a workspace, ArkMax asks you.
  - Limits: 8 main agents per workspace (subagents inside a pane don't count), 10 actions per minute per pane.
  - Messages to other agents are labelled with the sender.

## Install

Grab the latest release from [Releases](https://github.com/Ark-Devs/ArkMax/releases):

- `ArkMax_<version>_x64-setup.exe`: Windows installer (per user, no admin needed), with uninstaller
- `ArkMax_<version>_x64_en-US.msi`: MSI installer, with uninstaller
- `ArkMax-Remote-<version>.apk`: Android app (sideload)

ArkMax uses Windows' built-in Edge WebView2. Windows 10 and 11 normally have it; the installers add it if missing.

Then open ArkMax, go to **Settings → Pairing**, and scan the QR code with ArkMax Remote.

## Build from source

Requirements: Rust (stable, MSVC toolchain), Node 20+ (for the web libraries and the Tauri CLI), and for Android a
JDK 17 plus the Android SDK (platform 36).

```powershell
git clone https://github.com/Ark-Devs/ArkMax.git
cd ArkMax
cd desktop; npm install; cd ..                 # web libraries (xterm.js, supabase-js, fonts) and the bundled ConPTY
cargo build --release --manifest-path app/cli/Cargo.toml   # the `arkmax` CLI
cd app; npm install
node build-ui.js                               # builds app/ui from desktop/ + shared/ and gathers build inputs
npx tauri dev                                  # run in dev
npx tauri build                                # Setup .exe + .msi in src-tauri/target/release/bundle
```

Tests: `cargo test` in `app/src-tauri` and `app/cli`, and `node tests/rc-replay.test.js`.

Android:

```powershell
node sync.js
cd android
gradle assembleDebug                           # app/build/outputs/apk/debug/app-debug.apk
```

### Relay

`shared/config.js` points at the project's Supabase Realtime relay with its publishable key, which is public by design.
Messages are end-to-end encrypted, so the relay never sees content. If you fork ArkMax, create your own free Supabase
project and set its URL and publishable key there. Pairing uses public Realtime channels, so keep **Realtime → Allow
public access** on.

## Project layout

```
shared/     theme.css (all styling), agents.js (agents + colors), rc.js (encrypted relay), ui.js, config.js, logo.svg
desktop/    the UI: index.html, renderer.js (plus the 0.x Electron main.js / preload.js, kept for reference)
app/        the Windows app (Tauri 2, Rust)
  src-tauri/src/  main.rs (window, state, commands), pty.rs (ConPTY panes), agents.rs (agent launch), server.rs
                  (hooks + /v1 API), history.rs (import, usage, plugins/skills), clip.rs (clipboard)
  cli/            the `arkmax` command (Rust)
  bridge.js       window.pty for the UI, backed by the Rust commands; window chrome
android/    Java WebView app; UI in app/src/main/assets/index.html, LiveService.java = live notification
sync.js     copies shared/ + fonts + libs into the UI and the Android app
```

## Customize

- Look: `shared/theme.css` (colors, fonts, terminal palette `--t-*`). Agent colors: `shared/agents.js`.
- Shell: set `ARKMAX_SHELL` (e.g. `pwsh.exe`, `wsl.exe`).
- Scripts inside an ArkMax pane can raise an alert:
  `Invoke-RestMethod -Method Post -Uri $env:ARKMAX_HOOK -Body '{"message":"Build finished"}'`

## Shortcuts

| Action | Keys |
|---|---|
| New workspace (agent launcher) | Ctrl Shift T |
| Launch agent in launcher | 1-6 |
| Add pane (auto grid) | Ctrl Shift D |
| Zoom pane / back to grid | Ctrl Shift Enter, or double-click its header |
| Move between panes | Ctrl Alt Arrows |
| Resize panes | Drag the lines (double-click to even out) |
| Close pane / workspace | Ctrl Shift W / X, or the ✕ |
| Zen mode / full screen | Ctrl Shift F / F11 |
| Pin or auto-hide sidebar | Ctrl Shift B |
| Next / previous workspace | Ctrl Shift ] / [ |
| Jump to workspace | Ctrl 1-9 |
| Paste / copy selection | Ctrl V / Ctrl C, or right-click |
| Settings | Ctrl , |

## Roadmap

Next (0.6): projects → workspaces → panes in the sidebar, a settings file for defaults, custom and local agents (aider,
Ollama, llm, goose, qwen-code, your own scripts), and CSS theme mods. See [docs/plan-0.5.md](docs/plan-0.5.md) and
[CHANGELOG.md](CHANGELOG.md).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

ArkMax is free and open source under the **GNU General Public License v3.0**. See [LICENSE](LICENSE). It uses the same
license family as cmux, which inspired it.

Bundled third-party pieces keep their own licenses: Tauri (MIT/Apache-2.0), portable-pty (MIT), Windows Terminal's
ConPTY (MIT), xterm.js (MIT), supabase-js (MIT), jsQR (Apache-2.0), qrcode-generator (MIT), JetBrains Mono (OFL-1.1),
Archivo Black (OFL-1.1).
