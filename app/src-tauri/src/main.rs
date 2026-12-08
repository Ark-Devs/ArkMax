// ArkMax 1.0: Rust core under the same UI as the Electron builds. The UI calls `window.pty.*` (see ui/bridge.js);
// each call lands in one of the commands below.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agents;
mod chat;
mod clip;
mod history;
mod pty;
mod server;
mod skills;
mod update;

use serde_json::Value;
use std::collections::HashMap;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, AtomicU32, AtomicU64};
use std::sync::{mpsc, Arc, Mutex};
use tauri::{Emitter, Manager, State};

const NO_WINDOW: u32 = 0x0800_0000;

pub struct Shared {
    pub panes: Mutex<HashMap<u32, pty::Pane>>,
    pub next_id: AtomicU32,
    pub hook_token: String,
    port: AtomicU16,
    pub api_tokens: Mutex<HashMap<String, u32>>, // per-pane token -> pane id; a token only ever acts as its own pane
    pub pending: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    pub req_seq: AtomicU64,
    pub cli_dir: PathBuf, // folder with arkmax.exe; on every pane's PATH
    pub manual: PathBuf,  // arkmax-agent.md, appended to Claude's system prompt
    pub data_dir: PathBuf, // %APPDATA%\ArkMax, shared with the 0.x Electron builds
}

impl Shared {
    pub fn port(&self) -> u16 {
        self.port.load(std::sync::atomic::Ordering::SeqCst)
    }
    pub fn hook_url(&self, id: u32, event: &str) -> String {
        format!("http://127.0.0.1:{}/{}/{}/{}", self.port(), self.hook_token, id, event)
    }
}

