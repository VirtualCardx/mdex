//! Core mdex document format: a ZIP archive bundling a markdown document
//! with the resources (images, etc.) it references.
//!
//! Layout of an `.mdex` file:
//!
//! ```text
//! meta.json      {"format":"mdex","version":1,"title":...,"created":...,"modified":...}
//! document.md    the markdown source
//! assets/        binary resources referenced from the markdown as assets/<name>
//! ```

use std::collections::HashMap;
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU32;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const FORMAT_NAME: &str = "mdex";
pub const FORMAT_VERSION: u32 = 1;
pub const META_ENTRY: &str = "meta.json";
pub const DOC_ENTRY: &str = "document.md";
pub const ASSET_PREFIX: &str = "assets/";

#[derive(Debug, thiserror::Error)]
pub enum MdexError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("zip error: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("metadata error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("missing required entry: {0}")]
    Missing(&'static str),
    #[error("invalid mdex file: {0}")]
    Invalid(String),
}

/// Document metadata, serialized to `meta.json` inside the archive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub format: String,
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub created: String,
    pub modified: String,
}

/// A document currently loaded in memory.
#[derive(Debug)]
pub struct LoadedDocument {
    pub path: Option<PathBuf>,
    pub markdown: String,
    /// Map of archive entry name (`assets/<name>`) to bytes.
    pub assets: HashMap<String, Vec<u8>>,
    pub meta: Meta,
}

/// Payload sent to the frontend.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentPayload {
    pub path: Option<String>,
    pub file_name: String,
    pub markdown: String,
    pub asset_keys: Vec<String>,
    pub meta: Meta,
}

/// Open documents keyed by the label of the window that shows them. Every
/// window has exactly one document; commands look theirs up by the label of
/// the `WebviewWindow` they were invoked from.
#[derive(Default)]
pub struct AppState(pub Mutex<HashMap<String, LoadedDocument>>);

impl AppState {
    /// Replace the document shown in the window `label`.
    pub fn set(&self, label: &str, doc: LoadedDocument) {
        self.0.lock().unwrap().insert(label.to_string(), doc);
    }

    /// Forget the document of a closed window.
    pub fn remove(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
    }

    /// Run `f` on the document shown in `label`, creating an untitled one on
    /// first use: every window always has a document, so embedding an image
    /// or saving works before any explicit New/Open action in that window.
    pub fn with_document<T>(&self, label: &str, f: impl FnOnce(&mut LoadedDocument) -> T) -> T {
        let mut docs = self.0.lock().unwrap();
        let doc = docs
            .entry(label.to_string())
            .or_insert_with(|| new_document("", None));
        f(doc)
    }
}

/// File paths waiting to be opened, keyed by the label of the window that is
/// to show them: the launch argument goes to `main`, a file handed to a
/// second instance (Explorer double-click) to the window created for it. The
/// window's frontend consumes its path on startup via `get_startup_file`.
#[derive(Default)]
pub struct PendingOpen(pub Mutex<HashMap<String, String>>);

impl PendingOpen {
    /// Stash `path` for the window `label` to open on startup.
    pub fn set(&self, label: &str, path: String) {
        self.0.lock().unwrap().insert(label.to_string(), path);
    }

    /// Take the path stashed for `label`, if any.
    pub fn take(&self, label: &str) -> Option<String> {
        self.0.lock().unwrap().remove(label)
    }

    /// Forget a stashed path (its window closed before consuming it).
    pub fn remove(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
    }
}

/// Running counter behind the labels of windows opened at runtime (`doc-1`,
/// `doc-2`, ...): a label is never reused, so a closing window cannot have
/// its document confused with a freshly opened one.
#[derive(Default)]
pub struct WindowCounter(pub AtomicU32);

pub fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| String::from("1970-01-01T00:00:00Z"))
}

/// Create a fresh untitled document.
pub fn new_document(markdown: impl Into<String>, title: Option<String>) -> LoadedDocument {
    let now = now_rfc3339();
    LoadedDocument {
        path: None,
        markdown: markdown.into(),
        assets: HashMap::new(),
        meta: Meta {
            format: FORMAT_NAME.to_string(),
            version: FORMAT_VERSION,
            title,
            created: now.clone(),
            modified: now,
        },
    }
}

