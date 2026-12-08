// Updates: ask GitHub for the latest stable release, download its installer, run it silently and reopen ArkMax.
// Uses Windows' own curl.exe (built in since Windows 10 1803), so no HTTP client in the binary.
use serde_json::Value;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

const REPO: &str = "Ark-Devs/ArkMax";
const NO_WINDOW: u32 = 0x0800_0000;

fn curl(args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new("curl.exe").args(["-sSfL", "--max-time", "600", "-H", "User-Agent: ArkMax"]).args(args)
        .creation_flags(NO_WINDOW).output().map_err(|e| format!("curl: {e}"))?;
    if !out.status.success() { return Err(String::from_utf8_lossy(&out.stderr).trim().to_string()); }
    Ok(out.stdout)
}

// "v1.2.3" / "1.2.3-beta" -> [1,2,3]; a pre-release tag sorts below its release
fn parse(v: &str) -> (Vec<u64>, bool) {
    let v = v.trim().trim_start_matches('v');
    let (core, pre) = match v.split_once('-') { Some((c, _)) => (c, true), None => (v, false) };
    (core.split('.').map(|n| n.parse().unwrap_or(0)).collect(), pre)
}

pub fn newer(latest: &str, current: &str) -> bool {
    let (a, ap) = parse(latest);
    let (b, bp) = parse(current);
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y { return x > y; }
    }
    bp && !ap
}

fn dir() -> PathBuf { std::env::temp_dir().join("ArkMax-update") }

// -> {available, version, notes, url, page} ; ARKMAX_FAKE_VERSION lets a test copy pretend to be older
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> Result<Value, String> {
    let current = std::env::var("ARKMAX_FAKE_VERSION").unwrap_or_else(|_| app.package_info().version.to_string());
    let body = curl(&[&format!("https://api.github.com/repos/{REPO}/releases/latest")])?;
    let r: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let tag = r["tag_name"].as_str().unwrap_or_default().to_string();
    let url = r["assets"].as_array().into_iter().flatten()
        .filter_map(|a| a["browser_download_url"].as_str())
        .find(|u| u.ends_with("-setup.exe")).unwrap_or_default().to_string();
    Ok(serde_json::json!({
        "available": !url.is_empty() && newer(&tag, &current),
        "current": current,
        "version": tag.trim_start_matches('v'),
        "notes": r["body"].as_str().unwrap_or_default(),
        "url": url,
        "page": r["html_url"].as_str().unwrap_or_default(),
    }))
}

// downloads the installer to %TEMP%\ArkMax-update and returns its path
#[tauri::command]
pub async fn update_download(url: String) -> Result<String, String> {
    let prefix = format!("https://github.com/{REPO}/releases/download/");
    let name = url.rsplit('/').next().unwrap_or_default().to_string();
    if !url.starts_with(&prefix) || !name.ends_with("-setup.exe") || name.contains("..") { return Err("not an ArkMax release".into()); }
    let _ = std::fs::create_dir_all(dir());
    let path = dir().join(&name);
    let part = dir().join(format!("{name}.part"));
    curl(&["-o", &part.to_string_lossy(), &url])?;
    std::fs::rename(&part, &path).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

// runs the installer silently once this window is gone, then reopens ArkMax. The UI saves and exits right after.
#[tauri::command]
pub fn update_install(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.parent() != Some(dir().as_path()) || !p.is_file() { return Err("installer not found".into()); }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let line = format!("/c ping -n 4 127.0.0.1 >nul & \"{}\" /S & start \"\" \"{}\"", p.display(), exe.display());
    Command::new("cmd.exe").raw_arg(line).creation_flags(NO_WINDOW).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::newer;
    #[test]
    fn compares_versions() {
        assert!(newer("v1.0.1", "1.0.0"));
        assert!(newer("1.1.0", "1.0.9"));
        assert!(newer("1.0.0", "1.0.0-beta"));
        assert!(newer("v1.0.0", "0.8.4-beta"));
        assert!(!newer("1.0.0", "1.0.0"));
        assert!(!newer("0.9.9", "1.0.0"));
        assert!(!newer("1.0.0-beta", "1.0.0"));
    }
}
