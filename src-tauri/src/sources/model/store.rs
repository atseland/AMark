//! Captured pages in AMark's app data, one folder per source:
//!
//! ```text
//! sources/<id>/meta.json     the source as the app shows it (+ the size of the view it was read in)
//! sources/<id>/text.txt      the page's readable text, as the agent reads it
//! sources/<id>/shot.png      a screenshot of the view (when one could be taken)
//! sources/<id>/quotes.json   quotes that were found in the text (what a re-check looks for)
//! sources/<id>/check.json    the latest re-check
//! ```
//!
//! A captured page may hold anything the user's browser showed, signed-in pages included: folders
//! are 0700, files 0600, written atomically; nothing is ever put in a repository or an export.
//! The id is derived from the final address and the text, so capturing the same page twice gives
//! the same source. `meta.json` is written last: a folder without it is not a source.

use super::check::RecheckResult;
use super::citations::valid_source_id;
use super::quote::{self, QuoteCheck};
use crate::fsutil::{sha256_hex, write_private_atomic};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Longest page text that is stored (bytes); a longer one is cut.
pub const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
/// Largest screenshot that is stored.
pub const MAX_SHOT_BYTES: usize = 24 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 500;
const MAX_URL_BYTES: usize = 16 * 1024;
/// Verified quotes remembered per source (the oldest go first).
const MAX_QUOTES: usize = 100;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CapturedBy {
    Agent,
    User,
}

/// A captured page (`Source` in `src/features/sources/ipc.ts`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Source {
    /// `src_` + 16 hex.
    pub id: String,
    pub url: String,
    pub final_url: String,
    pub title: String,
    /// Scheme + host (+ port), as the per-site read grant names sites.
    pub site: String,
    /// RFC 3339.
    pub captured_at: String,
    pub captured_by: CapturedBy,
    pub text_sha256: String,
    /// Length of the text in UTF-16 code units.
    pub text_len: u64,
    pub has_screenshot: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Meta {
    #[serde(flatten)]
    source: Source,
    /// Width and height of the view the text was read in: a re-check uses the same, so that a
    /// page with a responsive layout reads the same.
    #[serde(default)]
    viewport: Option<(u32, u32)>,
}

pub struct NewCapture {
    pub url: String,
    pub final_url: String,
    pub title: String,
    pub site: String,
    pub captured_by: CapturedBy,
    pub text: String,
    pub screenshot: Option<Vec<u8>>,
    pub viewport: Option<(u32, u32)>,
}

/// The id of a capture: the same address and text are the same source.
pub fn source_id(final_url: &str, text: &str) -> String {
    format!("src_{}", &sha256_hex(format!("{final_url}\n{text}").as_bytes())[..16])
}

