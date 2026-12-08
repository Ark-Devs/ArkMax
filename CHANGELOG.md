# Changelog

## 1.0.2 (2026-12-08)

- Fixed: imported Claude chats showing up as "Claude Code · time" instead of their name. ArkMax now reads the
  newest title from the end of the chat file (including the title Claude generates), and chats already in the
  sidebar without a name get it on the next launch. Names you set yourself are kept.

## 1.0.1 (2026-12-08)

- **+ menu in chat:** **Add files or photos** (also Ctrl+U), **Add folder**, **Slash commands**, and **Plugins**, a
  searchable list of your installed Claude Code plugins with on/off switches. A switch changes `enabledPlugins` in
  `~/.claude/settings.json` and keeps every other setting as it was.
- **Slash commands in chat:** type `/` in a Claude chat to list its commands and your skills. Filter as you type,
  pick with the arrow keys and Tab or Enter, or click. Built-in commands come first.
- **Model, effort and mode under the message box**, as in Claude's app. The model menu lists the models your Claude
  account offers (top five, the rest under **More models**). **Effort** (Low, Medium, High, Extra, Max) is in the
  same menu. Mode adds **Auto**, and every mode says what it does. Codex chats get effort too (up to Extra).
- Changing model, effort or mode during a reply now applies to the next message instead of being ignored.
- Fixed: an empty amber strip above the sidebar footer when no update was waiting.
- Fixed: a "Restarted with…" line overlapping the top of a chat pane.

## 1.0.0 (2026-12-08) · first stable release

ArkMax is now a Rust app (Tauri 2) with the same UI, plus a chat view for Claude Code and Codex.

### New

- **Chat view:** any Claude Code or Codex pane can switch between **Terminal** and **Chat** from its header, staying
  in the same session. Chat shows answers as formatted text (headings, lists, code with copy buttons), collapsible
  thinking, a card per tool call (commands, edits, reads, searches) with its result, and Allow/Deny cards when the
  agent asks for permission. Pick the model and permission mode at the top of the pane.
- **Attach files in chat:** the **+** button, paste or drag and drop. Images and PDFs go to the agent as images and
  documents with thumbnails in the message; other files are passed by path.
- **Files panel:** browse the project folder from a chat pane, preview text, images and PDFs, and attach from the
  preview.
- **Default view:** the launcher's **View: Terminal / Chat** button sets which view new Claude and Codex panes open in.
- **Update notices:** ArkMax checks GitHub for a new stable release on launch and every six hours. A banner offers
  **Download**, then **Restart to install**: the installer runs silently and ArkMax reopens with your workspaces.
- **Themes:** Brutal, Minimal dark, Light, Brutal light and Midnight blue, from the footer. Terminal colours follow
  the theme.
- **Your own agents:** add an agent with a name and start command (for example a local Llama) in the launcher or
  Settings > Agents. Reorder, edit and remove agents in both places.
- **Launcher folders:** pinned, recent and most-used folders.
- **Share skills across agents:** link the skills you installed for Claude Code into Codex and the other agents, and
  **Export** all of them to one zip to **Import** on a new PC.

### Rewritten in Rust

- **Much lighter:** the app is a native Rust program on Windows' built-in Edge WebView2 instead of a bundled copy of
  Chromium (Electron). Sizes and memory are listed in the release notes.
- **Opens on PCs where 0.8 crashed:** the graphics process is Edge's, so the "GPU process isn't usable" crash is gone.
- **Rewritten in Rust, same behaviour:** terminals (bundled ConPTY, so typing stays correct on Windows 10), Claude
  Code and Codex launch and resume, status hooks, the `/v1` agent API with per-pane tokens, Host/Origin checks and
  limits, history import with Claude app titles, usage scan, plugins/skills inventory, clipboard (text, images,
  copied files) and dropping files on panes.
