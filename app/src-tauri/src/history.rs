// Read-only scans of local Claude Code and Codex sessions (Import page, sidebar import, Usage page) and the
// installed Claude plugins and skills (Plugins / Skills pages).
use crate::Shared;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Emitter, State};

fn claude_dir() -> PathBuf { PathBuf::from(crate::home()).join(".claude").join("projects") }
fn codex_dir() -> PathBuf { PathBuf::from(crate::home()).join(".codex").join("sessions") }

fn walk(dir: &Path, ext: &str, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        match e.file_type() {
            Ok(t) if t.is_dir() => walk(&p, ext, out),
            Ok(_) if p.to_string_lossy().ends_with(ext) => out.push(p),
            _ => {}
        }
    }
}

fn head_lines(file: &Path) -> Vec<String> {
    let mut buf = vec![0u8; 98304];
    let n = fs::File::open(file).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
    let mut lines: Vec<String> = text.split('\n').map(String::from).collect();
    lines.pop(); // the last one may be cut off
    lines
}

// Claude Code keeps appending custom-title / ai-title lines, so the latest ones sit at the end of the file.
fn tail_lines(file: &Path) -> Vec<String> {
    use std::io::{Seek, SeekFrom};
    let Ok(mut f) = fs::File::open(file) else { return vec![] };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(65536);
    let mut buf = Vec::new();
    if f.seek(SeekFrom::Start(from)).and_then(|_| f.read_to_end(&mut buf)).is_err() { return vec![]; }
    let text = String::from_utf8_lossy(&buf).into_owned();
    let mut lines: Vec<String> = text.split('\n').map(String::from).collect();
    if from > 0 && !lines.is_empty() { lines.remove(0); } // the first one may be cut off
    lines
}

// (custom, ai): the newest title lines of each kind
fn titles_in(lines: &[String]) -> (String, String) {
    let (mut custom, mut ai) = (String::new(), String::new());
    for l in lines {
        if !l.contains("Title\"") { continue; }
        let Ok(o) = serde_json::from_str::<Value>(l) else { continue };
        if !sv(&o, "customTitle").is_empty() { custom = sv(&o, "customTitle").into(); }
        if !sv(&o, "aiTitle").is_empty() { ai = sv(&o, "aiTitle").into(); }
    }
    (custom, ai)
}

// What the person typed: apps inject context ahead of it, so take the last text block / last paragraph.
pub fn text_of(c: &Value) -> String {
    let parts: Vec<String> = match c {
        Value::String(s) => vec![s.clone()],
        Value::Array(a) => a.iter()
            .filter(|x| x.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|x| x.get("text").and_then(Value::as_str).map(String::from))
            .filter(|t| !t.is_empty()).collect(),
        _ => vec![],
    };
    let last = parts.last().cloned().unwrap_or_default();
    static PARA: OnceLock<Regex> = OnceLock::new();
    let paras: Vec<String> = PARA.get_or_init(|| Regex::new(r"\n\s*\n").unwrap())
        .split(&last).map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && !s.starts_with('<')).collect();
    paras.last().cloned().unwrap_or(last)
}

pub fn clean_prompt(t: &str) -> String {
    static TAGS: OnceLock<Regex> = OnceLock::new();
    static WS: OnceLock<Regex> = OnceLock::new();
    let t = TAGS.get_or_init(|| Regex::new(r"<[^>]+>[\s\S]*?</[^>]+>").unwrap()).replace_all(t, " ");
    WS.get_or_init(|| Regex::new(r"\s+").unwrap()).replace_all(&t, " ").trim().to_string()
}

fn mtime_ms(p: &Path) -> (f64, u64) {
    let m = fs::metadata(p).ok();
    let size = m.as_ref().map(|m| m.len()).unwrap_or(0);
    let t = m.and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    (t, size)
}

fn cut(s: &str, n: usize) -> String { s.chars().take(n).collect() }
fn sv<'a>(o: &'a Value, k: &str) -> &'a str { o.get(k).and_then(Value::as_str).unwrap_or("") }

