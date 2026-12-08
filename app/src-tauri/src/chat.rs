// Chat view: the agent runs in its machine-readable mode (no terminal) and the UI renders its JSON events.
//   Claude Code: one long-lived `claude -p --input-format stream-json --output-format stream-json` per chat; messages,
//                permission answers and interrupts go in on stdin.
//   Codex:       one `codex exec --json` per message, resuming the same thread id.
// Both get the same environment as terminal panes (pane token, hooks, the arkmax CLI on PATH, the ArkMax manual).
use crate::{agents, Shared};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, State};

const NO_WINDOW: u32 = 0x0800_0000;

struct Proc {
    child: Child,
    stdin: Option<ChildStdin>,
}
fn procs() -> &'static Mutex<HashMap<u32, Proc>> {
    static P: OnceLock<Mutex<HashMap<u32, Proc>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}
fn tokens() -> &'static Mutex<HashMap<u32, String>> {
    static T: OnceLock<Mutex<HashMap<u32, String>>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(HashMap::new()))
}

fn base_command(s: &Shared, program: &str, id: u32, cwd: &str) -> Command {
    let mut c = Command::new(program);
    c.current_dir(cwd).creation_flags(NO_WINDOW).stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::piped());
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy().to_uppercase();
        if k.starts_with("CLAUDECODE") || k.starts_with("CLAUDE_CODE") { c.env_remove(&k); }
    }
    let token = tokens().lock().unwrap().get(&id).cloned().unwrap_or_default();
    c.env("PATH", format!("{};{}", s.cli_dir.display(), std::env::var("PATH").unwrap_or_default()))
        .env("TERM_PROGRAM", "arkmax")
        .env("ARKMAX_PANE_ID", id.to_string())
        .env("ARKMAX_HOOK", s.hook_url(id, "notify"))
        .env("ARKMAX_PORT", s.port().to_string())
        .env("ARKMAX_TOKEN", token);
    c
}

/// Reads JSONL from the process and forwards each line; tells the UI when it exits.
fn pump(app: AppHandle, id: u32, mut child: Child, stdin: Option<ChildStdin>) {
    let out = child.stdout.take();
    let err = child.stderr.take();
    procs().lock().unwrap().insert(id, Proc { child, stdin });
    let app2 = app.clone();
    if let Some(err) = err {
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = BufReader::new(err).take(64 * 1024).read_to_string(&mut s);
            if !s.trim().is_empty() { let _ = app2.emit("chat:err", (id, s)); }
        });
    }
    std::thread::spawn(move || {
        if let Some(out) = out {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if !line.trim().is_empty() { let _ = app.emit("chat:line", (id, line)); }
            }
        }
        let code = procs().lock().unwrap().remove(&id).and_then(|mut p| p.child.wait().ok()).and_then(|s| s.code());
        let _ = app.emit("chat:exit", (id, code));
    });
}

#[tauri::command]
pub fn chat_open(s: State<'_, Arc<Shared>>, cwd: Option<String>) -> Value {
    let id = s.next_id.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let token = crate::random_hex(24);
    s.api_tokens.lock().unwrap().insert(token.clone(), id);
    tokens().lock().unwrap().insert(id, token);
    let dir = cwd.filter(|c| Path::new(c).is_dir()).unwrap_or_else(crate::home);
    json!({ "id": id, "cwd": dir })
}

/// Starts (or restarts) Claude Code for a chat. resume: a session id to continue.
#[tauri::command]
pub fn chat_start_claude(app: AppHandle, s: State<'_, Arc<Shared>>, id: u32, cwd: String, resume: Option<String>, model: Option<String>, mode: Option<String>, effort: Option<String>) -> Result<(), String> {
    chat_stop(id);
    let mut c = base_command(&s, "claude", id, &cwd);
    c.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompts", "host", "--permission-prompt-tool", "stdio"]);
    c.arg("--settings").arg(agents::claude_settings_path(&s, id));
    c.arg("--append-system-prompt-file").arg(&s.manual);
    if let Some(r) = resume.filter(|r| !r.is_empty() && r.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')) { c.args(["--resume", &r]); }
    if let Some(m) = model.filter(|m| !m.is_empty() && m.chars().all(|ch| ch.is_ascii_alphanumeric() || "-._[]".contains(ch))) { c.args(["--model", &m]); }
    if let Some(m) = mode.filter(|m| ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].contains(&m.as_str())) { c.args(["--permission-mode", &m]); }
    if let Some(e) = effort.filter(|e| ["low", "medium", "high", "xhigh", "max"].contains(&e.as_str())) { c.args(["--effort", &e]); }
    let mut child = c.spawn().map_err(|e| format!("could not start Claude Code: {e}"))?;
    let stdin = child.stdin.take();
    pump(app, id, child, stdin);
    Ok(())
}

