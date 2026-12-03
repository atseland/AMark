//! File watcher for open documents (M3a, hardened in M6). Watches the parent directories (atomic
//! saves replace the file, which a per-file watch would lose), debounces, ignores AMark's own
//! writes by content hash and emits `amark://file-changed {path, kind, content?, to?}` to the
//! frontend, which merges.
//!
//! Robustness (M6):
//! * a burst of writes is batched for at most `MAX_BATCH`, so a file written continuously is still
//!   reported (the debounce alone would wait for silence);
//! * a file that seems removed is looked at again after `REMOVE_GRACE` (delete + recreate, "save by
//!   rename" editors that move the old file away first): only a file still gone counts as removed;
//! * a removed file that now sits under another (unwatched, Markdown) name in the same folder was
//!   renamed outside AMark: its history is carried (`history::carry_outside_move`) and the frontend
//!   gets `renamed` with `to`. The evidence is the file's identity (device + inode, which a rename
//!   keeps and AMark learns when the editor opens the file and after each of its own saves), plus
//!   the same content when AMark knows it. An identical copy that was there before (a template) is
//!   not a rename: the deleted file is reported as removed and both histories stay where they are.
//!   A file with more than one name (hard links) is never followed by identity;
//! * subscriptions that failed (folder missing, watcher limit) are retried on the next update, and
//!   the worker thread restarts after a panic.

use crate::error::AppResult;
use crate::sync::LockExt;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const DEBOUNCE: Duration = Duration::from_millis(180);
const MAX_BATCH: Duration = Duration::from_millis(1000);
const REMOVE_GRACE: Duration = Duration::from_millis(350);
/// Folder entries looked at when searching for a renamed file.
const RENAME_SCAN_LIMIT: usize = 2000;
/// Files larger than this are not read by the watcher (the editor refuses them too).
pub const MAX_WATCHED_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct FileChange {
    pub path: String,
    /// `modified` (content included), `removed` (deleted or moved away) or `renamed` (moved to `to`
    /// outside AMark, with its history).
    pub kind: &'static str,
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}

/// What AMark last knew to be on disk: content hash and length (`None`: the file is gone).
type Seen = Option<(u64, u64)>;

/// Which file a path was: device, inode and number of names (hard links).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Ident {
    dev: u64,
    ino: u64,
    nlink: u64,
}

fn ident_of(p: &Path) -> Option<Ident> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(p).ok().filter(|m| m.is_file())?;
    Some(Ident { dev: m.dev(), ino: m.ino(), nlink: m.nlink() })
}

/// Read notes kept for files that are not watched yet (the editor reads a file, then watches it).
const OPENED_LIMIT: usize = 128;

#[derive(Default)]
struct Inner {
    watcher: Option<RecommendedWatcher>,
    /// Watched file (as given by the frontend) keyed by its canonical location.
    files: HashMap<PathBuf, String>,
    /// Folders with a working subscription.
    dirs: HashSet<PathBuf>,
    /// Hash of the last content known to be on disk (our writes and what we emitted).
    seen: HashMap<String, Seen>,
    /// Identity of each watched file when it was last looked at.
    ident: HashMap<String, Ident>,
    /// What the editor read (content and identity) for files it is about to watch.
    opened: HashMap<String, (Seen, Option<Ident>)>,
}

pub struct WatchState {
    inner: Mutex<Inner>,
    tx: Mutex<Option<Sender<PathBuf>>>,
}