fn cut_at_boundary(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// One line without control characters.
fn clean_line(s: &str, max_chars: usize) -> String {
    let one: String = s.chars().map(|c| if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') { ' ' } else { c }).collect();
    one.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max_chars).collect()
}

#[derive(Clone, Debug)]
pub struct Store {
    dir: PathBuf,
}

impl Store {
    /// The store inside AMark's app data folder `data_dir`.
    pub fn at(data_dir: &Path) -> Store {
        Store { dir: data_dir.join("sources") }
    }

    pub fn default_store() -> Store {
        Store::at(&crate::guard::data_dir())
    }

    /// The folder of a source; `None` for anything that is not an id (nothing else becomes a path).
    fn folder(&self, id: &str) -> Option<PathBuf> {
        valid_source_id(id).then(|| self.dir.join(id))
    }

    fn meta(&self, id: &str) -> Option<Meta> {
        let bytes = std::fs::read(self.folder(id)?.join("meta.json")).ok()?;
        let m: Meta = serde_json::from_slice(&bytes).ok()?;
        (m.source.id == id).then_some(m)
    }

    pub fn get(&self, id: &str) -> Option<Source> {
        self.meta(id).map(|m| m.source)
    }

    pub fn viewport(&self, id: &str) -> Option<(u32, u32)> {
        self.meta(id)?.viewport
    }

    /// The captured text; `None` when the source is unknown or its text is not what was captured.
    pub fn text(&self, id: &str) -> Option<String> {
        let source = self.get(id)?;
        let text = String::from_utf8(std::fs::read(self.folder(id)?.join("text.txt")).ok()?).ok()?;
        (sha256_hex(text.as_bytes()) == source.text_sha256).then_some(text)
    }

    /// The screenshot (PNG), if the source has one.
    pub fn screenshot(&self, id: &str) -> Option<Vec<u8>> {
        if !self.get(id)?.has_screenshot {
            return None;
        }
        std::fs::read(self.folder(id)?.join("shot.png")).ok()
    }

    /// Stores a capture. A capture of the same address and text as one already stored gives that
    /// source back (adding the screenshot if it had none).
    pub fn add(&self, c: NewCapture) -> std::io::Result<Source> {
        let invalid = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidInput, m.to_owned());
        if c.final_url.len() > MAX_URL_BYTES || c.url.len() > MAX_URL_BYTES {
            return Err(invalid("the page's address is too long to store"));
        }
        let text = cut_at_boundary(&c.text, MAX_TEXT_BYTES);
        let id = source_id(&c.final_url, text);
        let folder = self.folder(&id).ok_or_else(|| invalid("bad source id"))?;
        let shot = c.screenshot.filter(|s| !s.is_empty() && s.len() <= MAX_SHOT_BYTES);
        if let (Some(mut old), true) = (self.meta(&id), self.text(&id).is_some()) {
            if let (false, Some(png)) = (old.source.has_screenshot, &shot) {
                write_private_atomic(&folder.join("shot.png"), png)?;
                old.source.has_screenshot = true;
                write_private_atomic(&folder.join("meta.json"), &serde_json::to_vec_pretty(&old)?)?;
            }
            return Ok(old.source);
        }
        let source = Source {
            id,
            url: c.url,
            final_url: c.final_url,
            title: clean_line(&c.title, MAX_TITLE_CHARS),
            site: c.site,
            captured_at: chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
            captured_by: c.captured_by,
            text_sha256: sha256_hex(text.as_bytes()),
            text_len: text.encode_utf16().count() as u64,
            has_screenshot: shot.is_some(),
        };
        write_private_atomic(&folder.join("text.txt"), text.as_bytes())?;
        if let Some(png) = &shot {
            write_private_atomic(&folder.join("shot.png"), png)?;
        }
        let meta = Meta { source: source.clone(), viewport: c.viewport };
        write_private_atomic(&folder.join("meta.json"), &serde_json::to_vec_pretty(&meta)?)?;
        Ok(source)
    }

    /// The sources named by `ids` (those that exist, in that order), or all of them, newest first.
    pub fn list(&self, ids: Option<&[String]>) -> Vec<Source> {
        if let Some(ids) = ids {
            let mut seen = std::collections::HashSet::new();
            return ids.iter().filter(|i| seen.insert(i.as_str())).filter_map(|i| self.get(i)).collect();
        }
        let mut all: Vec<Source> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().to_str().and_then(|id| self.get(id)))
            .collect();
        all.sort_by(|a, b| b.captured_at.cmp(&a.captured_at).then_with(|| a.id.cmp(&b.id)));
        all
    }

    /// Deletes a source with everything stored about it. `Ok(false)`: there was none.
    pub fn delete(&self, id: &str) -> std::io::Result<bool> {
        let Some(folder) = self.folder(id) else { return Ok(false) };
        match std::fs::symlink_metadata(&folder) {
            Ok(m) if m.is_dir() => {
                // First the meta file: a half deleted folder must not read as a source.
                let _ = std::fs::remove_file(folder.join("meta.json"));
                std::fs::remove_dir_all(&folder).map(|()| true)
            }
            Ok(_) => std::fs::remove_file(&folder).map(|()| true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// The quotes that have been found in this source's text.
    pub fn quotes(&self, id: &str) -> Vec<String> {
        let Some(folder) = self.folder(id) else { return vec![] };
        std::fs::read(folder.join("quotes.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn remember_quote(&self, id: &str, quote: &str) {
        static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one = WRITING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut all = self.quotes(id);
        if all.iter().any(|q| q == quote) {
            return;
        }
        all.push(quote.to_owned());
        let drop = all.len().saturating_sub(MAX_QUOTES);
        all.drain(..drop);
        if let (Some(folder), Ok(bytes)) = (self.folder(id), serde_json::to_vec(&all)) {
            // Only a help for later re-checks: failing to write it fails nothing.
            let _ = write_private_atomic(&folder.join("quotes.json"), &bytes);
        }
    }

    /// Is `quote` in the captured text? `None`: there is no such source. A quote that is found is
    /// remembered, so that a re-check of the source can look for it.
    pub fn check_quote(&self, id: &str, quote: &str) -> Option<QuoteCheck> {
        let result = quote::check_quote(&self.text(id)?, quote);
        if result.found() {
            self.remember_quote(id, quote);
        }
        Some(result)
    }

    /// The latest re-check of a source.
    pub fn last_check(&self, id: &str) -> Option<RecheckResult> {
        self.get(id)?;
        serde_json::from_slice(&std::fs::read(self.folder(id)?.join("check.json")).ok()?).ok()
    }

    /// Remembers `r` as the latest re-check of its source (nothing for a source that is gone).
    pub fn set_last_check(&self, r: &RecheckResult) -> std::io::Result<()> {
        match self.folder(&r.source_id).filter(|_| self.get(&r.source_id).is_some()) {
            Some(folder) => write_private_atomic(&folder.join("check.json"), &serde_json::to_vec_pretty(r)?),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use super::super::check::RecheckStatus;
    use super::super::quote::QuoteStatus;
    use std::os::unix::fs::PermissionsExt;

    pub fn capture(url: &str, text: &str) -> NewCapture {
        NewCapture {
            url: url.into(),
            final_url: url.into(),
            title: "A\npage\t title ".into(),
            site: "https://example.org".into(),
            captured_by: CapturedBy::User,
            text: text.into(),
            screenshot: Some(b"\x89PNG fake".to_vec()),
            viewport: Some((800, 600)),
        }
    }

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_capture_is_stored_privately_and_read_back() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let src = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019. \u{1F680}")).unwrap();
        assert!(valid_source_id(&src.id), "{}", src.id);
        assert_eq!(src.id, format!("src_{}", &sha256_hex("https://example.org/a\nVersion 1.0 shipped in March 2019. \u{1F680}".as_bytes())[..16]));
        assert_eq!((src.title.as_str(), src.has_screenshot, src.text_len), ("A page title", true, 37));
        assert_eq!(s.get(&src.id).unwrap(), src);
        assert_eq!(s.text(&src.id).unwrap(), "Version 1.0 shipped in March 2019. \u{1F680}");
        assert_eq!(s.screenshot(&src.id).unwrap(), b"\x89PNG fake");
        assert_eq!(s.viewport(&src.id), Some((800, 600)));
        let folder = d.path().join("sources").join(&src.id);
        assert_eq!((mode(&d.path().join("sources")), mode(&folder)), (0o700, 0o700));
        for f in ["meta.json", "text.txt", "shot.png"] {
            assert_eq!(mode(&folder.join(f)), 0o600, "{f}");
        }
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 3, "no temp file stays");
        let json: serde_json::Value = serde_json::from_slice(&std::fs::read(folder.join("meta.json")).unwrap()).unwrap();
        assert_eq!((json["captured_by"].as_str(), json["id"].as_str()), (Some("user"), Some(src.id.as_str())));
    }

    #[test]
    fn the_same_page_is_the_same_source() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let mut first = capture("https://example.org/a", "the same text");
        first.screenshot = None;
        let a = s.add(first).unwrap();
        assert!(!a.has_screenshot && s.screenshot(&a.id).is_none());
        let mut again = capture("https://example.org/a", "the same text");
        again.captured_by = CapturedBy::Agent;
        again.title = "Another".into();
        let b = s.add(again).unwrap();
        assert_eq!((b.id.as_str(), b.captured_at.as_str(), b.captured_by), (a.id.as_str(), a.captured_at.as_str(), CapturedBy::User), "the first capture stays");
        assert!(b.has_screenshot, "the screenshot it lacked is added");
        assert_ne!(s.add(capture("https://example.org/b", "the same text")).unwrap().id, a.id);
        assert_ne!(s.add(capture("https://example.org/a", "other text")).unwrap().id, a.id);
        assert_eq!(s.list(None).len(), 3);
    }

    #[test]
    fn list_get_and_delete() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        assert!(s.list(None).is_empty());
        let a = s.add(capture("https://example.org/a", "first text")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let b = s.add(capture("https://example.org/b", "second text")).unwrap();
        assert_eq!(s.list(None).iter().map(|x| x.id.clone()).collect::<Vec<_>>(), vec![b.id.clone(), a.id.clone()], "newest first");
        let ids = vec![a.id.clone(), "src_0000000000000000".to_owned(), b.id.clone(), a.id.clone()];
        assert_eq!(s.list(Some(&ids)).iter().map(|x| x.id.clone()).collect::<Vec<_>>(), vec![a.id.clone(), b.id.clone()]);
        assert!(s.delete(&a.id).unwrap());
        assert!(!s.delete(&a.id).unwrap());
        assert!(s.get(&a.id).is_none() && s.text(&a.id).is_none() && s.last_check(&a.id).is_none());
        assert_eq!(s.list(None).len(), 1);
    }

    #[test]
    fn nothing_but_an_id_becomes_a_path() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        std::fs::write(d.path().join("keep"), "x").unwrap();
        std::fs::create_dir_all(d.path().join("sources")).unwrap();
        for bad in ["..", ".", "", "../keep", "src_../..", "/etc/passwd", "src_0000000000000000/../.."] {
            assert!(s.get(bad).is_none() && s.text(bad).is_none() && !s.delete(bad).unwrap(), "{bad}");
        }
        assert!(d.path().join("keep").exists());
        // A link in the place of a source is removed, not followed.
        let target = d.path().join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("precious"), "x").unwrap();
        std::os::unix::fs::symlink(&target, d.path().join("sources/src_1111111111111111")).unwrap();
        assert!(s.delete("src_1111111111111111").unwrap());
        assert!(target.join("precious").exists());
    }

    #[test]
    fn text_that_was_changed_on_disk_is_not_the_capture() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let a = s.add(capture("https://example.org/a", "what the page said")).unwrap();
        std::fs::write(d.path().join("sources").join(&a.id).join("text.txt"), "what someone wrote later").unwrap();
        assert!(s.text(&a.id).is_none());
        assert!(s.check_quote(&a.id, "what someone wrote").is_none());
        // Capturing the page again repairs it.
        s.add(capture("https://example.org/a", "what the page said")).unwrap();
        assert_eq!(s.text(&a.id).unwrap(), "what the page said");
    }

    #[test]
    fn found_quotes_and_the_last_check_are_remembered() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let a = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019.")).unwrap();
        assert_eq!(s.check_quote(&a.id, "shipped in March").unwrap().status, QuoteStatus::Found);
        assert_eq!(s.check_quote(&a.id, "shipped in March").unwrap().status, QuoteStatus::Found);
        assert_eq!(s.check_quote(&a.id, "shipped in April").unwrap().status, QuoteStatus::Missing);
        assert_eq!(s.quotes(&a.id), vec!["shipped in March".to_owned()]);
        assert!(s.check_quote("src_0000000000000000", "anything at all").is_none());
        assert!(s.last_check(&a.id).is_none());
        let r = RecheckResult { source_id: a.id.clone(), status: RecheckStatus::Gone, new_source_id: None, checked_at: "2026-12-02T00:00:00Z".into(), detail: Some("HTTP 404".into()), ..Default::default() };
        s.set_last_check(&r).unwrap();
        assert_eq!(s.last_check(&a.id), Some(r.clone()));
        s.set_last_check(&RecheckResult { source_id: "src_0000000000000000".into(), ..r }).unwrap();
        assert!(!d.path().join("sources/src_0000000000000000").exists(), "nothing is written for an unknown source");
    }

    #[test]
    fn a_very_long_page_is_cut_on_a_character_boundary() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let text = "\u{E9}".repeat(MAX_TEXT_BYTES);
        let a = s.add(capture("https://example.org/long", &text)).unwrap();
        assert_eq!(s.text(&a.id).unwrap().len(), MAX_TEXT_BYTES);
    }
}