/// One JSON line to Claude's stdin: a user message, a permission answer, or an interrupt.
#[tauri::command]
pub fn chat_write(id: u32, line: String) -> Result<(), String> {
    let mut g = procs().lock().unwrap();
    let p = g.get_mut(&id).ok_or("the agent is not running")?;
    let w = p.stdin.as_mut().ok_or("the agent is not reading input")?;
    w.write_all(line.trim_end().as_bytes()).and_then(|_| w.write_all(b"\n")).and_then(|_| w.flush()).map_err(|e| e.to_string())
}

/// One Codex turn: `codex exec --json [-i image]... [resume <thread>] -`, the prompt on stdin.
#[tauri::command]
pub fn chat_codex_turn(app: AppHandle, s: State<'_, Arc<Shared>>, id: u32, cwd: String, thread: Option<String>, prompt: String, images: Vec<String>, sandbox: String, model: Option<String>, effort: Option<String>) -> Result<(), String> {
    chat_stop(id);
    let sandbox = if ["read-only", "workspace-write", "danger-full-access"].contains(&sandbox.as_str()) { sandbox } else { "workspace-write".into() };
    let mut c = base_command(&s, "codex", id, &cwd);
    c.args(["exec", "--json", "--skip-git-repo-check", "-s", &sandbox, "-c", "approval_policy=\"never\""]);
    c.arg("-c").arg(format!("developer_instructions={}", agents::codex_note_toml()));
    if let Some(m) = model.filter(|m| !m.is_empty() && m.chars().all(|ch| ch.is_ascii_alphanumeric() || "-._".contains(ch))) { c.args(["-m", &m]); }
    // Codex tops out at xhigh
    if let Some(e) = effort.map(|e| if e == "max" { "xhigh".to_string() } else { e }).filter(|e| ["low", "medium", "high", "xhigh"].contains(&e.as_str())) { c.arg("-c").arg(format!("model_reasoning_effort=\"{e}\"")); }
    for img in images.iter().filter(|p| Path::new(p).is_file()) { c.arg("-i").arg(img); }
    if let Some(t) = thread.filter(|t| !t.is_empty() && t.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')) { c.args(["resume", &t]); }
    c.arg("-");
    let mut child = c.spawn().map_err(|e| format!("could not start Codex: {e}"))?;
    let mut stdin = child.stdin.take();
    if let Some(w) = stdin.as_mut() { let _ = w.write_all(prompt.as_bytes()); }
    drop(stdin); // end of prompt
    pump(app, id, child, None);
    Ok(())
}

/// Stops the running process (Stop button, or before a restart).
#[tauri::command]
pub fn chat_stop(id: u32) {
    if let Some(mut p) = procs().lock().unwrap().remove(&id) {
        let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &p.child.id().to_string()]).creation_flags(NO_WINDOW).output();
        let _ = p.child.kill();
    }
}

/// The chat pane is closed: stop it and forget its token.
#[tauri::command]
pub fn chat_close(s: State<'_, Arc<Shared>>, id: u32) {
    chat_stop(id);
    if let Some(t) = tokens().lock().unwrap().remove(&id) { s.api_tokens.lock().unwrap().remove(&t); }
    let _ = std::fs::remove_file(agents::settings_file(id));
}

pub fn stop_all() {
    let ids: Vec<u32> = procs().lock().unwrap().keys().copied().collect();
    for id in ids { chat_stop(id); }
}

