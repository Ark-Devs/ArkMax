# Changelog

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
