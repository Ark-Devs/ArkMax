// Share your Claude Code skills with other agents. Every skill is a folder with a SKILL.md, a format Codex, Copilot
// and Gemini read too. ArkMax links (directory junctions: no admin rights, edits stay in one place) each Claude skill
// into the other agent's folder, records what it linked, and only ever removes links it made itself.
use crate::Shared;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::State;

struct Target {
    id: &'static str,
    name: &'static str,
    rel: &'static str, // under the home folder
}
const TARGETS: [Target; 2] = [
    // backslashes: mklink reads a "/" in a path as an option
    Target { id: "agents", name: "Codex + Copilot", rel: ".agents\\skills" }, // both read ~/.agents/skills
    Target { id: "gemini", name: "Gemini CLI", rel: ".gemini\\skills" },
];

fn home() -> PathBuf { PathBuf::from(crate::home()) }
fn manifest_file(s: &Shared) -> PathBuf { s.data_dir.join("skill-links.json") }
fn load_manifest(s: &Shared) -> BTreeMap<String, Vec<String>> {
    fs::read_to_string(manifest_file(s)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}
fn save_manifest(s: &Shared, m: &BTreeMap<String, Vec<String>>) {
    let _ = fs::write(manifest_file(s), serde_json::to_string_pretty(m).unwrap_or_default());
}

fn is_skill(dir: &Path) -> bool { dir.join("SKILL.md").is_file() }
fn is_link(p: &Path) -> bool { fs::read_link(p).is_ok() }

/// Claude skills to share: ~/.claude/skills/*, and with `plugins` the skills inside enabled Claude plugins.
/// Name -> folder; the first one found wins when two have the same name.
fn sources(plugins: bool) -> BTreeMap<String, PathBuf> {
    let mut out = BTreeMap::new();
    let claude = home().join(".claude");
    let add_dir = |root: &Path, out: &mut BTreeMap<String, PathBuf>| {
        for e in fs::read_dir(root).into_iter().flatten().flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with('.') && is_skill(&p) { out.entry(name).or_insert(p); }
        }
    };
    add_dir(&claude.join("skills"), &mut out);
    if plugins {
        let installed: Value = fs::read_to_string(claude.join("plugins").join("installed_plugins.json")).ok()
            .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        let enabled: Value = fs::read_to_string(claude.join("settings.json")).ok()
            .and_then(|t| serde_json::from_str(&t).ok()).and_then(|v: Value| v.get("enabledPlugins").cloned()).unwrap_or(Value::Null);
        if let Some(map) = installed.get("plugins").and_then(Value::as_object) {
            for (key, installs) in map {
                if enabled.get(key).and_then(Value::as_bool) != Some(true) { continue; }
                let path = installs.as_array().and_then(|a| a.last()).and_then(|i| i.get("installPath")).and_then(Value::as_str).unwrap_or("");
                if !path.is_empty() { add_dir(&Path::new(path).join("skills"), &mut out); }
            }
        }
    }
    out
}

fn junction(link: &Path, target: &Path) -> bool {
    std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"]).arg(link).arg(target)
        .creation_flags(0x0800_0000)
        .output().map(|o| o.status.success()).unwrap_or(false)
}

fn count_skills(dir: &Path) -> usize {
    fs::read_dir(dir).map(|rd| rd.flatten().filter(|e| is_skill(&e.path())).count()).unwrap_or(0)
}

#[tauri::command]
pub fn skills_share_status(s: State<'_, Arc<Shared>>, plugins: bool) -> Value {
    let m = load_manifest(&s);
    let src = sources(plugins);
    let targets: Vec<Value> = TARGETS.iter().map(|t| {
        let dir = home().join(t.rel);
        let linked = m.get(t.id).map(|v| v.iter().filter(|p| is_link(Path::new(p))).count()).unwrap_or(0);
        json!({ "id": t.id, "name": t.name, "dir": dir.to_string_lossy(), "on": linked > 0, "linked": linked, "total": count_skills(&dir) })
    }).collect();
    json!({ "sources": src.len(), "targets": targets })
}

/// on: link every source skill not already there (and drop links whose skill is gone); off: remove ArkMax's links.
#[tauri::command]
pub async fn skills_share(s: State<'_, Arc<Shared>>, target: String, on: bool, plugins: bool) -> Result<Value, String> {
    let s = s.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let t = TARGETS.iter().find(|t| t.id == target).ok_or("unknown target")?;
        let dir = home().join(t.rel);
        let mut m = load_manifest(&s);
        let mine: Vec<String> = m.remove(t.id).unwrap_or_default();
        let (mut linked, mut skipped, mut removed) = (Vec::<String>::new(), Vec::<String>::new(), 0usize);
        let src = if on { sources(plugins) } else { BTreeMap::new() };
        // our old links: keep the ones still wanted, remove the rest (only if it really is a link we made)
        for p in &mine {
            let path = Path::new(p);
            let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if on && src.contains_key(&name) && is_link(path) { linked.push(p.clone()); continue; }
            if is_link(path) && fs::remove_dir(path).is_ok() { removed += 1; }
        }
        if on {
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            for (name, from) in &src {
                let link = dir.join(name);
                let key = link.to_string_lossy().to_string();
                if linked.contains(&key) { continue; }
                if link.exists() || is_link(&link) { skipped.push(name.clone()); continue; } // the agent already has its own
                if junction(&link, from) { linked.push(key); } else { skipped.push(name.clone()); }
            }
        }
        if !linked.is_empty() { m.insert(t.id.to_string(), linked.clone()); }
        save_manifest(&s, &m);
        Ok(json!({ "linked": linked.len(), "skipped": skipped, "removed": removed, "total": count_skills(&dir) }))
    }).await.map_err(|e| e.to_string())?
}
