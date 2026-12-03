//! Images next to documents.
//!
//! * Pasted / dropped / imported images are written beside the document, into the folder named by
//!   the pref `image_folder_template` (default `<docname>.assets/`), under a unique name, and the
//!   frontend inserts a relative link (path segments percent-encoded).
//! * Local images are shown through the `amark-img://` URI scheme ([`serve`]): every request is
//!   checked against the *currently* open folder and open documents' folders (canonical paths,
//!   symlinks resolved, image files only), so nothing granted earlier outlives the workspace.
//! * Remote images never load in the main webview (its CSP has no remote `img-src`). When the user
//!   allows a host for a document, [`image_fetch_remote`] downloads the image here with the
//!   SSRF-safe client in [`remote`] and hands a `data:` URL to the page.
//! * Saving never follows a symlinked assets folder ([`safe_assets_dir`], `O_NOFOLLOW`).

pub mod remote;
pub mod serve;

use crate::db::{store, Db};
use crate::error::{AppError, AppResult};
use base64::Engine;
use serde::Serialize;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, State};

pub const DEFAULT_TEMPLATE: &str = "<docname>.assets/";
/// Largest image we write (paste / drop / import).
pub const MAX_SAVE_BYTES: usize = 50 * 1024 * 1024;
/// Largest remote image we download for display or import.
pub const MAX_REMOTE_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    /// Relative link for the document (percent-encoded, `/` separated).
    pub link: String,
    /// Absolute path of the file.
    pub path: String,
    /// False when the image was already inside the document's folder and was linked, not copied.
    pub copied: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteImage {
    pub data_url: String,
    pub mime: String,
    pub bytes: usize,
}

// ---- pure helpers ----------------------------------------------------------------------------

/// Image kind from the first bytes (never from a name or a header a server sent).
pub fn sniff(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    let starts = |p: &[u8]| bytes.starts_with(p);
    if starts(b"\x89PNG\r\n\x1a\n") {
        return Some(("png", "image/png"));
    }
    if starts(b"\xFF\xD8\xFF") {
        return Some(("jpg", "image/jpeg"));
    }
    if starts(b"GIF87a") || starts(b"GIF89a") {
        return Some(("gif", "image/gif"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("webp", "image/webp"));
    }
    if starts(b"BM") && bytes.len() > 26 {
        return Some(("bmp", "image/bmp"));
    }
    if starts(b"II*\0") || starts(b"MM\0*") {
        return Some(("tiff", "image/tiff"));
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && matches!(&bytes[8..12], b"avif" | b"avis") {
        return Some(("avif", "image/avif"));
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(2048)]);
    let t = head.trim_start_matches('\u{feff}').trim_start();
    if (t.starts_with("<?xml") || t.starts_with("<svg") || t.starts_with("<!--") || t.starts_with("<!DOCTYPE svg")) && t.contains("<svg") {
        return Some(("svg", "image/svg+xml"));
    }
    None
}

fn clean_stem(name: &str) -> String {
    let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let mut out: String = stem
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') { c } else { '-' })
        .collect();
    out = out.trim_matches(|c: char| c == '.' || c == ' ' || c == '-').to_string();
    out.chars().take(80).collect()
}

/// Absolute folder images of `doc` go to, from a template such as `<docname>.assets/`. Only
/// `<docname>` and `<date>` are substituted; an absolute template, a `..` or an empty result fall
/// back to the default (the folder must stay inside the document's own folder).
pub fn folder_for(template: &str, doc: &Path, today: &str) -> PathBuf {
    let dir = doc.parent().unwrap_or(Path::new("."));
    let stem = doc.file_stem().and_then(|s| s.to_str()).unwrap_or("document");
    let expand = |t: &str| t.replace("<docname>", stem).replace("<date>", today);
    let try_template = |t: &str| -> Option<PathBuf> {
        let t = expand(t.trim());
        if t.is_empty() || t.starts_with('/') || t.starts_with('~') || t.contains('\0') {
            return None;
        }
        let mut rel = PathBuf::new();
        for c in Path::new(&t).components() {
            match c {
                Component::Normal(s) => rel.push(s),
                Component::CurDir => {}
                _ => return None,
            }
        }
        Some(dir.join(rel))
    };
    try_template(template).unwrap_or_else(|| try_template(DEFAULT_TEMPLATE).unwrap_or_else(|| dir.join(format!("{stem}.assets"))))
}

fn encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Relative, percent-encoded link from the document's folder to `target`.
pub fn link_for(doc: &Path, target: &Path) -> Option<String> {
    let dir = doc.parent()?;
    let rel = target.strip_prefix(dir).ok()?;
    let parts: Vec<String> = rel.components().filter_map(|c| if let Component::Normal(s) = c { s.to_str().map(encode_segment) } else { None }).collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Opens `path` for writing as a new file, refusing to follow a symlink at the last component.
fn create_new_nofollow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o644).open(path)
}

