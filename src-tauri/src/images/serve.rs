//! The `amark-img://` URI scheme: how the Formatted view shows local images.
//!
//! The frontend keeps [`ImageScope`] current (`image_scope_set`: the open folder and the folders of
//! the open documents, replaced as a whole, so closing a folder or a document revokes access
//! immediately). Each request is answered only when the requested file
//!  * is inside one of those folders after `canonicalize` (symlinks resolved, `..` gone),
//!  * is a regular file of at most [`MAX_SERVED_BYTES`], and
//!  * starts with image magic bytes (never a header or a file name): other files are never served.
//!
//! A folder that is `/` or the home folder only covers the files directly in it.

use std::path::{Path, PathBuf};
use crate::sync::LockExt;
use std::sync::Mutex;

pub const SCHEME: &str = "amark-img";
const MAX_SERVED_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Default, Clone)]
struct Inner {
    folder: Option<PathBuf>,
    docs: Vec<PathBuf>,
}

#[derive(Default)]
pub struct ImageScope(Mutex<Inner>);

impl ImageScope {
    pub fn set(&self, folder: Option<PathBuf>, docs: Vec<PathBuf>) {
        *self.0.lock_safe() = Inner { folder, docs };
    }

    /// Is the canonical file path covered by the current scope?
    pub fn allows(&self, canonical_file: &Path, home: Option<&Path>) -> bool {
        let inner = self.0.lock_safe().clone();
        inner.folder.iter().chain(inner.docs.iter()).any(|root| {
            let Ok(root) = std::fs::canonicalize(root) else { return false };
            let broad = root.parent().is_none() || home == Some(root.as_path());
            if broad {
                canonical_file.parent() == Some(root.as_path())
            } else {
                canonical_file.starts_with(&root)
            }
        })
    }
}

fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    out
}

/// The file path a request URI path names: `convertFileSrc` encodes the whole path as one segment
/// (`/%2FUsers%2Fme%2Fa.png`); a plain `/Users/me/a.png` works as well.
pub fn path_from_uri(uri_path: &str) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let raw = percent_decode(uri_path);
    let raw = if raw.starts_with(b"//") { raw[1..].to_vec() } else { raw };
    if raw.first() != Some(&b'/') || raw.contains(&0) {
        return None;
    }
    Some(PathBuf::from(std::ffi::OsString::from_vec(raw)))
}

pub struct Served {
    pub status: u16,
    pub mime: &'static str,
    pub body: Vec<u8>,
}

fn refuse(status: u16) -> Served {
    Served { status, mime: "text/plain", body: Vec::new() }
}

/// One request from the webview `label`. The scheme is registered for every webview of the app,
/// browser tabs included, so the asking webview is checked first: only the app's own page gets files.
pub fn respond_to(label: &str, scope: &ImageScope, home: Option<&Path>, uri_path: &str) -> Served {
    if label != crate::MAIN_WINDOW {
        return refuse(403);
    }
    respond(scope, home, uri_path)
}

