// Paste: files copied in Explorer -> their paths; text -> text; an image (screenshot) -> saved PNG path,
// which Claude Code and Codex attach as an image.
use serde_json::{json, Value};

fn files() -> Vec<String> {
    clipboard_win::get_clipboard(clipboard_win::formats::FileList).unwrap_or_default()
}

fn save_png(img: arboard::ImageData) -> Option<String> {
    let dir = std::env::temp_dir().join("arkmax-paste");
    std::fs::create_dir_all(&dir).ok()?;
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    let path = dir.join(format!("image-{ms}.png"));
    let f = std::fs::File::create(&path).ok()?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(f), img.width as u32, img.height as u32);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().ok()?.write_image_data(&img.bytes).ok()?;
    Some(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn clip_read() -> Value {
    let f = files();
    if !f.is_empty() {
        return json!({ "files": f });
    }
    let Ok(mut cb) = arboard::Clipboard::new() else { return json!({}) };
    if let Ok(t) = cb.get_text() {
        if !t.is_empty() {
            return json!({ "text": t });
        }
    }
    match cb.get_image().ok().and_then(save_png) {
        Some(p) => json!({ "files": [p] }),
        None => json!({}),
    }
}

#[tauri::command]
pub fn clip_write(text: String) {
    if let Ok(mut cb) = arboard::Clipboard::new() {
        let _ = cb.set_text(text);
    }
}