/// The folder images of `doc` go to, created if needed, with every part of it verified: the
/// document's folder is canonicalised; each component below it must be a real directory (checked
/// with `symlink_metadata`, so a symlinked assets folder, or one swapped in later, is refused);
/// the result must lie inside the canonical document folder.
pub fn safe_assets_dir(doc: &Path, folder: &Path) -> AppResult<PathBuf> {
    let doc_dir = doc.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let canon_doc_dir = std::fs::canonicalize(doc_dir).map_err(|_| AppError::Invalid("the document's folder does not exist".into()))?;
    let rel = folder.strip_prefix(doc_dir).map_err(|_| AppError::Invalid("the image folder is outside the document's folder".into()))?;
    let mut cur = canon_doc_dir.clone();
    for c in rel.components() {
        let Component::Normal(name) = c else { return Err(AppError::Invalid("the image folder is outside the document's folder".into())) };
        cur.push(name);
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(AppError::Invalid(format!("{} is a symbolic link; images are not saved through links", cur.display())));
            }
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(AppError::Invalid(format!("{} exists and is not a folder", cur.display()))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&cur)?,
            Err(e) => return Err(e.into()),
        }
    }
    let canon = std::fs::canonicalize(&cur)?;
    if !canon.starts_with(&canon_doc_dir) {
        return Err(AppError::Invalid("the image folder is outside the document's folder".into()));
    }
    Ok(canon)
}

