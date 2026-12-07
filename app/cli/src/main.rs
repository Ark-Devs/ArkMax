// `arkmax` command-line client. Runs inside ArkMax panes (env: ARKMAX_PORT, ARKMAX_TOKEN).
// usage: arkmax help
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const MANUAL: &str = include_str!("../../src-tauri/resources/arkmax-agent.md");

fn fail(msg: &str) -> ! {
    eprintln!("arkmax: {msg}");
    std::process::exit(1);
}

/// Removes `--name [value]` from args. Returns Some(value), Some("") for a bare flag, None when absent.
fn flag(args: &mut Vec<String>, name: &str) -> Option<String> {
    let i = args.iter().position(|a| a == &format!("--{name}"))?;
    let v = args.get(i + 1).filter(|v| !v.starts_with("--")).cloned();
    args.drain(i..i + if v.is_some() { 2 } else { 1 });
    Some(v.unwrap_or_default())
}

fn call(name: &str, body: Value) -> Value {
    let (Ok(port), Ok(token)) = (std::env::var("ARKMAX_PORT"), std::env::var("ARKMAX_TOKEN")) else {
        fail("not inside an ArkMax pane (ARKMAX_PORT / ARKMAX_TOKEN missing)")
    };
    let data = body.to_string();
    let mut s = TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap_or(0))).unwrap_or_else(|e| fail(&format!("cannot reach ArkMax: {e}")));
    let _ = s.set_read_timeout(Some(Duration::from_secs(200)));
    let req = format!(
        "POST /v1/{name} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
        data.len()
    );
    s.write_all(req.as_bytes()).unwrap_or_else(|e| fail(&format!("cannot reach ArkMax: {e}")));
    let mut raw = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let raw = String::from_utf8_lossy(&raw);
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let status: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
    let r: Value = serde_json::from_str(if body.is_empty() { "{}" } else { body }).unwrap_or_else(|_| json!({ "error": body }));
    if status >= 400 || r.get("error").is_some() {
        fail(r.get("error").and_then(Value::as_str).map(String::from).unwrap_or(format!("HTTP {status}")).as_str());
    }
    r
}

fn s<'a>(v: &'a Value, k: &str) -> String {
    match v.get(k) {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Null) | None => String::new(),
        Some(x) => x.to_string(),
    }
}

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let as_json = args.iter().any(|a| a == "--json");
    args.retain(|a| a != "--json");
    let cmd = if args.is_empty() { String::new() } else { args.remove(0) };
    let print = |r: &Value, human: String| println!("{}", if as_json { serde_json::to_string_pretty(r).unwrap_or_default() } else { human });

    match cmd.as_str() {
        "" | "help" | "--help" | "-h" => print!("{MANUAL}"),
        "panes" => {
            let r = call("panes", json!({}));
            let panes = r["panes"].as_array().cloned().unwrap_or_default();
            let mut out: Vec<String> = panes.iter().map(|p| {
                let me = if p["self"].as_bool().unwrap_or(false) { "*" } else { " " };
                let mut line = format!("{me} {}  {:<8} {:<7} {}  {}", s(p, "n"), s(p, "agent"), s(p, "status"), s(p, "name"), s(p, "cwd"));
                if !s(p, "lastPrompt").is_empty() { line += &format!("\n      last prompt: {}", s(p, "lastPrompt")); }
                line
            }).collect();
            out.push(format!("({}/{} panes in workspace \"{}\"; * = you)", panes.len(), s(&r, "max"), s(&r, "workspace")));
            print(&r, out.join("\n"));
        }
        "new-pane" => {
            let agent = flag(&mut args, "agent").filter(|a| !a.is_empty()).unwrap_or_else(|| "shell".into());
            let prompt = flag(&mut args, "prompt").unwrap_or_default();
            let cwd = flag(&mut args, "cwd").filter(|c| !c.is_empty())
                .map(|c| std::fs::canonicalize(&c).map(|p| p.to_string_lossy().trim_start_matches(r"\\?\").to_string()).unwrap_or(c))
                .unwrap_or_default();
            let name = flag(&mut args, "name").unwrap_or_default();
            let r = call("new-pane", json!({ "agent": agent, "prompt": prompt, "cwd": cwd, "name": name }));
            print(&r, format!("opened pane {} ({}) in {}", s(&r, "n"), s(&r, "agent"), s(&r, "cwd")));
        }
        "send" => {
            let no_enter = flag(&mut args, "no-enter").is_some();
            if args.len() < 2 { fail("usage: arkmax send <pane> \"text\" [--no-enter]"); }
            let n = args.remove(0);
            let r = call("send", json!({ "pane": n, "text": args.join(" "), "enter": !no_enter }));
            print(&r, format!("sent to pane {}", s(&r, "n")));
        }
        "read" => {
            let lines: u64 = flag(&mut args, "lines").and_then(|v| v.parse().ok()).unwrap_or(60);
            let wait = match flag(&mut args, "wait-idle") { Some(v) if v.is_empty() => 120, Some(v) => v.parse().unwrap_or(0), None => 0 };
            let Some(n) = args.first().cloned() else { fail("usage: arkmax read <pane> [--lines 60] [--wait-idle <seconds>]") };
            let r = call("read", json!({ "pane": n, "lines": lines, "waitIdle": wait }));
            print(&r, format!("--- pane {} ({}, {}) ---\n{}", s(&r, "n"), s(&r, "agent"), s(&r, "status"), s(&r, "text")));
        }
        "context" => {
            let sub = if args.is_empty() { "get".to_string() } else { args.remove(0) };
            match sub.as_str() {
                "add" => {
                    let text = args.join(" ");
                    if text.is_empty() { fail("usage: arkmax context add \"text\""); }
                    let r = call("context", json!({ "op": "add", "text": text }));
                    print(&r, "noted".into());
                }
                "clear" => { let r = call("context", json!({ "op": "clear" })); print(&r, "cleared".into()); }
                _ => {
                    let r = call("context", json!({ "op": "get" }));
                    let notes = s(&r, "notes");
                    print(&r, if notes.is_empty() { "(no shared notes yet)".into() } else { notes });
                }
            }
        }
        "notify" => {
            let text = args.join(" ");
            if text.is_empty() { fail("usage: arkmax notify \"text\""); }
            let r = call("notify", json!({ "text": text }));
            print(&r, "notified".into());
        }
        "close" => {
            let Some(n) = args.first().cloned() else { fail("usage: arkmax close <pane>") };
            let r = call("close", json!({ "pane": n }));
            print(&r, format!("closed pane {}", s(&r, "n")));
        }
        other => fail(&format!("unknown command \"{other}\". Run: arkmax help")),
    }
}

#[cfg(test)]
mod tests {
    use super::flag;
    #[test]
    fn parses_flags_like_the_js_cli() {
        let mut a: Vec<String> = ["2", "--wait-idle", "--lines", "40"].iter().map(|s| s.to_string()).collect();
        assert_eq!(flag(&mut a, "wait-idle"), Some(String::new()));
        assert_eq!(flag(&mut a, "lines"), Some("40".into()));
        assert_eq!(flag(&mut a, "cwd"), None);
        assert_eq!(a, vec!["2"]);
    }
}
