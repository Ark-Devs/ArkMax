# ArkMax 0.5 / 0.6 plan

Source: user requests (2026-12-01) and three brainstorm passes (agent control, layout/UX, modding).

## Goals

1. Agents inside panes can open, list, read and message other panes ("Claude, open a Codex pane and ask it X").
2. Every agent knows how to use ArkMax without being told.
3. Panes in one workspace share context.
4. Hierarchy: **project (folder) → workspace → panes**.
5. Layout control: close × per pane, drag-to-resize gutters, keyboard pane navigation, zen / full-screen.
6. Modding: user defaults, custom and local agents, CSS themes.

## Architecture decisions

| Decision | Choice | Why |
|---|---|---|
| Agent control transport | `arkmax` CLI over the existing localhost HTTP server (`desktop/main.js` hook server) at `/v1/*` | Already running and authenticated; works from any agent's shell tool; no MCP or pipes needed |
| CLI runtime | `arkmax.cmd` runs `ArkMax.exe` with `ELECTRON_RUN_AS_NODE=1` on bundled `arkmax-cli.js`, dir prepended to each pane's PATH | Users need no Node install |
| Auth | Per-pane random token in env (`ARKMAX_TOKEN`); server derives pane + workspace from the token; reject wrong `Host` or any `Origin` | A pane can only act on its own workspace; blocks browser and DNS-rebinding attacks |
| Teaching agents | `arkmax help` prints one manual. Claude Code: `--append-system-prompt` pointing at it. Other CLIs: verified per-CLI instruction flag, else a one-line first message | Doesn't edit user repos or global configs |
| Shared context | Per-workspace `notes.md` (`arkmax context add/get`), plus `arkmax panes` with each pane's last prompt and status, plus `arkmax read <pane>` | Agents pull context on demand; nothing is injected that burns tokens |
| Runaway safety | Max 8 panes per workspace; agent-spawned panes can't spawn more agents; 10 mutating calls per minute per pane; first agent `new-pane`/`send` per workspace asks you once (remembered) | Stops agent loops from filling the screen |
| Cross-pane injection | `read` output and notes are labelled untrusted in the manual; `send` text is prefixed `[from pane N]`; agent actions are shown in a sidebar log | Agents can't silently puppet each other |
| Resize | Keep auto-tiling for the shape; drag gutters change ratios (row heights, per-row column widths); reset when the pane count changes; double-click a gutter to reset | No layout-tree bugs; matches the grid you asked for |
| Keys | ArkMax only claims `Ctrl+Shift+…` and `Ctrl+Alt+…`; never bare Alt or Ctrl (shells and agent TUIs use them) | Avoids PSReadLine, Claude Code, Codex and vim collisions |
| Config | `settings.json` (written by the Settings UI) plus `config.jsonc` (hand-edited, wins), hot-reloaded | The UI never destroys your comments |
| Mods | `mods/*.css` themes now; JS mods deferred (they'd be full code execution) | Safe customization first |

## Release 0.5: agents drive ArkMax, plus layout

0. **Sidebar naming and order** (user, 2026-12-02):
   - A new workspace shows only its number until it has context, then auto-renames from the first agent's first
     prompt (Claude `UserPromptSubmit` hook) or the conversation title the agent sets. A manual rename always wins.
   - Newest workspace at the top, older ones move down.
   - Multi-CLI label: a workspace with several agent types shows one tag per agent type.
   - Limit is 8 **main** agents (panes) per workspace; subagents an agent runs inside its own pane don't count.
1. **Pane header controls**: status dot, zoom ⛶ and close ✕ (click twice for a live agent). Focus = 2px accent border. (`desktop/renderer.js` renderPaneHead, `desktop/index.html`)
2. **Keyboard pane navigation**: `Ctrl+Alt+Arrows` move focus by geometry; `Ctrl+Alt+1-9` jump to a pane. (renderer keyHandler)
3. **Drag-resize gutters**: 8px hit area on grid lines, ratios stored per workspace and saved; minimum about 12×4 cells; double-click resets. (renderer layoutWs, CSS)
4. **Zen and full-screen**: `Ctrl+Shift+F` hides the sidebar, top bar and pane headers; `F11` is OS full-screen; a needs-input pane still turns its border red. (renderer, main `setFullScreen`)
5. **Control API v1** in main: per-pane tokens, Host/Origin checks, endpoints `panes`, `new-pane`, `send`, `read`, `notify`, `context`, `close`; ring buffer of plain text per pane for `read`. (`desktop/main.js`, renderer IPC bridge)
6. **`arkmax` CLI**: `desktop/cli/arkmax-cli.js` plus `arkmax.cmd`, packaged in asarUnpack, PATH-prepended. Commands: `panes`, `new-pane --agent --prompt --cwd`, `send`, `read --wait-idle`, `notify`, `context get|add|clear`, `close`, `help`; `--json` output.
7. **Teach the agents**: `desktop/cli/arkmax-agent.md` manual; Claude gets `--append-system-prompt`; verify Codex/Gemini/OpenCode instruction flags with `--help` before using them, else a one-line first message.
8. **Shared workspace context**: `%APPDATA%\ArkMax\ws\<id>\notes.md`; `lastPrompt` / `lastStop` per pane from the Claude hooks.
9. **Safety**: limits, one-time approval toast per workspace, agent-action log in the sidebar.
10. **Tests**: CLI round-trip against the running app (spawn, list, send, read, context, close); a token from another workspace is rejected; the limit kicks in at 9 panes; screenshots of the header controls, gutters and zen.

## Release 0.6: projects, defaults, custom agents, themes

1. **Data model** `projects[] → workspaces[] → panes[]` with migration from the 0.4 `workspaces.json`.
2. **Sidebar tree**: project rows with rollups (red if any pane needs input), collapse state remembered, and flat when there is only one project. `+ PROJECT` opens a folder picker.
3. **Config loader**: `config.jsonc` + `settings.json`, validation with a non-fatal error toast, hot reload.
4. **Defaults**: agent, folder, shell, font, font size, theme, startup restore.
5. **Custom and local agents**: `{id, name, command, args[], env{}, color, teach}`, spawned without shell string-building. Presets: aider, `ollama run <model>`, `llm chat`, goose, qwen-code (crush marked unverified).
6. **Themes**: `mods/*.css` loaded after theme.css, with a picker in Settings → Appearance and terminal colors from CSS tokens.
7. **Settings UI**: Agents (add/edit/test launch), Appearance, General, Keys (rebind table with conflict check).
8. **Phone app**: show the project grouping on session cards.

## Deferred

JS mods (needs sandboxing and per-file approval), dragging a pane header to swap panes, keyboard resize, model auto-discovery for local agents.
