//! Filesystem helpers: directory tree scan (gitignore-aware), atomic writes, file operations.

use crate::error::{AppError, AppResult};
use ignore::WalkBuilder;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const DEFAULT_MAX_NODES: usize = 10_000;

#[derive(Serialize, Debug, Clone)]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<TreeNode>,
}

#[derive(Serialize, Debug)]
pub struct TreeResult {
    pub root: TreeNode,
    /// True when the scan stopped at the node cap.
    pub truncated: bool,
    pub node_count: usize,
}

pub fn scan_tree(root: &Path, show_ignored: bool, max_nodes: usize) -> AppResult<TreeResult> {
    scan_tree_skipping(root, show_ignored, max_nodes, |_| false)
}

/// `scan_tree` without the entries `skip` names (and everything under them).
pub fn scan_tree_skipping(root: &Path, show_ignored: bool, max_nodes: usize, skip: impl Fn(&Path) -> bool + Send + Sync + 'static) -> AppResult<TreeResult> {
    let meta = std::fs::metadata(root).map_err(|_| AppError::NotFound(root.display().to_string()))?;
    if !meta.is_dir() {
        return Err(AppError::Invalid(format!("not a directory: {}", root.display())));
    }
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .git_ignore(!show_ignored)
        .git_global(false)
        .git_exclude(!show_ignored)
        .ignore(!show_ignored)
        .parents(true)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_name(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
        .filter_entry(move |e| {
            let n = e.file_name();
            n != ".git" && n != "node_modules" && n != ".DS_Store" && !skip(e.path())
        });

    // Flat list first, then assemble (the walk yields parents before children).
    let mut flat: Vec<(PathBuf, bool)> = Vec::new();
    let mut truncated = false;
    for entry in builder.build().flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if flat.len() >= max_nodes {
            truncated = true;
            break;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        flat.push((entry.into_path(), is_dir));
    }
    let node_count = flat.len();

    let mut children_of: HashMap<PathBuf, Vec<(PathBuf, bool)>> = HashMap::new();
    for (p, is_dir) in flat {
        if let Some(parent) = p.parent() {
            children_of.entry(parent.to_path_buf()).or_default().push((p, is_dir));
        }
    }
    fn build(path: &Path, is_dir: bool, map: &mut HashMap<PathBuf, Vec<(PathBuf, bool)>>) -> TreeNode {
        let mut kids = map.remove(path).unwrap_or_default();
        // Folders first, then case-insensitive name order.
        kids.sort_by(|a, b| {
            b.1.cmp(&a.1).then_with(|| {
                let an = a.0.file_name().map(|s| s.to_string_lossy().to_lowercase());
                let bn = b.0.file_name().map(|s| s.to_string_lossy().to_lowercase());
                an.cmp(&bn)
            })
        });
        TreeNode {
            name: path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string()),
            path: path.display().to_string(),
            is_dir,
            children: kids.into_iter().map(|(p, d)| build(&p, d, map)).collect(),
        }
    }
    let root_node = build(root, true, &mut children_of);
    Ok(TreeResult { root: root_node, truncated, node_count })
}

#[derive(Serialize, Debug)]
pub struct FileContent {
    pub content: String,
    pub mtime_ms: u64,
    /// Content hash of the bytes on disk (see `content_hash`), for `write_guarded`.
    pub hash: String,
}