fn claude_session(file: &Path) -> Value {
    let (mut cwd, mut first, mut summary, mut started, mut branch) = (String::new(), String::new(), String::new(), String::new(), String::new());
    let head = head_lines(file);
    let (hc, ha) = titles_in(&head);
    let (tc, ta) = titles_in(&tail_lines(file));
    let pick = |a: String, b: String| if a.is_empty() { b } else { a };
    let (custom, ai) = (pick(tc, hc), pick(ta, ha));
    for l in head {
        let Ok(o) = serde_json::from_str::<Value>(&l) else { continue };
        if sv(&o, "type") == "summary" && !sv(&o, "summary").is_empty() { summary = sv(&o, "summary").into(); }
        if cwd.is_empty() { cwd = sv(&o, "cwd").into(); }
        let gb = sv(&o, "gitBranch");
        if branch.is_empty() && !gb.is_empty() && gb != "HEAD" { branch = gb.into(); }
        if started.is_empty() { started = sv(&o, "timestamp").into(); }
        let flag = |k: &str| o.get(k).and_then(Value::as_bool).unwrap_or(false);
        if first.is_empty() && sv(&o, "type") == "user" && !flag("isMeta") && !flag("isSidechain") {
            if let Some(m) = o.get("message") {
                let t = clean_prompt(&text_of(m.get("content").unwrap_or(&Value::Null)));
                if !t.is_empty() && !t.starts_with('/') && !t.starts_with("Caveat:") { first = t; }
            }
        }
    }
    let (updated, size) = mtime_ms(file);
    let title = [custom, ai, summary, first].into_iter().find(|t| !t.is_empty()).unwrap_or_default();
    json!({ "agent": "claude", "id": file.file_stem().unwrap_or_default().to_string_lossy(), "cwd": cwd, "branch": branch,
        "title": cut(&title, 140), "started": started, "updated": updated, "size": size })
}

fn codex_session(file: &Path) -> Value {
    let (mut id, mut cwd, mut first, mut started) = (String::new(), String::new(), String::new(), String::new());
    static AGENTS_MD: OnceLock<Regex> = OnceLock::new();
    for l in head_lines(file) {
        let Ok(o) = serde_json::from_str::<Value>(&l) else { continue };
        let p = o.get("payload").cloned().unwrap_or(json!({}));
        if sv(&o, "type") == "session_meta" {
            if !sv(&p, "id").is_empty() { id = sv(&p, "id").into(); }
            if !sv(&p, "cwd").is_empty() { cwd = sv(&p, "cwd").into(); }
            let ts = if sv(&p, "timestamp").is_empty() { sv(&o, "timestamp") } else { sv(&p, "timestamp") };
            if !ts.is_empty() { started = ts.into(); }
        }
        if first.is_empty() && sv(&o, "type") == "response_item" && sv(&p, "role") == "user" {
            let t = clean_prompt(&text_of(p.get("content").unwrap_or(&Value::Null)));
            if !t.is_empty() && !t.starts_with('<') && !AGENTS_MD.get_or_init(|| Regex::new(r"(?i)^#\s*AGENTS\.md").unwrap()).is_match(&t) { first = t; }
        }
    }
    let (updated, size) = mtime_ms(file);
    json!({ "agent": "codex", "id": id, "cwd": cwd, "branch": "", "title": cut(&first, 140), "started": started, "updated": updated, "size": size })
}

// The Claude desktop app keeps its own chat titles (the names in its sidebar) next to the CLI session id.
fn app_titles() -> HashMap<String, String> {
    let mut m = HashMap::new();
    let root = PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("Claude").join("claude-code-sessions");
    let mut files = vec![];
    walk(&root, ".json", &mut files);
    for f in files {
        if let Ok(o) = fs::read_to_string(&f).map(|t| serde_json::from_str::<Value>(&t).unwrap_or(Value::Null)) {
            let (id, title) = (sv(&o, "cliSessionId"), sv(&o, "title"));
            if !id.is_empty() && !title.is_empty() { m.insert(id.to_string(), title.to_string()); }
        }
    }
    m
}