pub fn random_hex(n: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn home() -> String {
    std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".into())
}

// ---------- environment ----------
#[tauri::command]
fn host_info(app: tauri::AppHandle) -> Value {
    let host = hostname::get().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default();
    serde_json::json!({ "hostName": host, "home": home(), "version": app.package_info().version.to_string() })
}

fn which(bin: &str) -> Option<String> {
    let out = std::process::Command::new("where.exe").arg(bin).creation_flags(NO_WINDOW).output().ok()?;
    if !out.status.success() { return None; }
    String::from_utf8_lossy(&out.stdout).lines().next().map(|l| l.trim().to_string()).filter(|l| !l.is_empty())
}

#[tauri::command]
async fn agents_detect(bins: Vec<String>) -> HashMap<String, Option<String>> {
    let handles: Vec<_> = bins.into_iter().map(|b| std::thread::spawn(move || { let w = which(&b); (b, w) })).collect();
    handles.into_iter().filter_map(|h| h.join().ok()).collect()
}

#[tauri::command]
async fn git_branch(cwd: String) -> Option<String> {
    let out = std::process::Command::new("git").args(["-C", &cwd, "rev-parse", "--abbrev-ref", "HEAD"]).creation_flags(NO_WINDOW).output().ok()?;
    if !out.status.success() { return None; }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[tauri::command]
async fn dialog_folder(app: tauri::AppHandle, start: Option<String>) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file();
    if let Some(s) = start.filter(|s| !s.is_empty()) { d = d.set_directory(s); }
    d.blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn win_fullscreen(w: tauri::WebviewWindow) {
    let on = w.is_fullscreen().unwrap_or(false);
    let _ = w.set_fullscreen(!on);
}

#[tauri::command]
fn win_flash(w: tauri::WebviewWindow) {
    if !w.is_focused().unwrap_or(true) {
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}

// ---------- saved workspaces (same file as the Electron builds) ----------
#[tauri::command]
fn state_load(s: State<'_, Arc<Shared>>) -> Value {
    std::fs::read_to_string(s.data_dir.join("workspaces.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

#[tauri::command]
fn state_save(s: State<'_, Arc<Shared>>, json: String) {
    let file = s.data_dir.join("workspaces.json");
    let tmp = s.data_dir.join("workspaces.json.tmp");
    // atomic: a crash mid-write never leaves a half file
    if std::fs::write(&tmp, json).is_ok() {
        let _ = std::fs::rename(&tmp, &file);
    }
}

// The 0.x builds kept UI settings (project groups, names, pins, sort, imported chats) in Electron's localStorage,
// which WebView2 can't see. Read them once from its LevelDB so the UI can carry them over.
#[tauri::command]
fn legacy_local_storage(s: State<'_, Arc<Shared>>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let src = s.data_dir.join("Local Storage").join("leveldb");
    if !src.is_dir() { return out; }
    let copy = std::env::temp_dir().join(format!("arkmax-ls-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&copy);
    for e in std::fs::read_dir(&src).into_iter().flatten().flatten() {
        if e.file_name() != "LOCK" { let _ = std::fs::copy(e.path(), copy.join(e.file_name())); }
    }
    if let Ok(mut db) = rusty_leveldb::DB::open(&copy, rusty_leveldb::Options::default()) {
        use rusty_leveldb::LdbIterator;
        if let Ok(mut it) = db.new_iter() {
            while let Some((k, v)) = it.next() {
                if let Some((key, val)) = decode_local_storage(&k, &v) { out.insert(key, val); }
            }
        }
    }
    let _ = std::fs::remove_dir_all(&copy);
    out
}

/// Chromium stores `_<origin>\0\x01<key>` -> `\x01<latin-1>` or `\0<UTF-16LE>`.
fn decode_local_storage(k: &[u8], v: &[u8]) -> Option<(String, String)> {
    if k.first() != Some(&b'_') { return None; }
    let sep = k.windows(2).position(|w| w == [0, 1])?;
    let key: String = k[sep + 2..].iter().map(|&b| b as char).collect();
    let val = match v.first()? {
        1 => v[1..].iter().map(|&b| b as char).collect(),
        0 => String::from_utf16_lossy(&v[1..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>()),
        _ => return None,
    };
    Some((key, val))
}

// The UI saves its workspaces when told the window is closing, then calls this.
#[tauri::command]
fn app_exit(app: tauri::AppHandle, s: State<'_, Arc<Shared>>) {
    pty::kill_all(&s);
    chat::stop_all();
    app.exit(0);
}

fn main() {
    // ARKMAX_DATA_DIR: tests run on a copy, never on the real saved workspaces
    let data_dir = std::env::var("ARKMAX_DATA_DIR").map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("ArkMax"));
    let _ = std::fs::create_dir_all(&data_dir);
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf())).unwrap_or_default();
    let server = tiny_http::Server::http("127.0.0.1:0").expect("local server");
    let port = server.server_addr().to_ip().map(|a| a.port()).unwrap_or(0);
    let shared = Arc::new(Shared {
        panes: Mutex::new(HashMap::new()),
        next_id: AtomicU32::new(1),
        hook_token: random_hex(16),
        port: AtomicU16::new(port),
        api_tokens: Mutex::new(HashMap::new()),
        pending: Mutex::new(HashMap::new()),
        req_seq: AtomicU64::new(0),
        cli_dir: exe_dir.join("cli"), // its own folder: arkmax.exe would clash with ArkMax.exe (Windows ignores case)
        manual: exe_dir.join("arkmax-agent.md"),
        data_dir,
    });

    let mut builder = tauri::Builder::default();
    if std::env::var("ARKMAX_DATA_DIR").is_err() {
        // one ArkMax at a time; a second launch focuses the open window (test copies on their own data are exempt)
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(shared.clone())
        .setup(move |app| {
            server::start(app.handle().clone(), shared.clone(), server);
            Ok(())
        })
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                // let the UI save first (it calls app_exit); give up waiting after a few seconds
                api.prevent_close();
                let _ = w.emit("app:closing", ());
                let app = w.app_handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(4));
                    if let Some(s) = app.try_state::<Arc<Shared>>() { pty::kill_all(&s); } chat::stop_all();
                    app.exit(0);
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            pty::pty_create, pty::pty_write, pty::pty_resize, pty::pty_kill,
            server::api_reply,
            history::history_list, history::history_title, history::usage_scan, history::inventory, history::plugin_set,
            clip::clip_read, clip::clip_write,
            skills::skills_share_status, skills::skills_share, skills::skills_export, skills::skills_import,
            chat::chat_open, chat::chat_start_claude, chat::chat_write, chat::chat_codex_turn, chat::chat_stop, chat::chat_close,
            chat::fs_list, chat::fs_read, chat::chat_history, chat::pick_files, chat::open_url,
            update::update_check, update::update_download, update::update_install,
            host_info, agents_detect, git_branch, dialog_folder, win_fullscreen, win_flash,
            state_load, state_save, legacy_local_storage, app_exit,
        ])
        .run(tauri::generate_context!())
        .expect("ArkMax failed to start");
}

#[cfg(test)]
mod tests {
    use super::decode_local_storage;
    #[test]
    fn decodes_chromium_local_storage() {
        let k = b"_file://\x00\x01projects";
        assert_eq!(decode_local_storage(k, b"\x01{\"a\":1}"), Some(("projects".into(), "{\"a\":1}".into())));
        let utf16: Vec<u8> = std::iter::once(0u8).chain("hé".encode_utf16().flat_map(|u| u.to_le_bytes())).collect();
        assert_eq!(decode_local_storage(k, &utf16), Some(("projects".into(), "hé".into())));
        assert_eq!(decode_local_storage(b"META:file://", b"x"), None);
    }
}
