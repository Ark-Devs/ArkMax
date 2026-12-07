// Panes: one PowerShell (or agent) per pane on ConPTY. Output streams to the UI as "pty:data" events.
// A conpty.dll + OpenConsole.exe next to the exe are picked up by portable-pty before Windows' own ConPTY;
// Windows 10's built-in one misplaces the cursor (ghost letters, stuck backspace).
use crate::{agents, Shared};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use tauri::{Emitter, State};

pub struct Pane {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Deserialize)]
pub struct CreateOpts {
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    agent: Option<String>,
    run: Option<String>,
    resume: Option<Value>, // a Claude/Codex session id, or true for "the agent's last session"
    prompt: Option<String>,
}

#[derive(Serialize)]
pub struct Created {
    id: u32,
    cwd: String,
    #[serde(rename = "promptSent")]
    prompt_sent: bool,
}

// Wrap whatever prompt the user's profile set: tab title = folder, OSC 7 = full cwd for the sidebar.
// UTF-8 in and out, so text from agents and the arkmax CLI isn't mangled by the legacy console code page.
const PROMPT_HOOK: &str = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8; \
$__arkPrompt = $function:prompt; function global:prompt { $p = (Get-Location).Path; \
$Host.UI.RawUI.WindowTitle = Split-Path -Leaf $p; \
[Console]::Write([char]27 + ']7;file:///' + ($p -replace '\\\\','/') + [char]7); & $__arkPrompt }";

#[tauri::command]
pub fn pty_create(app: tauri::AppHandle, s: State<'_, Arc<Shared>>, opts: CreateOpts) -> Result<Created, String> {
    let id = s.next_id.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let agent = opts.agent.clone().unwrap_or_default();
    let shell = std::env::var("ARKMAX_SHELL").unwrap_or_else(|_| "powershell.exe".into());
    let is_ps = shell.to_lowercase().contains("powershell") || shell.to_lowercase().contains("pwsh");
    let run = opts.run.clone().filter(|r| !r.is_empty());
    let cmd_line = run.clone().unwrap_or_else(|| agents::command(&s, &agent, id, opts.resume.as_ref(), opts.prompt.as_deref()));
    let start = [PROMPT_HOOK.to_string(), cmd_line].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join("; ");
    let token = crate::random_hex(24);
    s.api_tokens.lock().unwrap().insert(token.clone(), id);

    let dir = opts.cwd.filter(|c| !c.is_empty() && Path::new(c).is_dir()).unwrap_or_else(crate::home);
    let pair = native_pty_system()
        .openpty(PtySize { rows: opts.rows.max(2), cols: opts.cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;
    let mut cmd = CommandBuilder::new(&shell);
    if is_ps {
        cmd.args(["-NoLogo", "-NoExit", "-Command", &start]);
    }
    cmd.cwd(&dir);
    // don't let a parent Claude Code session's vars leak into agents started here
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy().to_string();
        if k.to_uppercase().starts_with("CLAUDECODE") || k.to_uppercase().starts_with("CLAUDE_CODE") {
            cmd.env_remove(&k);
        }
    }
    let path = std::env::var("PATH").unwrap_or_default();
    cmd.env("PATH", format!("{};{}", s.cli_dir.display(), path));
    cmd.env("TERM", "xterm-256color");
    cmd.env("TERM_PROGRAM", "arkmax");
    cmd.env("ARKMAX_PANE_ID", id.to_string());
    cmd.env("ARKMAX_HOOK", s.hook_url(id, "notify"));
    cmd.env("ARKMAX_PORT", s.port().to_string());
    cmd.env("ARKMAX_TOKEN", &token);

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let killer = child.clone_killer();
    s.panes.lock().unwrap().insert(id, Pane { master: pair.master, writer, killer });

    // output: decode UTF-8 across read boundaries so multi-byte characters are never split
    let app2 = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        let mut carry: Vec<u8> = Vec::new();
        loop {
            let n = match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            carry.extend_from_slice(&buf[..n]);
            let valid = match std::str::from_utf8(&carry) {
                Ok(_) => carry.len(),
                Err(e) if e.error_len().is_none() => e.valid_up_to(), // incomplete tail: keep it for next read
                Err(e) => e.valid_up_to() + e.error_len().unwrap_or(1),
            };
            let text = String::from_utf8_lossy(&carry[..valid]).into_owned();
            carry.drain(..valid);
            if !text.is_empty() {
                let _ = app2.emit("pty:data", (id, text));
            }
        }
    });

    // exit: free the token and the per-pane Claude settings file, tell the UI
    let app3 = app.clone();
    let shared = s.inner().clone();
    std::thread::spawn(move || {
        let _ = child.wait();
        shared.panes.lock().unwrap().remove(&id);
        shared.api_tokens.lock().unwrap().retain(|_, v| *v != id);
        let _ = std::fs::remove_file(agents::settings_file(id));
        let _ = app3.emit("pty:exit", id);
    });

    let prompt_sent = opts.prompt.map_or(false, |p| !p.is_empty()) && run.is_none() && (agent == "claude" || agent == "codex");
    Ok(Created { id, cwd: dir, prompt_sent })
}

#[tauri::command]
pub fn pty_write(s: State<'_, Arc<Shared>>, id: u32, data: String) {
    if let Some(p) = s.panes.lock().unwrap().get_mut(&id) {
        let _ = p.writer.write_all(data.as_bytes());
        let _ = p.writer.flush();
    }
}

#[tauri::command]
pub fn pty_resize(s: State<'_, Arc<Shared>>, id: u32, cols: u16, rows: u16) {
    if let Some(p) = s.panes.lock().unwrap().get(&id) {
        let _ = p.master.resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 });
    }
}

#[tauri::command]
pub fn pty_kill(s: State<'_, Arc<Shared>>, id: u32) {
    if let Some(p) = s.panes.lock().unwrap().get_mut(&id) {
        let _ = p.killer.kill();
    }
}

pub fn kill_all(s: &Shared) {
    for p in s.panes.lock().unwrap().values_mut() {
        let _ = p.killer.kill();
    }
}
