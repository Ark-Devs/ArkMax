// Local server on 127.0.0.1: Claude Code hooks (/<hookToken>/<pane>/<event>) and the `arkmax` control API (/v1/<cmd>).
// The UI owns workspaces and panes, so API calls are forwarded to it and answered with `api_reply`.
use crate::Shared;
use serde_json::{json, Value};
use std::io::Read;
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

const API_CMDS: [&str; 7] = ["panes", "new-pane", "send", "read", "notify", "context", "close"];

pub fn start(app: AppHandle, s: Arc<Shared>, server: tiny_http::Server) {
    let server = Arc::new(server);
    std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let (app, s) = (app.clone(), s.clone());
            std::thread::spawn(move || handle(app, s, req));
        }
    });
}

fn header(req: &tiny_http::Request, name: &'static str) -> Option<String> {
    req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string())
}

fn body(req: &mut tiny_http::Request, limit: u64) -> String {
    let mut b = String::new();
    let _ = req.as_reader().take(limit).read_to_string(&mut b);
    b
}

fn reply(req: tiny_http::Request, code: u16, v: &Value) {
    let h = tiny_http::Header::from_bytes(&b"content-type"[..], &b"application/json"[..]).unwrap();
    let _ = req.respond(tiny_http::Response::from_string(v.to_string()).with_status_code(code).with_header(h));
}

/// Only local CLI calls: no browser pages (Origin) and no DNS-rebinding tricks (Host).
pub fn allowed(origin: Option<&str>, host: Option<&str>, port: u16) -> bool {
    origin.is_none() && host == Some(format!("127.0.0.1:{port}").as_str())
}

fn handle(app: AppHandle, s: Arc<Shared>, mut req: tiny_http::Request) {
    let url = req.url().to_string();
    if let Some(cmd) = url.strip_prefix("/v1/") {
        let cmd = cmd.split('?').next().unwrap_or("").to_string();
        if !allowed(header(&req, "Origin").as_deref(), header(&req, "Host").as_deref(), s.port()) {
            return reply(req, 403, &json!({ "error": "forbidden" }));
        }
        let auth = header(&req, "Authorization").unwrap_or_default();
        let token = auth.trim_start_matches("Bearer ").trim_start_matches("bearer ").trim().to_string();
        let pane = s.api_tokens.lock().unwrap().get(&token).copied();
        let Some(pane) = pane else {
            return reply(req, 401, &json!({ "error": "not an ArkMax pane (missing or stale ARKMAX_TOKEN)" }));
        };
        if req.method() != &tiny_http::Method::Post || !API_CMDS.contains(&cmd.as_str()) {
            return reply(req, 404, &json!({ "error": format!("unknown command: {cmd}") }));
        }
        let b = body(&mut req, 1 << 20);
        let args: Value = if b.trim().is_empty() { json!({}) } else {
            match serde_json::from_str(&b) { Ok(v) => v, Err(_) => return reply(req, 400, &json!({ "error": "body must be JSON" })) }
        };
        let ms = if cmd == "read" || cmd == "new-pane" { 190_000 } else { 30_000 };
        let result = ask_ui(&app, &s, pane, &cmd, args, ms);
        let code = if result.get("error").is_some() { 400 } else { 200 };
        return reply(req, code, &result);
    }
    // hooks: /<token>/<pane>/<event>
    let parts: Vec<&str> = url.split('/').collect();
    if parts.len() < 4 || parts[1] != s.hook_token {
        let _ = req.respond(tiny_http::Response::empty(403));
        return;
    }
    let (id, event) = (parts[2].parse::<u32>().unwrap_or(0), parts[3].to_string());
    let b = body(&mut req, 65536);
    let j: Value = serde_json::from_str(&b).unwrap_or(json!({}));
    let s_ = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let _ = app.emit("agent:event", (id, event, s_("message"), s_("session_id"), s_("prompt")));
    let _ = req.respond(tiny_http::Response::empty(204));
}

fn ask_ui(app: &AppHandle, s: &Shared, pane: u32, cmd: &str, args: Value, ms: u64) -> Value {
    let rid = s.req_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel();
    s.pending.lock().unwrap().insert(rid, tx);
    let _ = app.emit("api:req", (rid, pane, cmd, args));
    let r = rx.recv_timeout(Duration::from_millis(ms)).unwrap_or_else(|_| json!({ "error": "ArkMax did not answer in time" }));
    s.pending.lock().unwrap().remove(&rid);
    r
}

#[tauri::command]
pub fn api_reply(s: State<'_, Arc<Shared>>, rid: u64, result: Value) {
    if let Some(tx) = s.pending.lock().unwrap().remove(&rid) {
        let _ = tx.send(if result.is_null() { json!({}) } else { result });
    }
}

#[cfg(test)]
mod tests {
    use super::allowed;
    #[test]
    fn only_local_cli_calls() {
        assert!(allowed(None, Some("127.0.0.1:5000"), 5000));
        assert!(!allowed(Some("https://evil.example"), Some("127.0.0.1:5000"), 5000));
        assert!(!allowed(None, Some("evil.example:5000"), 5000));
        assert!(!allowed(None, Some("localhost:5000"), 5000));
        assert!(!allowed(None, None, 5000));
    }
}