/// Creates `<dir>/<stem>.<ext>` (or `<stem>-2.<ext>`, ...) exclusively (`O_EXCL | O_NOFOLLOW`) and returns the open file.
fn create_unique(dir: &Path, stem: &str, ext: &str) -> AppResult<(PathBuf, std::fs::File)> {
    for n in 1..10_000 {
        let name = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem}-{n}.{ext}") };
        let p = dir.join(name);
        match create_new_nofollow(&p) {
            Ok(f) => return Ok((p, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Err(AppError::Other("could not find a free file name for the image".into()))
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// Writes `bytes` into the document's image folder. `name` (a file name or stem) is used for the
/// new file when given, else a timestamped one.
pub fn save_bytes(doc: &Path, template: &str, bytes: &[u8], name: Option<&str>) -> AppResult<Saved> {
    if bytes.is_empty() {
        return Err(AppError::Invalid("the image is empty".into()));
    }
    if bytes.len() > MAX_SAVE_BYTES {
        return Err(AppError::Invalid(format!("the image is larger than {} MiB", MAX_SAVE_BYTES / 1024 / 1024)));
    }
    let (ext, _) = sniff(bytes).ok_or_else(|| AppError::Invalid("that is not a PNG, JPEG, GIF, WebP, SVG, BMP, TIFF or AVIF image".into()))?;
    if !doc.parent().is_some_and(|p| p.is_dir()) {
        return Err(AppError::Invalid("the document's folder does not exist".into()));
    }
    let folder = folder_for(template, doc, &today());
    let mut stem = name.map(clean_stem).unwrap_or_default();
    if stem.is_empty() {
        stem = format!("image-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    }
    let target = safe_assets_dir(doc, &folder)?;
    let (path, mut file) = create_unique(&target, &stem, ext)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    if let Err(e) = written {
        let _ = std::fs::remove_file(&path);
        return Err(e.into());
    }
    // `path` is below the canonical document folder; link relative to the canonical document.
    let canon_doc = std::fs::canonicalize(doc.parent().unwrap_or(Path::new("."))).unwrap_or_else(|_| PathBuf::from(".")).join(doc.file_name().unwrap_or_default());
    let link = link_for(&canon_doc, &path).ok_or_else(|| AppError::Other("the image folder is outside the document's folder".into()))?;
    Ok(Saved { link, path: path.display().to_string(), copied: true })
}

/// Host part of an http(s) URL (lower case, no port, no userinfo); `None` for anything else.
pub fn url_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).or_else(|| {
        let l = url.to_ascii_lowercase();
        if l.starts_with("https://") || l.starts_with("http://") {
            Some(&url[l.find("://")? + 3..])
        } else {
            None
        }
    })?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.contains('@') {
        return None;
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') { stripped.split(']').next()? } else { authority.rsplit_once(':').map_or(authority, |(h, p)| if p.chars().all(|c| c.is_ascii_digit()) { h } else { authority }) };
    if host.is_empty() {
        None
    } else {
        Some(host.to_ascii_lowercase())
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn template_pref(db: &Db) -> String {
    store::prefs_get(db).ok().and_then(|p| p.get("image_folder_template").and_then(|v| v.as_str()).map(str::to_string)).filter(|s| !s.trim().is_empty()).unwrap_or_else(|| DEFAULT_TEMPLATE.to_string())
}

fn insert_mode_pref(db: &Db) -> String {
    store::prefs_get(db).ok().and_then(|p| p.get("image_insert_mode").and_then(|v| v.as_str()).map(str::to_string)).unwrap_or_else(|| "copy".into())
}

// ---- commands --------------------------------------------------------------------------------

/// Raw body = the image bytes. Headers: `x-amark-doc` (percent-encoded document path), optional
/// `x-amark-name` (percent-encoded file name hint).
#[tauri::command]
pub async fn image_save(db: State<'_, Db>, request: tauri::ipc::Request<'_>) -> AppResult<Saved> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::Invalid("image_save expects the image bytes as the request body".into()));
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(percent_decode);
    let doc = header("x-amark-doc").ok_or_else(|| AppError::Invalid("missing document path".into()))?;
    let name = header("x-amark-name");
    save_bytes(Path::new(&doc), &template_pref(&db), bytes, name.as_deref())
}

/// Brings an image into the document's folder. `source` is a local path or an http(s) URL. Local
/// files are copied into the image folder (pref `image_insert_mode` = `link` links files that are
/// already inside the document's folder instead). URLs are downloaded and saved when `fetch_url`
/// is true.
#[tauri::command]
pub async fn image_import(db: State<'_, Db>, doc: String, source: String, fetch_url: Option<bool>) -> AppResult<Saved> {
    let template = template_pref(&db);
    let mode = insert_mode_pref(&db);
    let doc_path = PathBuf::from(&doc);
    let source = source.trim().to_string();
    if source.starts_with("http://") || source.starts_with("https://") {
        if !fetch_url.unwrap_or(false) {
            return Err(AppError::Invalid("a web address is linked, not imported".into()));
        }
        // The user asked for exactly this address: its host (and only it) is approved.
        let host = url_host(&source).ok_or_else(|| AppError::Invalid("only http and https image addresses can be loaded".into()))?;
        let f = remote::fetch(&source, &[host], remote::Policy { max_bytes: MAX_REMOTE_BYTES, allow_private: false }).await?;
        let name = url_file_stem(&source);
        return save_bytes(&doc_path, &template, &f.bytes, name.as_deref());
    }
    let src = PathBuf::from(source.strip_prefix("file://").map(percent_decode).unwrap_or(source));
    if !src.is_absolute() {
        return Err(AppError::Invalid("give an absolute path or a web address".into()));
    }
    let meta = std::fs::metadata(&src).map_err(|_| AppError::NotFound(src.display().to_string()))?;
    if !meta.is_file() {
        return Err(AppError::Invalid(format!("{} is not a file", src.display())));
    }
    if meta.len() as usize > MAX_SAVE_BYTES {
        return Err(AppError::Invalid(format!("the image is larger than {} MiB", MAX_SAVE_BYTES / 1024 / 1024)));
    }
    let canon_src = crate::fs::canonical_path(&src);
    let canon_doc = crate::fs::canonical_path(&doc_path);
    let folder = crate::fs::canonical_path(&folder_for(&template, &canon_doc, &today()));
    let in_folder = canon_src.parent() == Some(folder.as_path());
    let inside_doc_dir = canon_doc.parent().is_some_and(|d| canon_src.starts_with(d));
    // Already in the image folder (or, in `link` mode, anywhere below the document): link, do not copy.
    if in_folder || (mode == "link" && inside_doc_dir) {
        if let Some(link) = link_for(&canon_doc, &canon_src) {
            return Ok(Saved { link, path: canon_src.display().to_string(), copied: false });
        }
    }
    let bytes = std::fs::read(&canon_src)?;
    let name = canon_src.file_stem().and_then(|s| s.to_str()).map(str::to_string);
    save_bytes(&doc_path, &template, &bytes, name.as_deref())
}

fn url_file_stem(url: &str) -> Option<String> {
    let path = url.split(['?', '#']).next()?;
    let last = path.rsplit('/').next()?;
    let s = clean_stem(&percent_decode(last));
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// Downloads a remote image for display and returns it as a `data:` URL. `approved_hosts` are the
/// hosts the user allowed for the document; the address and every redirect must be among them.
#[tauri::command]
pub async fn image_fetch_remote(url: String, approved_hosts: Vec<String>) -> AppResult<RemoteImage> {
    let f = remote::fetch(&url, &approved_hosts, remote::Policy { max_bytes: MAX_REMOTE_BYTES, allow_private: false }).await?;
    let data_url = format!("data:{};base64,{}", f.mime, base64::engine::general_purpose::STANDARD.encode(&f.bytes));
    Ok(RemoteImage { data_url, mime: f.mime.into(), bytes: f.bytes.len() })
}

/// Replaces what the `amark-img://` scheme may serve: the open folder and the open documents'
/// folders. Sent by the frontend whenever either changes; nothing accumulates.
#[tauri::command]
pub fn image_scope_set(scope: State<'_, serve::ImageScope>, folder: Option<String>, doc_dirs: Vec<String>) {
    scope.set(folder.map(PathBuf::from), doc_dirs.into_iter().map(PathBuf::from).collect());
}

#[tauri::command]
pub async fn pick_image_file(app: AppHandle) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let p = app.dialog().file().set_title("Choose an image").add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tiff", "avif"]).blocking_pick_file();
    Ok(p.and_then(|p| p.into_path().ok()).map(|p| p.display().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

    #[test]
    fn sniffs_by_content() {
        assert_eq!(sniff(PNG).unwrap().0, "png");
        assert_eq!(sniff(b"\xFF\xD8\xFF\xE0xxxx").unwrap().0, "jpg");
        assert_eq!(sniff(b"GIF89a....").unwrap().0, "gif");
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8 ").unwrap().0, "webp");
        assert_eq!(sniff(b"<?xml version=\"1.0\"?>\n<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap().0, "svg");
        assert_eq!(sniff(b"<svg width='1'/>").unwrap().0, "svg");
        assert!(sniff(b"<html><body>no</body></html>").is_none());
        assert!(sniff(b"plain text").is_none());
        assert!(sniff(b"").is_none());
    }

    #[test]
    fn folder_templates() {
        let doc = Path::new("/w/notes/My Doc.md");
        assert_eq!(folder_for("<docname>.assets/", doc, "2026-12-01"), PathBuf::from("/w/notes/My Doc.assets"));
        assert_eq!(folder_for("img/<date>", doc, "2026-12-01"), PathBuf::from("/w/notes/img/2026-12-01"));
        assert_eq!(folder_for("./", doc, "d"), PathBuf::from("/w/notes"));
        assert_eq!(folder_for("assets", doc, "d"), PathBuf::from("/w/notes/assets"));
        // Escapes fall back to the default.
        for bad in ["../x", "/etc", "~/x", "a/../../b", ""] {
            assert_eq!(folder_for(bad, doc, "d"), PathBuf::from("/w/notes/My Doc.assets"), "{bad}");
        }
    }

    #[test]
    fn links_are_relative_and_encoded() {
        let doc = Path::new("/w/notes/My Doc.md");
        assert_eq!(link_for(doc, Path::new("/w/notes/My Doc.assets/a b(1).png")).unwrap(), "My%20Doc.assets/a%20b%281%29.png");
        assert_eq!(link_for(doc, Path::new("/w/notes/x.png")).unwrap(), "x.png");
        assert!(link_for(doc, Path::new("/elsewhere/x.png")).is_none());
        assert_eq!(percent_decode("My%20Doc.assets/a%20b%281%29.png"), "My Doc.assets/a b(1).png");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz%4"), "%zz%4");
    }

    #[test]
    fn saves_unique_files_beside_the_document() {
        let t = tempfile::tempdir().unwrap();
        let doc = t.path().join("Doc.md");
        std::fs::write(&doc, "x").unwrap();
        let a = save_bytes(&doc, DEFAULT_TEMPLATE, PNG, Some("shot.png")).unwrap();
        let b = save_bytes(&doc, DEFAULT_TEMPLATE, PNG, Some("shot.png")).unwrap();
        assert_eq!(a.link, "Doc.assets/shot.png");
        assert_eq!(b.link, "Doc.assets/shot-2.png");
        assert!(Path::new(&a.path).is_file() && Path::new(&b.path).is_file());
        let c = save_bytes(&doc, DEFAULT_TEMPLATE, PNG, None).unwrap();
        assert!(c.link.starts_with("Doc.assets/image-") && c.link.ends_with(".png"));
        // Not an image / empty / escaping name.
        assert!(save_bytes(&doc, DEFAULT_TEMPLATE, b"hello", None).is_err());
        assert!(save_bytes(&doc, DEFAULT_TEMPLATE, b"", None).is_err());
        let d = save_bytes(&doc, DEFAULT_TEMPLATE, PNG, Some("../../evil")).unwrap();
        assert!(Path::new(&d.path).starts_with(std::fs::canonicalize(t.path()).unwrap().join("Doc.assets")));
    }

    #[test]
    fn hosts() {
        assert_eq!(url_host("https://Example.com:8443/a/b.png?x=1").as_deref(), Some("example.com"));
        assert_eq!(url_host("http://example.com").as_deref(), Some("example.com"));
        assert_eq!(url_host("HTTP://Example.com/x").as_deref(), Some("example.com"));
        assert!(url_host("ftp://example.com/x").is_none());
        assert!(url_host("https://user@example.com/x").is_none());
        assert!(url_host("/local/x.png").is_none());
    }

    #[test]
    fn a_symlinked_assets_folder_is_refused() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let doc = root.join("Doc.md");
        std::fs::write(&doc, "x").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("Doc.assets")).unwrap();
        let e = save_bytes(&doc, DEFAULT_TEMPLATE, PNG, Some("a")).unwrap_err().to_string();
        assert!(e.contains("symbolic link"), "{e}");
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0, "nothing was written through the link");
        // A symlink in the middle of a nested template is refused too, and so is a symlinked file name.
        std::fs::remove_file(root.join("Doc.assets")).unwrap();
        std::fs::create_dir(root.join("real")).unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("real/inner")).unwrap();
        assert!(save_bytes(&doc, "real/inner/x", PNG, Some("a")).is_err());
        let dir = safe_assets_dir(&doc, &root.join("Doc.assets")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("target.png"), dir.join("a.png")).unwrap();
        let (p, _f) = create_unique(&dir, "a", "png").unwrap();
        assert_eq!(p.file_name().unwrap(), "a-2.png", "an existing (even dangling) link name is skipped, never followed");
        assert!(!outside.path().join("target.png").exists());
        assert!(create_new_nofollow(&dir.join("a.png")).is_err());
    }

    #[test]
    fn a_symlinked_document_folder_still_works() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir(root.join("real")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
        let doc = root.join("alias/Doc.md");
        std::fs::write(&doc, "x").unwrap();
        let s = save_bytes(&doc, DEFAULT_TEMPLATE, PNG, Some("a")).unwrap();
        assert_eq!(s.link, "Doc.assets/a.png");
        assert!(root.join("real/Doc.assets/a.png").is_file());
    }
}