/// Extract a title from the first level-1 heading of a markdown document.
pub fn title_from_markdown(markdown: &str) -> Option<String> {
    markdown
        .lines()
        .find_map(|line| line.strip_prefix("# ").map(|t| t.trim().to_string()))
        .filter(|t| !t.is_empty())
}

pub fn payload_of(doc: &LoadedDocument) -> DocumentPayload {
    let mut asset_keys: Vec<String> = doc.assets.keys().cloned().collect();
    asset_keys.sort();
    DocumentPayload {
        path: doc.path.as_ref().map(|p| p.to_string_lossy().into_owned()),
        file_name: doc
            .path
            .as_ref()
            .map(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| String::from("Untitled.mdex"))
            })
            .unwrap_or_else(|| String::from("Untitled.mdex")),
        markdown: doc.markdown.clone(),
        asset_keys,
        meta: doc.meta.clone(),
    }
}

/// Open and validate an `.mdex` archive.
pub fn open(path: PathBuf) -> Result<LoadedDocument, MdexError> {
    let file = fs::File::open(&path)?;
    let mut archive = ZipArchive::new(file)?;

    let mut meta: Option<Meta> = None;
    let mut markdown: Option<String> = None;
    let mut assets: HashMap<String, Vec<u8>> = HashMap::new();

    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)?;
        // Normalize separators so archives written on any platform load fine.
        let name = entry.name().replace('\\', "/");
        if entry.is_dir() {
            continue;
        }
        match name.as_str() {
            META_ENTRY => {
                let mut text = String::new();
                entry.read_to_string(&mut text)?;
                meta = Some(serde_json::from_str(&text)?);
            }
            DOC_ENTRY => {
                let mut text = String::new();
                entry.read_to_string(&mut text)?;
                markdown = Some(text);
            }
            _ if name.starts_with(ASSET_PREFIX) => {
                // Entry names come from an untrusted archive and are joined
                // onto a directory when the document is later exported as
                // plain `.md`, so reject anything that could escape it.
                if !is_safe_asset_key(&name) {
                    return Err(MdexError::Invalid(format!("unsafe asset entry {name:?}")));
                }
                let mut bytes = Vec::new();
                entry.read_to_end(&mut bytes)?;
                assets.insert(name, bytes);
            }
            _ => {
                // Unknown entries are ignored for forward compatibility.
            }
        }
    }

    let meta = meta.ok_or(MdexError::Missing(META_ENTRY))?;
    if meta.format != FORMAT_NAME {
        return Err(MdexError::Invalid(format!(
            "unexpected format {:?}",
            meta.format
        )));
    }
    if meta.version > FORMAT_VERSION {
        return Err(MdexError::Invalid(format!(
            "file uses mdex version {} but this build supports up to {}",
            meta.version, FORMAT_VERSION
        )));
    }
    let markdown = markdown.ok_or(MdexError::Missing(DOC_ENTRY))?;

    Ok(LoadedDocument {
        path: Some(path),
        markdown,
        assets,
        meta,
    })
}

/// Write the document to an `.mdex` archive atomically (tmp file + rename).
pub fn write_to(path: &Path, doc: &LoadedDocument) -> Result<(), MdexError> {
    let bytes = archive_bytes(doc)?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let tmp = path.with_extension("mdex.tmp");
    fs::write(&tmp, bytes)?;

    // `rename` replaces an existing destination on Windows too (MoveFileEx
    // with MOVEFILE_REPLACE_EXISTING). The previous file is never deleted
    // first, so a failed swap leaves the old document intact.
    if let Err(error) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(error.into());
    }
    Ok(())
}

/// Asset keys are taken from untrusted archives and are later joined onto a
/// directory when the document is exported as plain `.md`, so the part after
/// `assets/` must be a plain relative path: no `..` segments, no rooted
/// path, no backslash and no Windows drive / alternate-stream `:`.
pub fn is_safe_asset_key(key: &str) -> bool {
    match key.strip_prefix(ASSET_PREFIX) {
        Some(rest) => {
            !rest.is_empty()
                && !rest.starts_with('/')
                && !rest.contains('\\')
                && !rest.contains(':')
                && !rest.split('/').any(|segment| segment == "..")
        }
        None => false,
    }
}

