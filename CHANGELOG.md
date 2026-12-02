# Changelog

## 0.5.0 (2026-12-02)

Agents can drive ArkMax.

- `arkmax` command inside every pane: `panes`, `new-pane --agent X --prompt "..."`, `send`, `read --wait-idle`,
  `context get|add|clear`, `notify`, `close`, `help`, with `--json` output. It works from PowerShell, cmd and bash and runs on
  ArkMax's own runtime, so no Node install is needed.
- Every agent learns it automatically: Claude Code through `--append-system-prompt-file`, Codex through
  `developer_instructions`, and any agent through `arkmax help`.
- Shared context per workspace: notes every agent can read and add to, plus each pane's last prompt and status.
- Safety:
  - Each pane gets its own token and can only act inside its workspace.
  - Browser and DNS-rebinding requests are refused.
  - The first agent action in a workspace asks you once.
  - Limits: 8 main agents per workspace, 10 actions per minute per pane.
  - Messages to other agents are labelled with the sender.
- Sidebar:
  - A new workspace starts as its number.
  - It renames itself from the first prompt, or from the agent's own conversation title. Your rename always wins.
  - Newest workspace on top, and one tag per agent type (`CLAUDE` `CODEX` `SH`).
- Panes:
  - ✕ close (live agents need a second click) and a zoom button in every header, plus a focus frame.
  - Drag the lines between panes to resize; double-click a line to even them out.
  - Ctrl+Alt+Arrows moves between panes.
- Zen mode (Ctrl+Shift+F) shows only the panes, and F11 goes full screen. A pane that needs input stays framed in red.
- PowerShell panes use UTF-8, so text from agents isn't garbled.

The phone app is unchanged (0.4.0).

## 0.4.0 (2026-12-01)

- Auto-tiling grid: 1 `[ ]`, 2 `[][]`, 3 `[][]/[  ]`, 4 `[][]/[][]`, then 3 per row; the last row stretches.
  Replaces the single-direction split that squeezed panes into thin columns.
- Zoom a pane to full size and back: Ctrl+Shift+Enter or double-click its header.
- Sidebar pinned or auto-hide (slides in when the mouse touches the left edge): top-bar button or Ctrl+Shift+B, remembered.
- Terminal scrollbars only show while hovering.

## 0.3.0 (2026-12-01)

First release under the ArkMax name (previously a cmux-for-Windows prototype).

- Renamed to ArkMax / ArkMax Remote; new app ids `com.arkmax.app` and `com.arkmax.remote`.
- Saved workspaces: layout, folders, scrollback; Claude Code and Codex resume their chats after a restart.
- Paste with Ctrl+V and right-click; Ctrl+C copies a selection.
- Bundled modern ConPTY and Unicode 11 widths fix ghost letters and cursor gaps on Windows 10.
- Close a whole workspace (hover ×, middle-click, Ctrl+Shift+X) with a KILL confirm for live agents.
- Phone: Fit mode resizes the PC pane to phone width; clean screen snapshots; status-bar and keyboard insets.
- Logo, Windows exe icon, version shown in the sidebar.

## 0.2.0

- Agent launcher, live per-workspace status and output tail, Claude Code hooks.
- QR pairing with end-to-end AES-GCM encryption, no accounts.
- Settings: pairing, agents, plugins, skills, shortcuts. Brutalist redesign.

## 0.1.0

- Electron terminal with vertical tabs, splits, notification rings; Android remote over Supabase accounts.