/// FNV-1a 64 over the bytes, as 16 hex digits. Not cryptographic: it only detects that a file
/// changed between our read and our write.
pub fn content_hash(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

pub use crate::fsutil::canonical_path;

fn mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Largest file AMark opens as a document (the watcher stops reading at the same size).
pub const MAX_OPEN_BYTES: u64 = crate::watch::MAX_WATCHED_BYTES;

pub fn read_file(path: &Path) -> AppResult<FileContent> {
    let len = std::fs::metadata(path)?.len();
    if len > MAX_OPEN_BYTES {
        return Err(AppError::Invalid(format!(
            "{} is too large to open ({:.0} MB; AMark opens text files up to {} MB)",
            path.display(),
            len as f64 / 1_048_576.0,
            MAX_OPEN_BYTES / 1_048_576
        )));
    }
    let bytes = std::fs::read(path)?;
    let content = String::from_utf8(bytes).map_err(|_| AppError::Invalid(format!("{} is not valid UTF-8 text", path.display())))?;
    let hash = content_hash(content.as_bytes());
    Ok(FileContent { content, mtime_ms: mtime_ms(path), hash })
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GuardedWrite {
    /// False when the file on disk no longer matches `expected_hash`: nothing was written.
    pub written: bool,
    /// Hash of what is on disk now (the new content when written, the foreign content otherwise).
    pub hash: String,
    pub mtime_ms: u64,
}

/// Hash of the bytes on disk; `None` when the file does not exist. Any other read error is an error
/// (a guarded save must never "fail open" because it could not look at the file).
fn disk_hash(path: &Path) -> AppResult<Option<(String, u64)>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some((content_hash(&bytes), mtime_ms(path)))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::Io(e)),
    }
}

/// Writes `content` only if the file still has the content the caller last read or wrote
/// (`expected_hash`). `None` means "do not check". A read error other than "not found" is an
/// error; "not found" is a refusal (`AppError::NotFound`) unless `allow_missing` (the document was
/// known to be deleted, or the caller has no expectation). The hash is verified twice: before the
/// temp file is written and again after it was fsynced, immediately before the rename. What
/// remains is the few-microsecond window between that last read and `rename(2)`, which POSIX
/// gives no way to close without a lock the other writers would have to honour. `before_commit`
/// runs right before the rename (the watcher is told which content to ignore there).
pub fn write_guarded(path: &Path, expected_hash: Option<&str>, allow_missing: bool, content: &str, before_commit: &dyn Fn()) -> AppResult<GuardedWrite> {
    let check = |path: &Path| -> AppResult<Option<GuardedWrite>> {
        let Some(expected) = expected_hash else { return Ok(None) };
        match disk_hash(path)? {
            Some((h, m)) if h != expected => Ok(Some(GuardedWrite { written: false, hash: h, mtime_ms: m })),
            Some(_) => Ok(None),
            None if allow_missing => Ok(None),
            None => Err(AppError::NotFound(format!("{} no longer exists (deleted or moved); use Save to recreate it", path.display()))),
        }
    };
    if let Some(r) = check(path)? {
        return Ok(r);
    }
    let dir = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut tmp = tempfile::Builder::new().prefix(".amark-").suffix(".tmp").tempfile_in(dir)?;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    if let Ok(meta) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(tmp.path(), meta.permissions());
    }
    if let Some(r) = check(path)? {
        return Ok(r); // `tmp` is removed on drop
    }
    before_commit();
    tmp.persist(path).map_err(|e| AppError::Io(e.error))?;
    Ok(GuardedWrite { written: true, hash: content_hash(content.as_bytes()), mtime_ms: mtime_ms(path) })
}

/// Writes via a temp file in the same directory, fsyncs, then renames over the target.
/// Returns the new mtime in ms.
pub fn write_atomic(path: &Path, content: &str) -> AppResult<u64> {
    let dir = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut tmp = tempfile::Builder::new().prefix(".amark-").suffix(".tmp").tempfile_in(dir)?;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    // Keep the permissions of an existing file.
    if let Ok(meta) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(tmp.path(), meta.permissions());
    }
    tmp.persist(path).map_err(|e| AppError::Io(e.error))?;
    Ok(mtime_ms(path))
}

pub fn create_file(path: &Path, content: &str) -> AppResult<()> {
    if path.exists() {
        return Err(AppError::Exists(path.display().to_string()));
    }
    write_atomic(path, content)?;
    Ok(())
}