pub fn hash_str(s: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

fn fingerprint(s: &str) -> Seen {
    Some((hash_str(s), s.len() as u64))
}

fn canonical_key(p: &Path) -> PathBuf {
    let name = p.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    match p.parent().and_then(|d| d.canonicalize().ok()) {
        Some(d) => d.join(name),
        None => p.to_path_buf(),
    }
}

fn is_markdown(p: &Path) -> bool {
    crate::history::is_markdown(p)
}

impl WatchState {
    pub fn new() -> Self {
        WatchState { inner: Mutex::new(Inner::default()), tx: Mutex::new(None) }
    }

    /// Records content AMark itself is about to write (called before the write).
    pub fn note_write(&self, path: &str, content: &str) {
        self.inner.lock_safe().seen.insert(path.to_string(), fingerprint(content));
    }

    /// The editor read `content` from `path` (`read_file`). When the path is then watched, this is
    /// the revision the watcher compares with and the identity a rename keeps. A path that is
    /// already watched is not touched: a read for another purpose must not hide an outside change.
    pub fn note_read(&self, path: &str, content: &str) {
        let id = ident_of(Path::new(path));
        let mut g = self.inner.lock_safe();
        if g.files.values().any(|p| p == path) {
            return;
        }
        if g.opened.len() >= OPENED_LIMIT {
            g.opened.clear();
        }
        g.opened.insert(path.to_string(), (fingerprint(content), id));
    }

    /// AMark has written `path` (an atomic save gives it a new inode): remember its identity now.
    pub fn note_written(&self, path: &str) {
        let id = ident_of(Path::new(path));
        let mut g = self.inner.lock_safe();
        if g.files.values().any(|p| p == path) {
            match id {
                Some(id) => g.ident.insert(path.to_string(), id),
                None => g.ident.remove(path),
            };
        }
    }

    /// AMark's write did not happen after all: forget what `note_write` recorded, so the next event
    /// compares with the real disk content again.
    pub fn forget_write(&self, path: &str) {
        self.inner.lock_safe().seen.remove(path);
    }

    /// (watched files, watched folders), for diagnostics.
    pub fn counts(&self) -> (usize, usize) {
        let g = self.inner.lock_safe();
        (g.files.len(), g.dirs.len())
    }

    /// Replace the watched set.
    pub fn set_paths(&self, paths: &[String]) -> AppResult<()> {
        let tx = self.tx.lock_safe().clone();
        let mut g = self.inner.lock_safe();
        let mut files = HashMap::new();
        for p in paths {
            files.insert(canonical_key(Path::new(p)), p.clone());
        }
        let dirs: HashSet<PathBuf> = files.keys().filter_map(|f| f.parent().map(Path::to_path_buf)).collect();
        if let (Some(tx), true) = (tx, g.watcher.is_none() && !dirs.is_empty()) {
            match notify::recommended_watcher(move |res: notify::Result<notify::Event>| match res {
                Ok(ev) => {
                    for p in ev.paths {
                        let _ = tx.send(p);
                    }
                }
                Err(e) => crate::diag::warn(&format!("file watcher error: {e}")),
            }) {
                Ok(w) => g.watcher = Some(w),
                Err(e) => crate::diag::error(&format!("could not start the file watcher: {e}")),
            }
        }
        let old_dirs = std::mem::take(&mut g.dirs);
        let mut ok_dirs = HashSet::new();
        if let Some(w) = g.watcher.as_mut() {
            for d in old_dirs.difference(&dirs) {
                let _ = w.unwatch(d);
            }
            for d in &dirs {
                if old_dirs.contains(d) {
                    ok_dirs.insert(d.clone());
                    continue;
                }
                match w.watch(d, RecursiveMode::NonRecursive) {
                    Ok(()) => {
                        ok_dirs.insert(d.clone());
                    }
                    // Not remembered as watched: the next update tries again.
                    Err(e) => crate::diag::warn(&format!("could not watch a folder: {e}")),
                }
            }
        }
        g.dirs = ok_dirs;
        g.seen.retain(|k, _| paths.contains(k));
        g.ident.retain(|k, _| paths.contains(k));
        // Newly watched files start from what the editor opened (its read note), else from the disk
        // now; either way the watcher knows the file's identity, so a rename before the first save
        // is recognised.
        let new: Vec<String> = files.values().filter(|p| !g.files.values().any(|o| o == *p)).cloned().collect();
        for p in new {
            let (seen, id) = match g.opened.remove(&p) {
                Some((seen, id)) => (seen, id),
                None => match read_small(Path::new(&p)) {
                    Read::Text(c) => (fingerprint(&c), ident_of(Path::new(&p))),
                    _ => (None, None),
                },
            };
            if !g.seen.contains_key(&p) && seen.is_some() {
                g.seen.insert(p.clone(), seen);
            }
            if let Some(id) = id.or_else(|| ident_of(Path::new(&p))) {
                g.ident.entry(p).or_insert(id);
            }
        }
        g.files = files;
        Ok(())
    }

    /// Turns raw fs event paths into frontend events (called after the debounce). Files that look
    /// removed are returned in `gone` for a second look (see `confirm_gone`).
    fn resolve(&self, raw: &HashSet<PathBuf>) -> (Vec<FileChange>, Vec<String>) {
        let mut g = self.inner.lock_safe();
        let mut out = Vec::new();
        let mut gone = Vec::new();
        let mut targets: Vec<(PathBuf, String)> = Vec::new();
        for p in raw {
            let key = canonical_key(p);
            if let Some(orig) = g.files.get(&key) {
                if !targets.iter().any(|(_, o)| o == orig) {
                    targets.push((key, orig.clone()));
                }
                continue;
            }
            // Another name in a watched file's folder changed (perhaps a hard link to it appeared):
            // keep its identity current, link count included.
            let refresh: Vec<String> = g.files.iter().filter(|(f, _)| f.parent() == key.parent()).map(|(_, o)| o.clone()).collect();
            for orig in refresh {
                if let Some(id) = ident_of(Path::new(&orig)) {
                    g.ident.insert(orig, id);
                }
            }
            // FSEvents may coalesce changes into an event for the directory itself: re-check every
            // watched file in it (the content hash below drops the unchanged ones).
            for (fkey, orig) in g.files.iter() {
                if fkey.parent() == Some(key.as_path()) && !targets.iter().any(|(_, o)| o == orig) {
                    targets.push((fkey.clone(), orig.clone()));
                }
            }
        }
        for (_key, orig) in targets {
            match read_small(Path::new(&orig)) {
                Read::Text(content) => {
                    if let Some(id) = ident_of(Path::new(&orig)) {
                        g.ident.insert(orig.clone(), id);
                    }
                    let f = fingerprint(&content);
                    if g.seen.get(&orig) == Some(&f) {
                        continue;
                    }
                    g.seen.insert(orig.clone(), f);
                    out.push(FileChange { path: orig, kind: "modified", content: Some(content), to: None });
                }
                // Half-written (a multi-byte character cut by a non-atomic writer), not text, or too
                // large: no event; the next write event looks again.
                Read::Skip => {}
                Read::Missing => {
                    if g.seen.get(&orig) != Some(&None) {
                        gone.push(orig);
                    }
                }
            }
        }
        (out, gone)
    }

    /// Second look at files that seemed removed: back again -> `modified` (or nothing when it is the
    /// same content); now under another unwatched Markdown name of the same folder (same identity,
    /// same content when known) -> `(old, new)` in the second list; else `removed`.
    fn confirm_gone(&self, gone: &[String]) -> (Vec<FileChange>, Vec<(String, String)>) {
        let mut out = Vec::new();
        let mut moves = Vec::new();
        for orig in gone {
            let (prev, id, watched) = {
                let g = self.inner.lock_safe();
                (g.seen.get(orig).cloned().flatten(), g.ident.get(orig).copied(), g.files.values().cloned().collect::<HashSet<String>>())
            };
            match read_small(Path::new(orig)) {
                Read::Text(content) => {
                    let f = fingerprint(&content);
                    let mut g = self.inner.lock_safe();
                    if let Some(id) = ident_of(Path::new(orig)) {
                        g.ident.insert(orig.clone(), id);
                    }
                    if g.seen.get(orig) != Some(&f) {
                        g.seen.insert(orig.clone(), f);
                        out.push(FileChange { path: orig.clone(), kind: "modified", content: Some(content), to: None });
                    }
                    continue;
                }
                Read::Skip => continue,
                Read::Missing => {}
            }
            let target = id.and_then(|id| find_renamed(Path::new(orig), id, prev, &watched));
            let mut g = self.inner.lock_safe();
            g.seen.insert(orig.clone(), None);
            g.ident.remove(orig);
            match target {
                Some(to) => moves.push((orig.clone(), to)),
                None => out.push(FileChange { path: orig.clone(), kind: "removed", content: None, to: None }),
            }
        }
        (out, moves)
    }
}

enum Read {
    Text(String),
    Skip,
    Missing,
}

fn read_small(p: &Path) -> Read {
    match std::fs::metadata(p) {
        Ok(m) if m.len() > MAX_WATCHED_BYTES => return Read::Skip,
        Ok(m) if !m.is_file() => return Read::Missing,
        Ok(_) => {}
        Err(_) => return Read::Missing,
    }
    match std::fs::read(p) {
        Ok(bytes) => String::from_utf8(bytes).map(Read::Text).unwrap_or(Read::Skip),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Read::Missing,
        Err(_) => Read::Skip,
    }
}

/// The Markdown file in `old`'s folder that nobody watches and is the very file `old` was: the same
/// device and inode (a rename keeps them; a copy, a template with the same text or a file written
/// anew does not), with `old`'s last content when that is known. A file that had or has other
/// names (hard links) is not followed: deleting one name leaves the other, which is no rename.
fn find_renamed(old: &Path, id: Ident, prev: Seen, watched: &HashSet<String>) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    if id.nlink != 1 {
        return None;
    }
    let dir = old.parent()?;
    for e in std::fs::read_dir(dir).ok()?.flatten().take(RENAME_SCAN_LIMIT) {
        let p = e.path();
        if !is_markdown(&p) || p == old || watched.contains(&p.to_string_lossy().into_owned()) {
            continue;
        }
        let Ok(m) = std::fs::symlink_metadata(&p) else { continue };
        if !m.is_file() || m.dev() != id.dev || m.ino() != id.ino {
            continue;
        }
        if m.nlink() != 1 {
            return None;
        }
        if let Some((hash, len)) = prev {
            let same = m.len() == len && std::fs::read_to_string(&p).is_ok_and(|t| hash_str(&t) == hash);
            if !same {
                return None; // renamed and changed: reported as removed (the new name opens fresh)
            }
        }
        return Some(p.to_string_lossy().into_owned());
    }
    None
}