fn is_scratch(cwd: &str) -> bool {
    let c = cwd.to_lowercase().replace('/', "\\");
    c.contains("\\claude\\scratch-workspaces\\")
}

#[tauri::command]
pub async fn history_list() -> Vec<Value> {
    tauri::async_runtime::spawn_blocking(|| {
        let titles = app_titles();
        let (mut cf, mut xf) = (vec![], vec![]);
        walk(&claude_dir(), ".jsonl", &mut cf);
        walk(&codex_dir(), ".jsonl", &mut xf);
        let mut all: Vec<Value> = cf.iter().filter(|f| !f.to_string_lossy().contains("\\subagents\\")).map(|f| claude_session(f))
            .chain(xf.iter().map(|f| codex_session(f)))
            .filter(|s| !sv(s, "id").is_empty() && !sv(s, "cwd").is_empty())
            .map(|mut s| {
                if let Some(t) = titles.get(sv(&s, "id")) { s["title"] = json!(t); }
                let nf = is_scratch(sv(&s, "cwd"));
                s["noFolder"] = json!(nf);
                s
            }).collect();
        all.sort_by(|a, b| b["updated"].as_f64().unwrap_or(0.0).total_cmp(&a["updated"].as_f64().unwrap_or(0.0)));
        all
    }).await.unwrap_or_default()
}

#[tauri::command]
pub fn history_title(id: String) -> String {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') { return String::new(); }
    let Ok(rd) = fs::read_dir(claude_dir()) else { return String::new() };
    for d in rd.flatten() {
        let f = d.path().join(format!("{id}.jsonl"));
        if f.is_file() {
            return app_titles().get(&id).cloned().unwrap_or_else(|| sv(&claude_session(&f), "title").to_string());
        }
    }
    String::new()
}

// ---------- usage: tokens per day / model / project, cached per file (size + mtime) ----------
fn add(m: &mut Map<String, Value>, k: &str, n: i64) {
    let v = m.get(k).and_then(Value::as_i64).unwrap_or(0) + n;
    m.insert(k.into(), json!(v));
}