/// Decides and reads one request.
pub fn respond(scope: &ImageScope, home: Option<&Path>, uri_path: &str) -> Served {
    use std::io::Read;
    let Some(path) = path_from_uri(uri_path) else { return refuse(400) };
    let Ok(canon) = std::fs::canonicalize(&path) else { return refuse(404) };
    if !scope.allows(&canon, home) {
        return refuse(403);
    }
    let Ok(file) = std::fs::File::open(&canon) else { return refuse(404) };
    let Ok(meta) = file.metadata() else { return refuse(404) };
    if !meta.is_file() || meta.len() > MAX_SERVED_BYTES {
        return refuse(403);
    }
    let mut body = Vec::with_capacity(meta.len() as usize);
    if file.take(MAX_SERVED_BYTES + 1).read_to_end(&mut body).is_err() {
        return refuse(500);
    }
    match super::sniff(&body) {
        Some((_, mime)) => Served { status: 200, mime, body },
        None => refuse(403),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

    #[test]
    fn decodes_request_paths() {
        assert_eq!(path_from_uri("/%2FUsers%2Fme%2Fa%20b.png").unwrap(), PathBuf::from("/Users/me/a b.png"));
        assert_eq!(path_from_uri("/Users/me/a.png").unwrap(), PathBuf::from("/Users/me/a.png"));
        assert!(path_from_uri("/relative%2Fx").is_some());
        assert!(path_from_uri("").is_none());
        assert!(path_from_uri("/%2FUsers%00x").is_none());
    }

    #[test]
    fn only_the_apps_own_webview_is_served() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::write(root.join("a.png"), PNG).unwrap();
        let scope = ImageScope::default();
        scope.set(Some(root.clone()), vec![]);
        let uri = format!("/{}", root.join("a.png").display().to_string().replace('/', "%2F"));
        assert_eq!(respond_to("main", &scope, None, &uri).status, 200);
        // A page in a browser tab (`browser-<n>`) asking for the same file gets nothing.
        for label in ["browser-1", "browser-12", "smoke-child", ""] {
            let r = respond_to(label, &scope, None, &uri);
            assert_eq!((r.status, r.body.len()), (403, 0), "{label}");
        }
    }

    #[test]
    fn serves_only_current_scope_and_only_images() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(root.join("ws/sub")).unwrap();
        std::fs::create_dir_all(root.join("other")).unwrap();
        std::fs::write(root.join("ws/sub/a.png"), PNG).unwrap();
        std::fs::write(root.join("ws/secret.txt"), "top secret").unwrap();
        std::fs::write(root.join("other/b.png"), PNG).unwrap();
        std::os::unix::fs::symlink(root.join("other/b.png"), root.join("ws/link.png")).unwrap();
        std::os::unix::fs::symlink("/etc/hosts", root.join("ws/hosts.png")).unwrap();
        let req = |p: &Path| format!("/{}", p.display().to_string().replace('/', "%2F"));
        let scope = ImageScope::default();

        // Nothing is allowed before the frontend says so.
        assert_eq!(respond(&scope, None, &req(&root.join("ws/sub/a.png"))).status, 403);

        scope.set(Some(root.join("ws")), vec![]);
        let ok = respond(&scope, None, &req(&root.join("ws/sub/a.png")));
        assert_eq!((ok.status, ok.mime, ok.body.len()), (200, "image/png", PNG.len()));
        assert_eq!(respond(&scope, None, &req(&root.join("ws/secret.txt"))).status, 403, "not an image");
        assert_eq!(respond(&scope, None, &req(&root.join("other/b.png"))).status, 403, "outside the folder");
        assert_eq!(respond(&scope, None, &req(&root.join("ws/link.png"))).status, 403, "a symlink out of the folder is judged by its target");
        assert_eq!(respond(&scope, None, &req(&root.join("ws/hosts.png"))).status, 403);
        assert_eq!(respond(&scope, None, &req(&root.join("ws/../other/b.png"))).status, 403, "dot segments");
        assert_eq!(respond(&scope, None, &req(&root.join("ws/missing.png"))).status, 404);

        // A document folder adds its own folder; replacing the scope revokes everything before it.
        scope.set(None, vec![root.join("other")]);
        assert_eq!(respond(&scope, None, &req(&root.join("other/b.png"))).status, 200);
        assert_eq!(respond(&scope, None, &req(&root.join("ws/sub/a.png"))).status, 403, "closed folder no longer served");
        scope.set(None, vec![]);
        assert_eq!(respond(&scope, None, &req(&root.join("other/b.png"))).status, 403);
    }

    #[test]
    fn broad_roots_cover_only_their_direct_files() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(root.join("deep")).unwrap();
        std::fs::write(root.join("top.png"), PNG).unwrap();
        std::fs::write(root.join("deep/x.png"), PNG).unwrap();
        let scope = ImageScope::default();
        scope.set(Some(root.clone()), vec![]);
        assert!(scope.allows(&root.join("deep/x.png"), None), "normal folder: recursive");
        assert!(scope.allows(&root.join("deep/x.png"), Some(&root.join("elsewhere"))));
        assert!(!scope.allows(&root.join("deep/x.png"), Some(&root)), "home: direct children only");
        assert!(scope.allows(&root.join("top.png"), Some(&root)));
    }
}