pub fn rename(from: &Path, to: &Path) -> AppResult<()> {
    if !from.exists() {
        return Err(AppError::NotFound(from.display().to_string()));
    }
    // Another spelling of the same entry (a case-only rename on a case-insensitive volume). On a
    // case-sensitive volume `Notes.txt` and `notes.txt` are two files, and hard links are two
    // entries: those are never renamed onto each other.
    if crate::history::same_entry(from, to) {
        crate::history::respell(from, to)?;
    } else {
        // Exclusive: an existing file at `to`, also one that appears after a check, is never replaced.
        crate::history::rename_exclusive(from, to).map_err(|e| if e.kind() == std::io::ErrorKind::AlreadyExists { AppError::Exists(to.display().to_string()) } else { AppError::Io(e) })?;
    }
    Ok(())
}

pub fn trash(path: &Path) -> AppResult<()> {
    trash::delete(path).map_err(|e| AppError::Other(e.to_string()))
}

pub fn reveal(path: &Path) -> AppResult<()> {
    std::process::Command::new("open").arg("-R").arg(path).status()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(n: &TreeNode) -> Vec<String> {
        n.children.iter().map(|c| c.name.clone()).collect()
    }

    #[test]
    fn tree_respects_gitignore_and_orders_dirs_first() {
        let d = tempfile::tempdir().unwrap();
        let r = d.path();
        std::fs::write(r.join(".gitignore"), "ignored.md\nbuild/\n").unwrap();
        std::fs::write(r.join("b.md"), "").unwrap();
        std::fs::write(r.join("A.md"), "").unwrap();
        std::fs::write(r.join("ignored.md"), "").unwrap();
        std::fs::create_dir(r.join("build")).unwrap();
        std::fs::write(r.join("build/x.md"), "").unwrap();
        std::fs::create_dir(r.join("docs")).unwrap();
        std::fs::write(r.join("docs/c.md"), "").unwrap();
        std::fs::create_dir(r.join("node_modules")).unwrap();
        let t = scan_tree(r, false, 100).unwrap();
        assert_eq!(names(&t.root), vec!["docs", "A.md", "b.md"]);
        assert_eq!(names(&t.root.children[0]), vec!["c.md"]);
        let t = scan_tree(r, true, 100).unwrap();
        assert!(names(&t.root).contains(&"ignored.md".to_string()));
    }

    #[test]
    fn tree_caps_nodes() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..20 {
            std::fs::write(d.path().join(format!("f{i}.md")), "").unwrap();
        }
        let t = scan_tree(d.path(), false, 5).unwrap();
        assert!(t.truncated);
        assert_eq!(t.node_count, 5);
    }

    #[test]
    fn a_case_only_rename_respells_the_file() {
        let d = tempfile::tempdir().unwrap();
        let (a, b) = (d.path().join("notes.txt"), d.path().join("Notes.txt"));
        std::fs::write(&a, "x").unwrap();
        rename(&a, &b).unwrap();
        let names: Vec<String> = std::fs::read_dir(d.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["Notes.txt"]);
    }

    #[test]
    fn a_rename_never_replaces_another_file_with_the_other_spelling() {
        let d = tempfile::tempdir().unwrap();
        // two names of one file in one folder (what two spellings on a case-sensitive volume look like)
        let (a, b) = (d.path().join("one.txt"), d.path().join("two.txt"));
        std::fs::write(&a, "x").unwrap();
        std::fs::hard_link(&a, &b).unwrap();
        assert!(matches!(rename(&a, &b), Err(AppError::Exists(_))));
        assert!(a.exists() && b.exists());
        let Some(cs) = crate::history_tests::case_sensitive_dir() else {
            eprintln!("no case-sensitive volume (AMARK_TEST_CASE_SENSITIVE_DIR); skipped");
            return;
        };
        let (upper, lower) = (cs.path().join("Notes.txt"), cs.path().join("notes.txt"));
        std::fs::write(&upper, "upper").unwrap();
        std::fs::write(&lower, "lower").unwrap();
        assert!(matches!(rename(&upper, &lower), Err(AppError::Exists(_))));
        assert_eq!(std::fs::read_to_string(&lower).unwrap(), "lower");
        assert_eq!(std::fs::read_to_string(&upper).unwrap(), "upper");
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.md");
        write_atomic(&p, "one").unwrap();
        write_atomic(&p, "two").unwrap();
        assert_eq!(read_file(&p).unwrap().content, "two");
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1);
    }

    #[test]
    fn content_hash_matches_fnv1a_vectors_used_by_the_frontend() {
        assert_eq!(content_hash(b""), "cbf29ce484222325");
        assert_eq!(content_hash(b"a"), "af63dc4c8601ec8c");
        assert_eq!(content_hash(b"foobar"), "85944171f73967e8");
    }

    #[test]
    fn canonical_path_unifies_spellings() {
        let d = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(d.path()).unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/a.md"), "x").unwrap();
        std::os::unix::fs::symlink(root.join("sub"), root.join("link")).unwrap();
        let direct = canonical_path(&root.join("sub/a.md"));
        assert_eq!(direct, root.join("sub/a.md"));
        assert_eq!(canonical_path(&root.join("link/a.md")), direct, "symlink spelling");
        assert_eq!(canonical_path(&root.join("sub/../sub/./a.md")), direct, "dot segments");
    }

    #[test]
    fn canonical_path_for_a_new_file_uses_the_canonical_parent() {
        let d = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(d.path()).unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::os::unix::fs::symlink(root.join("sub"), root.join("link")).unwrap();
        assert_eq!(canonical_path(&root.join("link/new.md")), root.join("sub/new.md"));
        assert_eq!(canonical_path(&root.join("sub/new.md")), root.join("sub/new.md"));
        // parent missing too: lexically cleaned only
        assert_eq!(canonical_path(&root.join("nope/./x/../new.md")), root.join("nope/new.md"));
    }

    #[test]
    fn guarded_write_refuses_when_the_file_changed() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.md");
        std::fs::write(&p, "one").unwrap();
        let base = read_file(&p).unwrap().hash;
        let w = write_guarded(&p, Some(&base), false, "two", &|| {}).unwrap();
        assert!(w.written);
        assert_eq!(w.hash, content_hash(b"two"));
        std::fs::write(&p, "theirs").unwrap();
        let w2 = write_guarded(&p, Some(&w.hash), false, "three", &|| panic!("must not commit")).unwrap();
        assert!(!w2.written);
        assert_eq!(w2.hash, content_hash(b"theirs"));
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "theirs");
        assert!(write_guarded(&p, None, false, "four", &|| {}).unwrap().written);
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1, "no temp file left behind");
    }

    #[test]
    fn guarded_write_missing_file_needs_permission() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("gone.md");
        let err = write_guarded(&p, Some("deadbeef"), false, "x", &|| {}).unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)));
        assert!(!p.exists());
        assert!(write_guarded(&p, Some("deadbeef"), true, "x", &|| {}).unwrap().written);
        assert!(write_guarded(&d.path().join("new.md"), None, false, "y", &|| {}).unwrap().written);
    }

    #[cfg(unix)]
    #[test]
    fn guarded_write_unreadable_file_is_an_error_not_a_pass() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.md");
        std::fs::write(&p, "one").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o000)).unwrap();
        let root = std::fs::read(&p).is_ok(); // running as root: permissions do not apply
        let r = write_guarded(&p, Some(&content_hash(b"one")), true, "two", &|| {});
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        if root {
            return;
        }
        assert!(r.is_err());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "one");
    }

    #[test]
    fn rename_refuses_overwrite() {
        let d = tempfile::tempdir().unwrap();
        let (a, b) = (d.path().join("a.md"), d.path().join("b.md"));
        std::fs::write(&a, "").unwrap();
        std::fs::write(&b, "").unwrap();
        assert!(matches!(rename(&a, &b), Err(AppError::Exists(_))));
        std::fs::remove_file(&b).unwrap();
        rename(&a, &b).unwrap();
        assert!(b.exists() && !a.exists());
    }
}
