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

// ---------- export / import: every skill on this PC in one zip, for setting up a new device ----------
const SKILL_DIRS: [&str; 5] = [".claude\\skills", ".agents\\skills", ".codex\\skills", ".copilot\\skills", ".gemini\\skills"];

/// Every real skill folder (not ArkMax's links), Claude's first; name -> folder.
fn all_skills() -> BTreeMap<String, PathBuf> {
    let mut out = BTreeMap::new();
    for rel in SKILL_DIRS {
        for e in fs::read_dir(home().join(rel)).into_iter().flatten().flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || is_link(&p) || !is_skill(&p) { continue; }
            out.entry(name).or_insert(p);
        }
    }
    out
}

fn add_dir_to_zip(z: &mut zip::ZipWriter<fs::File>, dir: &Path, prefix: &str) -> Result<usize, String> {
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut n = 0;
    for e in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        let name = format!("{prefix}/{}", e.file_name().to_string_lossy());
        if is_link(&p) { continue; } // never follow links out of the skill
        if p.is_dir() { n += add_dir_to_zip(z, &p, &name)?; continue; }
        z.start_file(name, opts).map_err(|e| e.to_string())?;
        std::io::copy(&mut fs::File::open(&p).map_err(|e| e.to_string())?, z).map_err(|e| e.to_string())?;
        n += 1;
    }
    Ok(n)
}

fn plugin_list() -> Vec<Value> {
    let claude = home().join(".claude");
    let read = |p: PathBuf| -> Value { fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null) };
    let installed = read(claude.join("plugins").join("installed_plugins.json"));
    let enabled = read(claude.join("settings.json")).get("enabledPlugins").cloned().unwrap_or(Value::Null);
    let markets = read(claude.join("plugins").join("known_marketplaces.json"));
    installed.get("plugins").and_then(Value::as_object).map(|m| m.keys().map(|key| {
        let market = key.split('@').nth(1).unwrap_or("");
        let source = markets.get(market).and_then(|v| v.get("source")).cloned().unwrap_or(Value::Null);
        json!({ "key": key, "enabled": enabled.get(key).and_then(Value::as_bool).unwrap_or(false), "marketplace": market, "source": source })
    }).collect()).unwrap_or_default()
}

pub fn export_to(file: &Path) -> Result<Value, String> {
    let skills = all_skills();
    let mut z = zip::ZipWriter::new(fs::File::create(file).map_err(|e| e.to_string())?);
    let mut files = 0;
    for (name, dir) in &skills { files += add_dir_to_zip(&mut z, dir, &format!("skills/{name}"))?; }
    let plugins = plugin_list();
    let manifest = json!({ "arkmaxSkills": 1, "exported": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
        "skills": skills.keys().collect::<Vec<_>>(), "plugins": plugins });
    z.start_file("arkmax-skills.json", zip::write::SimpleFileOptions::default()).map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut z, serde_json::to_string_pretty(&manifest).unwrap_or_default().as_bytes()).map_err(|e| e.to_string())?;
    z.finish().map_err(|e| e.to_string())?;
    Ok(json!({ "skills": skills.len(), "files": files, "plugins": plugins.len(), "file": file.to_string_lossy() }))
}