impl Default for WatchState {
    fn default() -> Self {
        Self::new()
    }
}

/// Collects one batch: everything until a `DEBOUNCE` pause, but never longer than `MAX_BATCH`.
fn next_batch(rx: &Receiver<PathBuf>) -> Option<HashSet<PathBuf>> {
    let first = rx.recv().ok()?;
    let started = Instant::now();
    let mut batch: HashSet<PathBuf> = HashSet::new();
    batch.insert(first);
    loop {
        let left = MAX_BATCH.saturating_sub(started.elapsed());
        if left.is_zero() {
            break;
        }
        match rx.recv_timeout(DEBOUNCE.min(left)) {
            Ok(p) => {
                batch.insert(p);
            }
            Err(_) => break,
        }
    }
    Some(batch)
}

fn process(handle: &AppHandle, batch: &HashSet<PathBuf>) {
    let state = handle.state::<WatchState>();
    let (changes, gone) = state.resolve(batch);
    for c in changes {
        let _ = handle.emit("amark://file-changed", c);
    }
    if gone.is_empty() {
        return;
    }
    std::thread::sleep(REMOVE_GRACE);
    let (changes, moves) = state.confirm_gone(&gone);
    for c in changes {
        let _ = handle.emit("amark://file-changed", c);
    }
    for (from, to) in moves {
        // The database and the approval store follow first, so the frontend finds the history there.
        match crate::history::carry_outside_move(Path::new(&from), Path::new(&to), &crate::history::Home::default_home()) {
            Ok(_) => crate::diag::info("followed a rename made outside AMark"),
            Err(e) => crate::diag::warn(&format!("could not carry history after an outside rename: {e}")),
        }
        let _ = handle.emit("amark://file-changed", FileChange { path: from, kind: "renamed", content: None, to: Some(to) });
    }
}