fn scan_file(file: &Path, kind: &str) -> Value {
    let mut days: Map<String, Value> = Map::new();
    let mut seen: HashSet<String> = HashSet::new();
    let (mut cwd, mut codex_model) = (String::new(), String::new());
    let (mut codex_total, mut limits): (Option<Value>, Option<Value>) = (None, None);
    let Ok(f) = fs::File::open(file) else { return json!({ "cwd": "", "days": {}, "limits": null }) };
    for line in BufReader::new(f).lines().map_while(Result::ok) {
        if cwd.is_empty() && line.contains("\"cwd\"") {
            if let Ok(o) = serde_json::from_str::<Value>(&line) {
                cwd = if !sv(&o, "cwd").is_empty() { sv(&o, "cwd").into() } else { o.get("payload").map(|p| sv(p, "cwd").to_string()).unwrap_or_default() };
            }
        }
        if kind == "claude" {
            if !line.contains("\"usage\"") { continue; }
            let Ok(o) = serde_json::from_str::<Value>(&line) else { continue };
            let m = o.get("message").cloned().unwrap_or(json!({}));
            let (Some(u), model) = (m.get("usage"), sv(&m, "model")) else { continue };
            if model.is_empty() || model == "<synthetic>" { continue; }
            let key = [sv(&m, "id"), sv(&o, "requestId"), sv(&o, "uuid")].into_iter().find(|k| !k.is_empty()).unwrap_or("").to_string();
            if !seen.insert(key) { continue; }
            let day = cut(sv(&o, "timestamp"), 10);
            let d = days.entry(day).or_insert(json!({})).as_object_mut().unwrap();
            let t = d.entry(model.to_string()).or_insert(json!({ "in": 0, "out": 0, "cw": 0, "cr": 0 })).as_object_mut().unwrap();
            let n = |k: &str| u.get(k).and_then(Value::as_i64).unwrap_or(0);
            add(t, "in", n("input_tokens")); add(t, "out", n("output_tokens"));
            add(t, "cw", n("cache_creation_input_tokens")); add(t, "cr", n("cache_read_input_tokens"));
        } else {
            if line.contains("\"turn_context\"") {
                if let Ok(o) = serde_json::from_str::<Value>(&line) {
                    let m = o.get("payload").map(|p| sv(p, "model").to_string()).unwrap_or_default();
                    if !m.is_empty() { codex_model = m; }
                }
            }
            if !line.contains("\"token_count\"") { continue; }
            let Ok(o) = serde_json::from_str::<Value>(&line) else { continue };
            let p = o.get("payload").cloned().unwrap_or(json!({}));
            if let Some(tot) = p.get("info").and_then(|i| i.get("total_token_usage")) {
                let mut t = tot.clone();
                t["day"] = json!(cut(sv(&o, "timestamp"), 10));
                codex_total = Some(t);
            }
            if let Some(rl) = p.get("rate_limits").filter(|v| !v.is_null()) {
                let mut l = rl.clone();
                l["at"] = json!(sv(&o, "timestamp"));
                limits = Some(l);
            }
        }
    }
    if kind == "codex" {
        if let Some(t) = codex_total {
            let n = |k: &str| t.get(k).and_then(Value::as_i64).unwrap_or(0);
            let model = if codex_model.is_empty() { "codex".to_string() } else { codex_model };
            days.insert(sv(&t, "day").to_string(), json!({ model: { "in": n("input_tokens") - n("cached_input_tokens"), "out": n("output_tokens"), "cw": 0, "cr": n("cached_input_tokens") } }));
        }
    }
    json!({ "cwd": cwd, "days": days, "limits": limits })
}

#[tauri::command]
pub async fn usage_scan(app: AppHandle, s: State<'_, Arc<Shared>>) -> Result<Vec<Value>, ()> {
    let cache_file = s.data_dir.join("usage-cache.json");
    let out = tauri::async_runtime::spawn_blocking(move || {
        let cache: Map<String, Value> = fs::read_to_string(&cache_file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let (mut cf, mut xf) = (vec![], vec![]);
        walk(&claude_dir(), ".jsonl", &mut cf);
        walk(&codex_dir(), ".jsonl", &mut xf);
        let files: Vec<(PathBuf, &str)> = cf.into_iter().map(|f| (f, "claude")).chain(xf.into_iter().map(|f| (f, "codex"))).collect();
        let total = files.len();
        let mut next = Map::new();
        for (i, (f, kind)) in files.iter().enumerate() {
            let (t, size) = mtime_ms(f);
            let sig = format!("{size}:{t}");
            let key = f.to_string_lossy().to_string();
            let entry = match cache.get(&key) {
                Some(c) if sv(c, "sig") == sig => c.clone(),
                _ => { let mut v = scan_file(f, kind); v["sig"] = json!(sig); v["kind"] = json!(kind); v }
            };
            next.insert(key, entry);
            if (i + 1) % 20 == 0 { let _ = app.emit("usage:progress", (i + 1, total)); }
        }
        let _ = fs::write(&cache_file, Value::Object(next.clone()).to_string());
        next.into_iter().map(|(_, v)| v).collect::<Vec<_>>()
    }).await.unwrap_or_default();
    Ok(out)
}

// ---------- installed plugins and skills (read-only) ----------
fn read_json(p: &Path) -> Value { fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null) }
fn dirs(p: &Path) -> Vec<String> {
    fs::read_dir(p).map(|rd| rd.flatten().filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false)).map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default()
}
fn count(p: &Path, ext: &str) -> usize {
    fs::read_dir(p).map(|rd| rd.flatten().filter(|e| e.file_name().to_string_lossy().ends_with(ext)).count()).unwrap_or(0)
}