/// Unpack skills/<name>/... into ~/.claude/skills/<name> for every name not already there.
pub fn import_from(file: &Path) -> Result<Value, String> {
    let mut a = zip::ZipArchive::new(fs::File::open(file).map_err(|e| e.to_string())?).map_err(|_| "not an ArkMax skills file".to_string())?;
    let dest = home().join(".claude").join("skills");
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let existing: std::collections::HashSet<String> = fs::read_dir(&dest).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    let (mut added, mut skipped) = (std::collections::BTreeSet::new(), std::collections::BTreeSet::new());
    let mut manifest = Value::Null;
    for i in 0..a.len() {
        let mut f = a.by_index(i).map_err(|e| e.to_string())?;
        let Some(path) = f.enclosed_name() else { continue }; // refuses ../ and absolute paths
        if path == Path::new("arkmax-skills.json") {
            let mut t = String::new();
            let _ = std::io::Read::read_to_string(&mut f, &mut t);
            manifest = serde_json::from_str(&t).unwrap_or(Value::Null);
            continue;
        }
        let mut parts = path.components();
        if parts.next().map(|c| c.as_os_str() != "skills").unwrap_or(true) { continue; }
        let Some(name) = parts.next().map(|c| c.as_os_str().to_string_lossy().to_string()) else { continue };
        if existing.contains(&name) { skipped.insert(name); continue; }
        let rest: PathBuf = parts.collect();
        let out = dest.join(&name).join(rest);
        if f.is_dir() { let _ = fs::create_dir_all(&out); continue; }
        if let Some(parent) = out.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        std::io::copy(&mut f, &mut fs::File::create(&out).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        added.insert(name);
    }
    if manifest.is_null() && added.is_empty() { return Err("not an ArkMax skills file".into()); }
    Ok(json!({ "added": added, "skipped": skipped, "plugins": manifest.get("plugins").cloned().unwrap_or(json!([])) }))
}

#[tauri::command]
pub async fn skills_export(app: tauri::AppHandle) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;
    let day = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() / 86400).unwrap_or(0);
    let Some(path) = app.dialog().file().add_filter("ArkMax skills", &["zip"]).set_file_name(format!("arkmax-skills-{day}.zip")).blocking_save_file() else {
        return Ok(Value::Null); // cancelled
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || export_to(&path)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn skills_import(app: tauri::AppHandle) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(path) = app.dialog().file().add_filter("ArkMax skills", &["zip"]).blocking_pick_file() else { return Ok(Value::Null) };
    let path = path.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || import_from(&path)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn write(p: &Path, t: &str) { fs::create_dir_all(p.parent().unwrap()).unwrap(); fs::write(p, t).unwrap(); }

    #[test]
    fn export_then_import_on_a_new_device() {
        let root = std::env::temp_dir().join(format!("arkmax-skilltest-{}", std::process::id()));
        let (old_pc, new_pc) = (root.join("old"), root.join("new"));
        let _ = fs::remove_dir_all(&root);
        write(&old_pc.join(".claude/skills/alpha/SKILL.md"), "---\nname: alpha\n---");
        write(&old_pc.join(".claude/skills/alpha/scripts/run.ps1"), "echo hi");
        write(&old_pc.join(".codex/skills/beta/SKILL.md"), "---\nname: beta\n---");
        write(&new_pc.join(".claude/skills/alpha/SKILL.md"), "mine"); // the new PC already has its own alpha
        let zipf = root.join("skills.zip");

        std::env::set_var("USERPROFILE", &old_pc);
        let ex = export_to(&zipf).unwrap();
        assert_eq!(ex["skills"], 2);

        std::env::set_var("USERPROFILE", &new_pc);
        let im = import_from(&zipf).unwrap();
        assert_eq!(im["added"], json!(["beta"]));
        assert_eq!(im["skipped"], json!(["alpha"]));
        assert_eq!(fs::read_to_string(new_pc.join(".claude/skills/alpha/SKILL.md")).unwrap(), "mine"); // not overwritten
        assert!(new_pc.join(".claude/skills/beta/SKILL.md").is_file());

        // a zip trying to write outside the skills folder is ignored
        let evil = root.join("evil.zip");
        let mut z = zip::ZipWriter::new(fs::File::create(&evil).unwrap());
        z.start_file("../../escaped.txt", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut z, b"x").unwrap();
        z.start_file("arkmax-skills.json", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut z, b"{}").unwrap();
        z.finish().unwrap();
        let _ = import_from(&evil);
        assert!(!root.join("escaped.txt").exists() && !new_pc.join("escaped.txt").exists());
        let _ = fs::remove_dir_all(&root);
    }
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