pub fn init(app: &AppHandle) {
    let state = WatchState::new();
    let (tx, rx) = channel::<PathBuf>();
    *state.tx.lock_safe() = Some(tx);
    app.manage(state);
    let handle = app.clone();
    let rx = Mutex::new(rx);
    // Restarted after a panic; ends when the channel closes (app exit).
    let spawned = crate::sync::spawn_supervised("amark-watcher", 20, Duration::from_millis(500), move || {
        let rx = rx.lock_safe();
        while let Some(batch) = next_batch(&rx) {
            process(&handle, &batch);
        }
    });
    if let Err(e) = spawned {
        crate::diag::error(&format!("could not start the watcher thread: {e}"));
    }
}

/// Called by the write command right before AMark writes a file.
pub fn note_write(app: &AppHandle, path: &str, content: &str) {
    if let Some(s) = app.try_state::<WatchState>() {
        s.note_write(path, content);
    }
}

/// Called after AMark wrote a file (its identity changes with an atomic save).
pub fn note_written(app: &AppHandle, path: &str) {
    if let Some(s) = app.try_state::<WatchState>() {
        s.note_written(path);
    }
}

/// Called by `read_file`: what the editor opened.
pub fn note_read(app: &AppHandle, path: &str, content: &str) {
    if let Some(s) = app.try_state::<WatchState>() {
        s.note_read(path, content);
    }
}