/// Serialize a document to in-memory `.mdex` archive bytes.
fn archive_bytes(doc: &LoadedDocument) -> Result<Vec<u8>, MdexError> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated);

    writer.start_file(META_ENTRY, options)?;
    writer.write_all(serde_json::to_string_pretty(&doc.meta)?.as_bytes())?;

    writer.start_file(DOC_ENTRY, options)?;
    writer.write_all(doc.markdown.as_bytes())?;

    let mut keys: Vec<&String> = doc.assets.keys().collect();
    keys.sort();
    for key in keys {
        writer.start_file(key.as_str(), options)?;
        writer.write_all(&doc.assets[key])?;
    }

    let buf = writer.finish()?;
    Ok(buf.into_inner())
}

/// Minimal self-contained `.mdex` used as the template for the Windows
/// Explorer "New" context-menu entry (an empty file would not be a valid
/// archive). Returns the raw archive bytes.
pub fn template_bytes() -> Vec<u8> {
    let doc = new_document("# Untitled\n", None);
    archive_bytes(&doc).expect("in-memory template serialization cannot fail")
}

/// Sanitize a display file name into a safe asset base name.
fn sanitize_stem(input: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in input.chars() {
        let keep = ch.is_ascii_alphanumeric() || ch == '-' || ch == '_';
        if keep {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    let mut result: String = trimmed.chars().take(48).collect();
    if result.is_empty() {
        result = String::from("asset");
    }
    result
}

/// Build a unique `assets/<name>` key that does not collide with existing ones.
pub fn unique_asset_key(
    assets: &HashMap<String, Vec<u8>>,
    original_name: &str,
    fallback_ext: &str,
) -> String {
    let file_name = original_name.replace('\\', "/");
    let base = file_name.rsplit('/').next().unwrap_or("asset");
    let (stem_raw, ext_raw) = match base.rsplit_once('.') {
        Some((s, e)) if !e.is_empty() => (s, e),
        _ => (base, fallback_ext),
    };
    let ext: String = ext_raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect::<String>()
        .to_ascii_lowercase();
    let ext = if ext.is_empty() { String::from("bin") } else { ext };
    let stem = sanitize_stem(stem_raw);

    let candidate = format!("{ASSET_PREFIX}{stem}.{ext}");
    if !assets.contains_key(&candidate) {
        return candidate;
    }
    for counter in 1..u32::MAX {
        let candidate = format!("{ASSET_PREFIX}{stem}-{counter}.{ext}");
        if !assets.contains_key(&candidate) {
            return candidate;
        }
    }
    format!("{ASSET_PREFIX}{stem}-x.{ext}")
}

/// Guess a MIME type from an asset key extension.
pub fn mime_for(key: &str) -> &'static str {
    let ext = key
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "txt" => "text/plain",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("mdex-test-{name}-{}.mdex", std::process::id()))
    }

    #[test]
    fn round_trip_document() {
        let path = temp_path("roundtrip");
        let mut doc = new_document("# Title\n\nhello ![i](assets/i.png)\n", Some("Title".into()));
        doc.assets.insert("assets/i.png".into(), vec![1, 2, 3, 4, 5]);

        write_to(&path, &doc).unwrap();
        let loaded = open(path.clone()).unwrap();

        assert_eq!(loaded.markdown, doc.markdown);
        assert_eq!(loaded.assets.get("assets/i.png").unwrap(), &(vec![1, 2, 3, 4, 5]));
        assert_eq!(loaded.meta.format, FORMAT_NAME);
        assert_eq!(loaded.meta.version, FORMAT_VERSION);
        assert_eq!(loaded.meta.title.as_deref(), Some("Title"));
        assert_eq!(loaded.path.as_deref(), Some(path.as_path()));

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn template_bytes_is_a_valid_archive() {
        let path = temp_path("template");
        fs::write(&path, template_bytes()).expect("write template");

        let doc = open(path.clone()).expect("template should open as a valid archive");
        assert_eq!(doc.markdown, "# Untitled\n");
        assert!(doc.assets.is_empty());
        assert_eq!(doc.meta.format, FORMAT_NAME);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn rejects_non_mdex_archives() {
        let path = temp_path("notmdex");
        let file = fs::File::create(&path).unwrap();
        let mut writer = ZipWriter::new(file);
        writer
            .start_file("readme.txt", SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"hello").unwrap();
        writer.finish().unwrap();

        let err = open(path.clone()).unwrap_err();
        assert!(matches!(err, MdexError::Missing(_)));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn unique_asset_keys_avoid_collisions() {
        let mut assets: HashMap<String, Vec<u8>> = HashMap::new();
        assets.insert("assets/photo.png".into(), vec![]);
        let first = unique_asset_key(&assets, "photo.png", "png");
        assert_ne!(first, "assets/photo.png");
        assets.insert(first.clone(), vec![]);
        let second = unique_asset_key(&assets, "photo.png", "png");
        assert_ne!(second, first);
    }

    #[test]
    fn title_extraction() {
        assert_eq!(
            title_from_markdown("prelude\n# My Doc\n\ntext"),
            Some("My Doc".to_string())
        );
        assert_eq!(title_from_markdown("no heading"), None);
    }

    /// Minimal valid archive whose only asset entry has the given (raw) name.
    fn archive_with_asset_entry(name: &str) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(META_ENTRY, SimpleFileOptions::default())
            .unwrap();
        writer
            .write_all(br#"{"format":"mdex","version":1,"created":"x","modified":"x"}"#)
            .unwrap();
        writer
            .start_file(DOC_ENTRY, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"# hi\n").unwrap();
        writer
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"evil").unwrap();
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn rejects_unsafe_asset_entry_names() {
        for name in [
            "assets/../evil.txt",
            "assets/../../evil.txt",
            "assets//server/share/evil.txt",
            "assets/C:/evil.txt",
            "assets/img.png:stream",
        ] {
            let path = temp_path("unsafe");
            fs::write(&path, archive_with_asset_entry(name)).unwrap();
            let err = open(path.clone()).unwrap_err();
            assert!(matches!(err, MdexError::Invalid(_)), "{name} was accepted");
            let _ = fs::remove_file(&path);
        }
    }

    #[test]
    fn safe_asset_key_rules() {
        assert!(is_safe_asset_key("assets/img.png"));
        assert!(is_safe_asset_key("assets/sub/dir/img.png"));
        assert!(!is_safe_asset_key("assets/"));
        assert!(!is_safe_asset_key("assets/../img.png"));
        assert!(!is_safe_asset_key("assets/sub/../../img.png"));
        assert!(!is_safe_asset_key("assets//server/share/img.png"));
        assert!(!is_safe_asset_key("assets/C:/img.png"));
        assert!(!is_safe_asset_key("assets/img.png:ads"));
        assert!(!is_safe_asset_key("assets/..\\img.png"));
        assert!(!is_safe_asset_key("document.md"));
    }

    #[test]
    fn write_to_replaces_existing_archive() {
        let path = temp_path("overwrite");
        let mut doc = new_document("# first\n", None);
        write_to(&path, &doc).unwrap();

        doc.markdown = "# second\n".into();
        doc.assets.insert("assets/i.png".into(), vec![9, 9]);
        write_to(&path, &doc).unwrap();

        let loaded = open(path.clone()).unwrap();
        assert_eq!(loaded.markdown, "# second\n");
        assert_eq!(loaded.assets.get("assets/i.png").unwrap(), &vec![9, 9]);
        assert!(!path.with_extension("mdex.tmp").exists());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn app_state_keeps_one_document_per_window() {
        let state = AppState::default();
        state.set("main", new_document("# main\n", None));
        state.set("doc-1", new_document("# other\n", None));

        let text = |label: &str| state.with_document(label, |doc| doc.markdown.clone());
        assert_eq!(text("main"), "# main\n");
        assert_eq!(text("doc-1"), "# other\n");
        // A window that never opened anything still gets an untitled document.
        assert_eq!(text("doc-2"), "");

        state.remove("doc-1");
        assert!(!state.0.lock().unwrap().contains_key("doc-1"));
        assert!(state.0.lock().unwrap().contains_key("main"));
    }

    #[test]
    fn pending_open_is_per_window() {
        let pending = PendingOpen::default();
        pending.set("main", "a.mdex".into());
        pending.set("doc-1", "b.md".into());

        assert_eq!(pending.take("main").as_deref(), Some("a.mdex"));
        // Taken paths are not delivered twice.
        assert_eq!(pending.take("main"), None);
        assert_eq!(pending.take("doc-1").as_deref(), Some("b.md"));
        pending.set("doc-2", "c.md".into());
        pending.remove("doc-2");
        assert_eq!(pending.take("doc-2"), None);
    }
}