// ---------- earlier messages, so a session switched into chat shows its history ----------
fn find_file(root: &Path, pred: &dyn Fn(&str) -> bool, depth: u8) -> Option<std::path::PathBuf> {
    for e in std::fs::read_dir(root).ok()?.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if p.is_dir() && depth > 0 { if let Some(f) = find_file(&p, pred, depth - 1) { return Some(f); } }
        else if pred(&name) { return Some(p); }
    }
    None
}

/// The session's own log (Claude: ~/.claude/projects/*/<id>.jsonl, Codex: ~/.codex/sessions/**/rollout-*<id>.jsonl),
/// as the last `limit` JSON records the chat view can render.
#[tauri::command]
pub fn chat_history(agent: String, id: String, limit: Option<usize>) -> Vec<Value> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') { return vec![]; }
    let home = std::path::PathBuf::from(crate::home());
    let file = if agent == "codex" {
        find_file(&home.join(".codex").join("sessions"), &|n: &str| n.ends_with(".jsonl") && n.contains(id.as_str()), 4)
    } else {
        find_file(&home.join(".claude").join("projects"), &|n: &str| n == format!("{id}.jsonl"), 1)
    };
    let Some(file) = file else { return vec![] };
    let Ok(f) = std::fs::File::open(file) else { return vec![] };
    let keep = |o: &Value| -> bool {
        let t = o.get("type").and_then(Value::as_str).unwrap_or("");
        if agent == "codex" { t == "response_item" } else { (t == "user" || t == "assistant") && !o.get("isMeta").and_then(Value::as_bool).unwrap_or(false) && !o.get("isSidechain").and_then(Value::as_bool).unwrap_or(false) }
    };
    let all: Vec<Value> = BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| serde_json::from_str::<Value>(&l).ok()).filter(|o| keep(o)).collect();
    let n = limit.unwrap_or(300);
    all[all.len().saturating_sub(n)..].to_vec()
}

/// "+" in the composer: pick files to attach.
#[tauri::command]
pub async fn pick_files(app: AppHandle, start: Option<String>) -> Vec<String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file();
    if let Some(s) = start.filter(|s| Path::new(s).is_dir()) { d = d.set_directory(s); }
    d.blocking_pick_files().unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect()
}

/// Links in answers open in the default browser (only http/https).
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.contains('"') { return Err("only web links open".into()); }
    Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url]).creation_flags(NO_WINDOW).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---------- files: attachments, the file tree and previews ----------
#[tauri::command]
pub fn fs_list(dir: String) -> Result<Vec<Value>, String> {
    let mut out: Vec<Value> = std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "node_modules" { return None; }
        let md = e.metadata().ok()?;
        Some(json!({ "name": name, "path": e.path().to_string_lossy(), "dir": md.is_dir(), "size": md.len() }))
    }).collect();
    out.sort_by(|a, b| b["dir"].as_bool().cmp(&a["dir"].as_bool()).then(a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase())));
    Ok(out)
}

fn mime(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()).as_deref() {
        Some("png") => "image/png", Some("jpg") | Some("jpeg") => "image/jpeg", Some("gif") => "image/gif",
        Some("webp") => "image/webp", Some("svg") => "image/svg+xml", Some("pdf") => "application/pdf",
        _ => "text/plain",
    }
}

/// A file for preview or attachment: images and PDFs as base64 (max 20 MB), text up to 512 KB.
#[tauri::command]
pub fn fs_read(path: String) -> Result<Value, String> {
    let m = mime(&path);
    let md = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if m != "text/plain" {
        if md.len() > 20 * 1024 * 1024 { return Err("file is larger than 20 MB".into()); }
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        return Ok(json!({ "mime": m, "b64": b64(&bytes), "size": md.len() }));
    }
    let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    Read::take(&mut f, 512 * 1024).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    if buf.iter().take(8000).any(|&b| b == 0) { return Ok(json!({ "mime": "application/octet-stream", "size": md.len() })); }
    Ok(json!({ "mime": m, "text": String::from_utf8_lossy(&buf), "size": md.len(), "cut": md.len() > buf.len() as u64 }))
}

fn b64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::b64;
    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"foobar"), "Zm9vYmFy");
    }
}