pub fn frontmatter(text: &str) -> Option<(String, String)> {
    let text: String = text.chars().take(4000).collect();
    let fm = Regex::new(r"^---\r?\n([\s\S]*?)\r?\n---").unwrap().captures(&text)?.get(1)?.as_str().to_string();
    let get = |k: &str| -> String {
        let re = Regex::new(&format!(r"(?m)^{k}:\s*(.*)$")).unwrap();
        let Some(m) = re.captures(&fm) else { return String::new() };
        let mut v = m.get(1).unwrap().as_str().trim().to_string();
        if [">", "|", ">-", "|-"].contains(&v.as_str()) { // folded block: take the indented lines after it
            let rest = &fm[m.get(0).unwrap().end()..];
            v = rest.split('\n').skip(1).take_while(|l| l.starts_with(' ') || l.starts_with('\t')).take(3).map(|l| l.trim()).collect::<Vec<_>>().join(" ");
        }
        v.trim_matches(|c| c == '"' || c == '\'').to_string()
    };
    Some((get("name"), get("description")))
}

fn skills_in(root: &Path) -> Vec<Value> {
    dirs(root).into_iter().filter(|d| !d.starts_with('.') || d == ".system").flat_map(|d| {
        if d == ".system" { return skills_in(&root.join(d)); }
        let fm = fs::read_to_string(root.join(&d).join("SKILL.md")).ok().and_then(|t| frontmatter(&t));
        match fm {
            Some((name, description)) => vec![json!({ "name": if name.is_empty() { d } else { name }, "description": description })],
            None => vec![],
        }
    }).collect()
}

#[tauri::command]
pub fn inventory() -> Value {
    let claude = PathBuf::from(crate::home()).join(".claude");
    let installed = read_json(&claude.join("plugins").join("installed_plugins.json"));
    let enabled = read_json(&claude.join("settings.json")).get("enabledPlugins").cloned().unwrap_or(json!({}));
    let mut plugins: Vec<Value> = installed.get("plugins").and_then(Value::as_object).map(|m| m.iter().map(|(key, installs)| {
        let inst = installs.as_array().and_then(|a| a.last()).cloned().unwrap_or(json!({}));
        let path = PathBuf::from(sv(&inst, "installPath"));
        let meta = read_json(&path.join(".claude-plugin").join("plugin.json"));
        let mut it = key.splitn(2, '@');
        let (name, market) = (it.next().unwrap_or("").to_string(), it.next().unwrap_or("").to_string());
        let version = if !sv(&inst, "version").is_empty() { sv(&inst, "version") } else { sv(&meta, "version") };
        json!({ "key": key, "name": name, "marketplace": market, "version": version,
            "enabled": enabled.get(key).and_then(Value::as_bool).unwrap_or(false),
            "description": sv(&meta, "description"), "skills": skills_in(&path.join("skills")),
            "commands": count(&path.join("commands"), ".md"), "agents": count(&path.join("agents"), ".md") })
    }).collect()).unwrap_or_default();
    plugins.sort_by(|a, b| b["enabled"].as_bool().cmp(&a["enabled"].as_bool()).then(sv(a, "name").cmp(sv(b, "name"))));
    json!({ "plugins": plugins, "claudeSkills": skills_in(&claude.join("skills")),
        "codexSkills": skills_in(&PathBuf::from(crate::home()).join(".codex").join("skills")) })
}

/// Turns an installed Claude Code plugin on or off (enabledPlugins in ~/.claude/settings.json). Every other setting
/// is kept as it was; a settings file that doesn't parse is left alone.
#[tauri::command]
pub fn plugin_set(key: String, on: bool) -> Result<(), String> {
    let claude = PathBuf::from(crate::home()).join(".claude");
    let installed = read_json(&claude.join("plugins").join("installed_plugins.json"));
    if installed.get("plugins").and_then(|p| p.get(&key)).is_none() { return Err(format!("{key} is not installed")); }
    let path = claude.join("settings.json");
    set_enabled(&path, &key, on)
}