- **`arkmax` CLI is a 190 KB native program** (was a Node script on Electron's runtime).
- **Your data carries over:** saved workspaces stay in `%APPDATA%\ArkMax`. Project groups, names, pins, sort and the
  imported-chat list are copied from 0.8's storage on first launch.
- Installers: Setup `.exe` and `.msi`, both with uninstallers. WebView2 is installed automatically if a PC lacks it.
- The Android app is unchanged (ArkMax Remote 0.6.1).

## 0.8.4-beta (2026-12-07)

- Fixed: ArkMax closing at launch with "GPU process isn't usable" on PCs where Chromium's GPU sandbox is denied
  access. When the graphics process crashes, ArkMax restarts once with the GPU sandbox off and keeps it off on that
  PC (a `gpu-sandbox-off` note in its app data folder records why). The page itself stays sandboxed.
- New **MSI** installer alongside the Setup `.exe` and the portable `.exe`. Both installers add ArkMax to Windows'
  Apps list with an uninstaller.

## 0.8.3-beta (2026-12-03) · Remote 0.6.1

Security: replay protection for the phone remote.

- Every phone ↔ PC message now carries, inside the encryption, the sender's random id for the connection, a counter
  and the send time. A captured message sent again, a message reflected back to its sender, or one more than five
  minutes old is dropped. Before this, anyone who could see relay traffic could resend a captured "type this" message
  and the PC would accept it.
- **Update both apps:** ArkMax 0.8.3-beta and ArkMax Remote 0.6.1 only accept each other. An older phone app can no
  longer type into the PC.
- Phone and PC clocks must agree within five minutes (both normally use network time).
- `node tests/rc-replay.test.js` checks this.

## 0.8.2-beta (2026-12-03)

- Split-pane picker: a **Back to panes** button, Esc works even after clicking elsewhere, and clicking a chat or the
  current workspace in the sidebar goes back to its panes. Before, the only way out was to open a new pane.
- The divider between panes no longer shows through the agent picker.

## 0.8.1-beta (2026-12-02)

- Agents in ArkMax now know about ArkStore: when you build an open-source app that ships installers in GitHub
  releases, your agent mentions once that you can publish it on ArkStore too, and how (ArkStore MCP / plugin).
- README screenshots.

## 0.8.0-beta (2026-12-02)

Every chat you have, in one sidebar.

- **Everything is imported.** On launch, every Claude Code and Codex chat on this PC lands in the sidebar as its own
  workspace, under its project folder. Imported chats sit idle (no process) until you click one; then it resumes
  that exact chat as the workspace's pane, and you can add more panes to it.
  - New chats are picked up on every launch. A chat you close stays closed.
  - Chat names come from the Claude desktop app's own titles when it has them.
  - Chats the Claude app started without a folder are grouped under **No folder**, like in the app.
  - Settings > Import: **Add all to sidebar** brings back anything you closed.
  - Switching or closing workspaces never resumes an imported chat on its own.
- **Custom groups:** make your own sections of projects, each with an icon and a color. Move a project with its
  group button or by dragging it onto the group.
- **Drag to reorder** projects and groups. Drop a project on **Projects** to take it out of its group.
- **Pin projects** to the top, and give any project its own icon and color.
- **Sort and show menu:** last updated, name, most chats or custom order; show all chats or only open ones; collapse
  all; reset.
- **Paste anything:** files copied in Explorer paste as their paths, a copied image or screenshot is saved and its
  path pasted (Claude Code and Codex attach it), and files dropped on a pane are typed in the same way.

## 0.7.0 (2026-12-02)

Import your history, and see usage per provider.

- **Import** (Settings): every Claude Code and Codex session on this PC, grouped by project folder and searchable.
  - **Open** resumes the exact chat as an ArkMax pane (`claude --resume <id>`, `codex resume <id>`). If that chat is
    already open in ArkMax, the button reads **Go to**.
  - **New workspace here** starts a workspace in that project.
  - ArkMax only reads these files; nothing leaves the PC.
- **Usage** (Settings), read from local session files:
  - Tokens per provider for the last 30 days and today, a 14-day chart, the top models (input / output / cache) and
    the top projects.
  - Codex limit bars with reset times and plan, from Codex's own files.
  - Claude plan limits (5h / 7d) are only visible inside Claude Code, so ArkMax shows exact tokens instead.
  - The first scan reads everything; later scans read only changed files.
- **Chats name themselves** from the agent's own conversation title or your first prompt. Restored Claude chats
  look up their real title. The workspace takes its first chat's name.
- **Rename anything:** double-click a workspace, chat or project row, use its ✎ button, or press F2.
- Fixed: clicking a chat in the sidebar no longer flickers focus back to the previous pane.

## 0.6.0 (2026-12-02)

Projects → workspaces → chats, on PC and phone.

- New sidebar:
  - Top actions: **New workspace**, **New project** (pick a folder), **Search** across workspaces and chats.
  - **Pinned** workspaces sit on top.
  - **Projects** (one per folder) fold open to their workspaces, and each workspace folds open to its chats.
- **Workspace rows** show the agent mix and a status dot. Hover to pin or close; double-click to rename.
- **Chat rows** show the pane number, what it's working on and its status. Click one to jump to that pane.
- **Project rows** roll up status (red if any chat needs input). Rename a project, collapse it, start a workspace in
  it, or close it with all its workspaces.
- A workspace belongs to the folder its first agent starts in. Saved workspaces from 0.5 are placed by their first
  pane's folder.
- Ctrl+1–9 follows the sidebar's visible order.
- Phone: sessions are grouped the same way (Pinned, then project, then workspace, then chat cards), and projects collapse.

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
