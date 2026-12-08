# ArkMax: Chat view (an app feel next to the terminal)

## What it is

Every Claude Code or Codex pane gets a **Terminal / Chat** switch in its header. Chat shows the same agent session as
an app: messages, live-streamed answers with markdown and code blocks, thinking and tool calls folded into cards,
image previews, and a composer with **+** to attach files and images. Switching keeps the conversation: both views
use the agent's own session (same session id, same files on disk), so you can move back and forth.

## How it talks to the agents (no screen scraping)

| Agent | Chat view uses | Gives us |
|---|---|---|
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --include-partial-messages --verbose --resume <id> --permission-prompts host` | streamed text, thinking, tool_use / tool_result, images in, session id, and permission requests answered by ArkMax |
| Codex | `codex exec --json [-i image] ...` then `codex exec resume <id> --json` per message | turn events (reasoning, commands, file changes, messages), images in; approvals follow the chosen sandbox mode |
| Others (Gemini, Copilot, OpenCode, yours) | stay terminal-only for now | |

The same hooks, `arkmax` CLI, system prompt (ArkMax manual), tokens and workspace context are passed as in the
terminal view, so status, the phone remote and agent-to-agent control keep working.

## The chat view

- **Transcript:** user bubbles (with attachment chips and thumbnails); assistant answers rendered as markdown (code
  blocks with copy, tables, links open in the browser).
- **Thinking:** a collapsed "Thinking · 4s" line that expands.
- **Tool calls:** one compact card per call, for example `Read src/app.ts`, `Edit 2 files (+12 -3)` with a diff
  preview, `Bash npm test` with output folded. A running call shows a spinner.
- **Permission cards:** "Claude wants to run `npm install`" with Allow once / Always allow / Deny (Claude Code).
- **Composer:** multi-line input (Enter sends, Shift+Enter new line), **+** for files and images (also paste and
  drag-drop), thumbnail previews before sending, model and mode chips, a Stop button while it works.
- **Side panel** (toggle): the project's **file tree** (click a file to preview: text with highlighting, images
  inline), and files the agent changed this session.
- Themes apply (it uses the same CSS variables).

## Build steps

1. **Rust session runner** (`app/src-tauri/src/chat.rs`): spawn the agent with pipes (not a pty), read JSONL from
   stdout into `chat:event` events, write user messages / permission answers to stdin, stop and restart, resume by
   session id. Same env as panes (tokens, PATH, hooks).
2. **Claude adapter:** map stream-json events (system/init, assistant deltas, thinking, tool_use, tool_result,
   result, can_use_tool control requests) to one chat event model; attachments as image / document content blocks.
3. **Codex adapter:** run one `exec --json` per message and map its events to the same model.
4. **Chat UI** (`desktop/chat.js` + styles): transcript, markdown (small bundled renderer), cards, composer with
   attachments, permission cards, stop.
5. **Terminal / Chat switch** per pane, remembered and restored with workspaces; switching ends one process and
   resumes the same session in the other view.
6. **File tree + preview panel** (Rust: list a folder lazily, read a file safely within the project).
7. **Phone:** the chat stream is mirrored like terminal output (later: a chat view on the phone too).
8. Tests: event mapping from recorded stream-json / exec --json fixtures; UI screenshots in every theme.

## Decisions to confirm

- v1 agents: Claude Code and Codex (others stay terminal).
- Claude permission prompts as in-chat Allow / Deny cards; Codex uses a sandbox mode you pick per pane.
- Switch is per pane (a workspace can mix terminal and chat panes).