/// Called when a write announced with `note_write` failed.
pub fn forget_write(app: &AppHandle, path: &str) {
    if let Some(s) = app.try_state::<WatchState>() {
        s.forget_write(path);
    }
}

#[tauri::command]
pub fn watch_paths(state: State<'_, WatchState>, paths: Vec<String>) -> AppResult<()> {
    state.set_paths(&paths)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// `resolve` plus the second look at removals, without the grace pause.
    fn settle(s: &WatchState, raw: &HashSet<PathBuf>) -> Vec<FileChange> {
        let (mut out, gone) = s.resolve(raw);
        let (more, moves) = s.confirm_gone(&gone);
        out.extend(more);
        out.extend(moves.into_iter().map(|(from, to)| FileChange { path: from, kind: "renamed", content: None, to: Some(to) }));
        out
    }

    fn watched(dir: &Path, name: &str, text: &str) -> (WatchState, PathBuf, String, HashSet<PathBuf>) {
        let f = dir.join(name);
        std::fs::write(&f, text).unwrap();
        let path = f.display().to_string();
        let s = WatchState::new();
        s.set_paths(std::slice::from_ref(&path)).unwrap();
        s.note_write(&path, text);
        let raw: HashSet<PathBuf> = [f.clone()].into_iter().collect();
        (s, f, path, raw)
    }

    /// A file the editor opened (read) and then watched, as the app does; AMark has not written it.
    fn opened(dir: &Path, name: &str, text: &str) -> (WatchState, PathBuf, String, HashSet<PathBuf>) {
        let f = dir.join(name);
        std::fs::write(&f, text).unwrap();
        let path = f.display().to_string();
        let s = WatchState::new();
        s.note_read(&path, text);
        s.set_paths(std::slice::from_ref(&path)).unwrap();
        let raw: HashSet<PathBuf> = [f.clone()].into_iter().collect();
        (s, f, path, raw)
    }

    #[test]
    fn own_writes_are_ignored_and_outside_writes_reported_once() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "one");
        // Own write: recorded first, so no event.
        s.note_write(&path, "two");
        std::fs::write(&f, "two").unwrap();
        assert!(settle(&s, &raw).is_empty());
        // Outside write: reported once, then deduplicated.
        std::fs::write(&f, "three").unwrap();
        let c = settle(&s, &raw);
        assert_eq!(c, vec![FileChange { path: path.clone(), kind: "modified", content: Some("three".into()), to: None }]);
        assert!(settle(&s, &raw).is_empty());
        // Deleted.
        std::fs::remove_file(&f).unwrap();
        let c = settle(&s, &raw);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].kind, "removed");
        assert!(settle(&s, &raw).is_empty());
        // Unwatched paths are ignored.
        let other: HashSet<PathBuf> = [dir.path().join("b.md")].into_iter().collect();
        assert!(settle(&s, &other).is_empty());
    }

    #[test]
    fn a_failed_own_write_does_not_hide_the_next_outside_write() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "one");
        s.note_write(&path, "two"); // ... and the write then failed
        s.forget_write(&path);
        std::fs::write(&f, "two").unwrap(); // someone else writes exactly that text
        assert_eq!(settle(&s, &raw).len(), 1);
    }

    #[test]
    fn delete_and_recreate_is_a_modification_not_a_removal() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "one");
        std::fs::remove_file(&f).unwrap();
        let (out, gone) = s.resolve(&raw);
        assert!(out.is_empty());
        assert_eq!(gone, vec![path.clone()]);
        std::fs::write(&f, "one again").unwrap(); // recreated during the grace period
        let (out, moves) = s.confirm_gone(&gone);
        assert!(moves.is_empty());
        assert_eq!(out, vec![FileChange { path: path.clone(), kind: "modified", content: Some("one again".into()), to: None }]);
        // recreated with identical content: nothing at all
        std::fs::remove_file(&f).unwrap();
        let (_, gone) = s.resolve(&raw);
        std::fs::write(&f, "one again").unwrap();
        assert_eq!(s.confirm_gone(&gone), (vec![], vec![]));
    }

    #[test]
    fn rename_over_the_file_atomic_save_is_one_modification() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, _) = watched(dir.path(), "a.md", "one");
        let tmp = dir.path().join(".a.md.swp");
        std::fs::write(&tmp, "saved by vim").unwrap();
        std::fs::rename(&tmp, &f).unwrap();
        // FSEvents reports the temp name, the target, and/or the folder
        let raw: HashSet<PathBuf> = [tmp, f.clone(), dir.path().to_path_buf()].into_iter().collect();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "modified", content: Some("saved by vim".into()), to: None }]);
    }

    #[test]
    fn a_rename_outside_amark_is_recognised_by_content() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "unique text\n");
        std::fs::write(dir.path().join("other.md"), "something else\n").unwrap();
        std::fs::write(dir.path().join("copy.txt"), "unique text\n").unwrap(); // not Markdown
        let to = dir.path().join("b.md");
        std::fs::rename(&f, &to).unwrap();
        let c = settle(&s, &raw);
        assert_eq!(c, vec![FileChange { path: path.clone(), kind: "renamed", content: None, to: Some(to.display().to_string()) }]);
    }

    #[test]
    fn deleting_a_file_never_hands_it_to_an_existing_file_with_the_same_text() {
        let dir = tempfile::tempdir().unwrap();
        // a template that was there all along, with exactly the text of the open document
        std::fs::write(dir.path().join("template.md"), "# Template\n").unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "# Template\n");
        std::fs::remove_file(&f).unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "removed", content: None, to: None }]);
        // ... also when the editor only read it (no save) and when it was saved by AMark first
        let (s, f, path, raw) = opened(dir.path(), "b.md", "# Template\n");
        std::fs::remove_file(&f).unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "removed", content: None, to: None }]);
    }

    #[test]
    fn a_deleted_hard_link_is_a_removal_not_a_rename_to_the_other_name() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = opened(dir.path(), "a.md", "linked\n");
        let link = dir.path().join("b.md");
        std::fs::hard_link(&f, &link).unwrap();
        // the watcher learns about the second name from the event on it
        assert!(settle(&s, &[link].into_iter().collect()).is_empty());
        std::fs::remove_file(&f).unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "removed", content: None, to: None }]);
    }

    #[test]
    fn a_file_renamed_before_its_first_save_is_followed() {
        let dir = tempfile::tempdir().unwrap();
        // opened (read) and watched, never written by AMark: no `note_write`
        let (s, f, path, raw) = opened(dir.path(), "a.md", "fresh\n");
        let to = dir.path().join("b.md");
        std::fs::rename(&f, &to).unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "renamed", content: None, to: Some(to.display().to_string()) }]);
        // watched without any read note either (restored tab): identity comes from registration
        let f = dir.path().join("c.md");
        std::fs::write(&f, "restored\n").unwrap();
        let path = f.display().to_string();
        let s = WatchState::new();
        s.set_paths(std::slice::from_ref(&path)).unwrap();
        let to = dir.path().join("d.md");
        std::fs::rename(&f, &to).unwrap();
        let raw: HashSet<PathBuf> = [f.clone()].into_iter().collect();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "renamed", content: None, to: Some(to.display().to_string()) }]);
    }

    #[test]
    fn a_file_saved_by_amark_and_then_renamed_is_followed() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = opened(dir.path(), "a.md", "one\n");
        // AMark's atomic save gives the file a new inode
        s.note_write(&path, "two\n");
        crate::fs::write_atomic(&f, "two\n").unwrap();
        s.note_written(&path);
        assert!(settle(&s, &raw).is_empty());
        let to = dir.path().join("b.md");
        std::fs::rename(&f, &to).unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "renamed", content: None, to: Some(to.display().to_string()) }]);
    }

    #[test]
    fn a_file_read_but_changed_before_it_was_watched_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.md");
        std::fs::write(&f, "as opened\n").unwrap();
        let path = f.display().to_string();
        let s = WatchState::new();
        s.note_read(&path, "as opened\n");
        std::fs::write(&f, "changed in between\n").unwrap();
        s.set_paths(std::slice::from_ref(&path)).unwrap();
        let raw: HashSet<PathBuf> = [f.clone()].into_iter().collect();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "modified", content: Some("changed in between\n".into()), to: None }]);
    }

    #[test]
    fn identity_not_content_picks_the_new_name() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "same\n");
        // a copy with the same text does not make it ambiguous: only b.md is the moved file
        std::fs::write(dir.path().join("c.md"), "same\n").unwrap();
        let to = dir.path().join("b.md");
        std::fs::rename(&f, &to).unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "renamed", content: None, to: Some(to.display().to_string()) }]);
    }

    #[test]
    fn a_file_renamed_and_changed_is_a_removal() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = opened(dir.path(), "a.md", "one\n");
        let to = dir.path().join("b.md");
        std::fs::rename(&f, &to).unwrap();
        std::fs::OpenOptions::new().append(true).open(&to).unwrap().write_all(b"more\n").unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "removed", content: None, to: None }]);
    }

    #[test]
    fn a_half_written_file_is_skipped_until_it_is_complete() {
        let dir = tempfile::tempdir().unwrap();
        let (s, f, path, raw) = watched(dir.path(), "a.md", "one");
        // "æ" is two bytes; a writer that stopped after the first one leaves invalid UTF-8
        std::fs::write(&f, [b'x', 0xC3]).unwrap();
        assert!(settle(&s, &raw).is_empty());
        std::fs::write(&f, "xæ").unwrap();
        assert_eq!(settle(&s, &raw), vec![FileChange { path, kind: "modified", content: Some("xæ".into()), to: None }]);
    }

    #[test]
    fn a_continuous_stream_of_events_is_still_batched() {
        let (tx, rx) = channel();
        let writer = std::thread::spawn(move || {
            // an event every 50 ms for 3 s: the 180 ms debounce alone would never end the batch
            for i in 0..60 {
                if tx.send(PathBuf::from(format!("/x/{i}"))).is_err() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        let t = Instant::now();
        let b = next_batch(&rx).unwrap();
        assert!(t.elapsed() < Duration::from_millis(1500), "{:?}", t.elapsed());
        assert!(b.len() >= 5);
        drop(rx);
        let _ = writer.join();
    }

    #[test]
    fn a_folder_that_could_not_be_watched_is_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let later = dir.path().join("later");
        let f = later.join("a.md");
        let s = WatchState::new();
        let (tx, _rx) = channel();
        *s.tx.lock_safe() = Some(tx);
        s.set_paths(&[f.display().to_string()]).unwrap();
        assert!(s.inner.lock_safe().dirs.is_empty(), "missing folder: not counted as watched");
        std::fs::create_dir_all(&later).unwrap();
        s.set_paths(&[f.display().to_string()]).unwrap();
        assert_eq!(s.inner.lock_safe().dirs.len(), 1);
    }

    #[test]
    fn real_events_arrive_through_the_channel() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.md");
        std::fs::write(&f, "one").unwrap();
        let s = WatchState::new();
        let (tx, rx) = channel();
        *s.tx.lock_safe() = Some(tx);
        s.set_paths(&[f.display().to_string()]).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        std::fs::write(&f, "two").unwrap();
        // Directory-level events may arrive first; resolve() handles both, so collect until the
        // change resolves to the file.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut raw = HashSet::new();
        let changes = loop {
            let left = deadline.saturating_duration_since(Instant::now());
            raw.insert(rx.recv_timeout(left).expect("fs event"));
            let c = settle(&s, &raw);
            if !c.is_empty() {
                break c;
            }
        };
        assert_eq!(changes.len(), 1);
        assert_eq!(canonical_key(Path::new(&changes[0].path)), canonical_key(&f));
        assert_eq!(changes[0].content.as_deref(), Some("two"));
    }
}
