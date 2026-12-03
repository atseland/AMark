//! The `amark-source://` URI scheme: how the source viewer shows the screenshot of a captured page,
//! `amark-source://localhost/<id>/shot.png`, read from `<app data>/sources/<id>/shot.png`.
//!
//! Only the app's own webview is answered. The request names a source id and nothing else: an id is
//! `src_` and 16 lowercase hex digits, so no request can name another file, and a symlink in place
//! of the folder or the picture is not followed. Only a PNG is ever sent.

use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

pub const SCHEME: &str = "amark-source";
const MAX_SHOT_BYTES: u64 = 50 * 1024 * 1024;
const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";

pub struct Served {
    pub status: u16,
    pub mime: &'static str,
    pub body: Vec<u8>,
}

fn refuse(status: u16) -> Served {
    Served { status, mime: "text/plain", body: Vec::new() }
}

/// `^src_[0-9a-f]{16}$`
fn valid_id(id: &str) -> bool {
    id.strip_prefix("src_").is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// The id a request path names. Exactly `/<id>/shot.png`, compared as sent: an id never needs
/// percent-encoding, so encoded paths are not decoded.
fn id_from_path(uri_path: &str) -> Option<&str> {
    uri_path.strip_prefix('/')?.strip_suffix("/shot.png").filter(|id| valid_id(id))
}

/// One request from the webview `label`. The scheme is registered for every webview of the app,
/// browser tabs included, so the asking webview is checked first.
pub fn respond_to(label: &str, data_dir: &Path, uri_path: &str) -> Served {
    if label != crate::MAIN_WINDOW {
        return refuse(403);
    }
    let Some(id) = id_from_path(uri_path) else { return refuse(404) };
    match read_shot(&data_dir.join("sources").join(id)) {
        Some(body) => Served { status: 200, mime: "image/png", body },
        None => refuse(404),
    }
}

fn read_shot(folder: &Path) -> Option<Vec<u8>> {
    if !std::fs::symlink_metadata(folder).ok()?.is_dir() {
        return None;
    }
    // O_NONBLOCK: opening a pipe under that name must not hang the main thread.
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(folder.join("shot.png")).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_SHOT_BYTES {
        return None;
    }
    let mut body = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_SHOT_BYTES + 1).read_to_end(&mut body).ok()?;
    (body.starts_with(PNG_MAGIC) && body.len() as u64 <= MAX_SHOT_BYTES).then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";
    const ID: &str = "src_0123456789abcdef";

    fn store(dir: &Path, id: &str, shot: &[u8]) {
        let folder = dir.join("sources").join(id);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("shot.png"), shot).unwrap();
    }

    fn status(dir: &Path, path: &str) -> u16 {
        let r = respond_to("main", dir, path);
        assert_eq!(r.status == 200, !r.body.is_empty(), "{path}");
        r.status
    }

    #[test]
    fn ids_are_strict() {
        for ok in [ID, "src_ffffffffffffffff", "src_0000000000000000"] {
            assert!(valid_id(ok), "{ok}");
        }
        for bad in [
            "", "src_", "src_0123456789abcde", "src_0123456789abcdef0", "src_0123456789ABCDEF", "src_0123456789abcdeg",
            "SRC_0123456789abcdef", "abc_0123456789abcdef", "src_0123456789abcde/", "src_..", " src_0123456789abcdef",
            "src_0123456789abcdef\n", "src_0123456789abcdé",
        ] {
            assert!(!valid_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn serves_the_screenshot_of_a_source_as_png() {
        let t = tempfile::tempdir().unwrap();
        store(t.path(), ID, PNG);
        let r = respond_to("main", t.path(), &format!("/{ID}/shot.png"));
        assert_eq!((r.status, r.mime, r.body.as_slice()), (200, "image/png", PNG));
    }

    #[test]
    fn only_the_apps_own_webview_is_served() {
        let t = tempfile::tempdir().unwrap();
        store(t.path(), ID, PNG);
        let path = format!("/{ID}/shot.png");
        assert_eq!(respond_to("main", t.path(), &path).status, 200);
        // A page in a browser tab (`browser-<n>`) must neither see a capture nor learn that it exists.
        for label in ["browser-1", "browser-12", "smoke-child", ""] {
            for p in [path.as_str(), "/src_ffffffffffffffff/shot.png", "/nonsense"] {
                let r = respond_to(label, t.path(), p);
                assert_eq!((r.status, r.body.len()), (403, 0), "{label} {p}");
            }
        }
    }

    /// The scheme and the store agree on where a screenshot lives.
    #[test]
    fn serves_what_the_source_store_wrote() {
        use crate::sources::{CapturedBy, NewCapture, Store};
        let t = tempfile::tempdir().unwrap();
        let source = Store::at(t.path())
            .add(NewCapture { url: "https://x.test/".into(), final_url: "https://x.test/".into(), title: "t".into(), site: "https://x.test".into(), captured_by: CapturedBy::User, text: "text".into(), screenshot: Some(PNG.to_vec()), viewport: None })
            .unwrap();
        let r = respond_to("main", t.path(), &format!("/{}/shot.png", source.id));
        assert_eq!((r.status, r.body.as_slice()), (200, PNG));
    }

    #[test]
    fn a_request_names_nothing_but_a_screenshot() {
        let t = tempfile::tempdir().unwrap();
        store(t.path(), ID, PNG);
        std::fs::write(t.path().join("sources").join(ID).join("text.txt"), "secret").unwrap();
        std::fs::write(t.path().join("sources").join(ID).join("meta.json"), "{}").unwrap();
        std::fs::write(t.path().join("shot.png"), PNG).unwrap();
        for path in [
            String::new(),
            "/".into(),
            format!("/{ID}"),
            format!("/{ID}/"),
            format!("{ID}/shot.png"),
            format!("//{ID}/shot.png"),
            format!("/{ID}//shot.png"),
            format!("/{ID}/text.txt"),
            format!("/{ID}/meta.json"),
            format!("/{ID}/shot.png/"),
            format!("/{ID}/../{ID}/shot.png"),
            format!("/{ID}/%2E%2E/{ID}/shot.png"),
            format!("/{ID}%2Fshot.png"),
            "/../shot.png".into(),
            "/%2E%2E/shot.png".into(),
            "/src_ffffffffffffffff/shot.png".into(),
        ] {
            assert_eq!(status(t.path(), &path), 404, "{path:?}");
        }
    }

    #[test]
    fn links_and_files_that_are_no_png_are_not_served() {
        let t = tempfile::tempdir().unwrap();
        let sources = t.path().join("sources");
        std::fs::create_dir_all(&sources).unwrap();
        std::fs::write(t.path().join("outside.png"), PNG).unwrap();
        // The picture is a link.
        let a = "src_aaaaaaaaaaaaaaaa";
        std::fs::create_dir(sources.join(a)).unwrap();
        std::os::unix::fs::symlink(t.path().join("outside.png"), sources.join(a).join("shot.png")).unwrap();
        // The folder is a link.
        let b = "src_bbbbbbbbbbbbbbbb";
        std::fs::create_dir(t.path().join("elsewhere")).unwrap();
        std::fs::write(t.path().join("elsewhere/shot.png"), PNG).unwrap();
        std::os::unix::fs::symlink(t.path().join("elsewhere"), sources.join(b)).unwrap();
        // Not a picture, a folder, a pipe.
        let c = "src_cccccccccccccccc";
        store(t.path(), c, b"<svg xmlns='http://www.w3.org/2000/svg'/>");
        let d = "src_dddddddddddddddd";
        std::fs::create_dir_all(sources.join(d).join("shot.png")).unwrap();
        let e = "src_eeeeeeeeeeeeeeee";
        std::fs::create_dir(sources.join(e)).unwrap();
        assert!(std::process::Command::new("mkfifo").arg(sources.join(e).join("shot.png")).status().unwrap().success());
        for id in [a, b, c, d, e] {
            assert_eq!(status(t.path(), &format!("/{id}/shot.png")), 404, "{id}");
        }
    }
}