fn set_enabled(path: &std::path::Path, key: &str, on: bool) -> Result<(), String> {
    let mut s: Value = match std::fs::read_to_string(path) {
        Ok(t) if !t.trim().is_empty() => serde_json::from_str(&t).map_err(|e| format!("settings.json is not valid JSON, left unchanged: {e}"))?,
        _ => json!({}),
    };
    let obj = s.as_object_mut().ok_or("settings.json is not an object")?;
    let ep = obj.entry("enabledPlugins").or_insert_with(|| json!({}));
    ep.as_object_mut().ok_or("enabledPlugins is not an object")?.insert(key.to_string(), json!(on));
    let tmp = path.with_extension("json.arkmax-tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&s).map_err(|e| e.to_string())? + "\n").map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn toggles_a_plugin_and_keeps_other_settings() {
        let dir = std::env::temp_dir().join(format!("ark-plug-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("settings.json");
        std::fs::write(&f, r#"{"model":"opus","enabledPlugins":{"a@m":true},"zeta":1}"#).unwrap();
        set_enabled(&f, "a@m", false).unwrap();
        set_enabled(&f, "b@m", true).unwrap();
        let t = std::fs::read_to_string(&f).unwrap();
        let v: Value = serde_json::from_str(&t).unwrap();
        assert_eq!(v["enabledPlugins"]["a@m"], json!(false));
        assert_eq!(v["enabledPlugins"]["b@m"], json!(true));
        assert_eq!(v["model"], json!("opus"));
        assert!(t.find("\"model\"").unwrap() < t.find("\"zeta\"").unwrap() && t.find("\"enabledPlugins\"").unwrap() < t.find("\"zeta\"").unwrap(), "key order kept");
        std::fs::write(&f, "{ not json").unwrap();
        assert!(set_enabled(&f, "a@m", true).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "{ not json");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn takes_the_typed_paragraph() {
        let c = json!([{ "type": "text", "text": "<context>x</context>\n\nfix the login bug" }]);
        assert_eq!(text_of(&c), "fix the login bug");
        assert_eq!(clean_prompt("<a>b</a> hello   world"), "hello world");
    }
    #[test]
    fn reads_skill_frontmatter() {
        let (n, d) = frontmatter("---\nname: demo\ndescription: >\n  first line\n  second\n---\nbody").unwrap();
        assert_eq!(n, "demo");
        assert_eq!(d, "first line second");
    }
    #[test]
    fn finds_the_title_at_the_end_of_a_long_chat() {
        let dir = std::env::temp_dir().join(format!("ark-title-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("s.jsonl");
        let big = format!(r#"{{"type":"user","cwd":"C:\\p","message":{{"content":"{}"}}}}"#, "x".repeat(200_000));
        let mut body = big + "\n";
        for _ in 0..50 { body += &format!(r#"{{"type":"assistant","message":{{"content":"{}"}}}}"#, "y".repeat(5000)); body += "\n"; }
        body += r#"{"type":"ai-title","aiTitle":"Return allocation limit","sessionId":"s"}"#;
        body += "\n";
        std::fs::write(&f, body).unwrap();
        assert_eq!(sv(&claude_session(&f), "title"), "Return allocation limit");
        std::fs::write(&f, r#"{"type":"ai-title","aiTitle":"ai"}
{"type":"custom-title","customTitle":"mine"}
"#).unwrap();
        assert_eq!(sv(&claude_session(&f), "title"), "mine"); // a rename beats the generated title
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn spots_no_folder_chats() {
        assert!(is_scratch(r"C:\Users\x\AppData\Roaming\Claude\scratch-workspaces\a\b"));
        assert!(!is_scratch(r"C:\code\app"));
    }
}
