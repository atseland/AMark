//! `amark cp` / `amark mv`: copy or move a Markdown file together with the history AMark keeps for
//! it. Plain Rust (no Tauri types) so the `amark` command line tool can compile it (`#[path]`) and
//! work with the app closed; when the app runs, the CLI asks it to save first and to follow the
//! move afterwards (`cli_prepare_transfer` / `cli_transferred`), and never asks it to do the move.
//!
//! What travels:
//! * **move**: saved versions, review baseline and provenance, overwritten texts and conflicts (all
//!   keyed by the document row, which is repointed), the audit reviewed pointer (inside the same git
//!   repository), pending proposals and decisions, the approval record (see below), recents.
//! * **copy**: saved versions and the review baseline. Never approvals, the reviewed pointer or
//!   proposals: a copy is a new file.
//!
//! ## The edit-policy rule (M5): nothing here can approve text
//!
//! "Protected" means mode `propose` or `comment`. The destination's mode is resolved for the content
//! that arrives there (its front matter included).
//! 1. An **existing protected file is never overwritten** (also not with `--force`): propose the new
//!    text instead.
//! 2. A move **of** a protected file, and a copy or move **into** a protected path, only run
//!    interactively (the user confirms in a terminal, like `amark init`; the Claude Code hook denies
//!    them for agents).
//! 3. A protected file can only be moved while it is in its approved state.
//! 4. The approval record travels **only** with a move of a protected file the user confirmed (the
//!    same approved text, never recomputed from disk), and with moves between unprotected paths. A
//!    record left on an unprotected file is not carried into a protected path, and a copy never gets
//!    one. A file that arrives at a protected path without a record is marked *not approved*, so the
//!    "first sight" rule outside git can not approve it either.
//! 5. Moving a protected file away records that its removal was confirmed (for `amark check`), and
//!    marks the old path as not approved: a file created there again needs a new approval.

use crate::fsutil::{canonical_path, sha256_hex};
use crate::guard::gitq;
use crate::guard::store::Store;
use crate::policy::{self, Mode};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Op {
    Copy,
    Move,
}

impl Op {
    pub fn word(self) -> &'static str {
        match self {
            Op::Copy => "copy",
            Op::Move => "move",
        }
    }
    pub fn command(self) -> &'static str {
        match self {
            Op::Copy => "amark cp",
            Op::Move => "amark mv",
        }
    }
}

/// Where AMark's state lives: the approval store and the app database (which may not exist yet).
pub struct Home {
    pub store: Store,
    pub db: PathBuf,
}

impl Home {
    pub fn default_home() -> Home {
        Home { store: Store::default_store(), db: crate::guard::data_dir().join("amark.db") }
    }
}

/// A checked, not yet executed copy or move.
#[derive(Debug, Clone)]
pub struct Plan {
    pub op: Op,
    pub src: PathBuf,
    pub dst: PathBuf,
    /// The destination exists and will be replaced (`--force`).
    pub overwrite: bool,
    /// The same file under another spelling (a case-only rename).
    pub same_file: bool,
    pub src_mode: Mode,
    pub dst_mode: Mode,
    /// Set when the edit policy is involved: what the user must confirm, in a terminal.
    pub confirm: Option<Vec<String>>,
    src_sha: String,
    dst_sha: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Carried {
    pub versions: usize,
    pub baseline: bool,
    pub approval: bool,
    pub reviewed_pointer: bool,
    pub proposals: usize,
}

#[derive(Debug, Default, Clone)]
pub struct Report {
    pub carried: Carried,
    pub notes: Vec<String>,
}

const MARKDOWN_EXT: &[&str] = &["md", "markdown", "mdown", "mkd", "mdx"];

pub fn is_markdown(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| MARKDOWN_EXT.iter().any(|m| e.eq_ignore_ascii_case(m)))
}

fn protected(m: Mode) -> bool {
    matches!(m, Mode::Propose | Mode::Comment)
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn head_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(&bytes[..bytes.len().min(policy::FRONT_MATTER_LIMIT)]).into_owned()
}

#[cfg(unix)]
fn same_inode(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
        _ => false,
    }
}

fn or_cwd(d: &Path) -> &Path {
    if d.as_os_str().is_empty() {
        Path::new(".")
    } else {
        d
    }
}

/// Is `name` listed in `dir` with exactly this spelling?
fn listed(dir: &Path, name: &std::ffi::OsStr) -> bool {
    std::fs::read_dir(dir).is_ok_and(|rd| rd.flatten().any(|e| e.file_name() == name))
}

/// `a` and `b` name the very same directory entry: the same path, or another spelling of it that the
/// volume resolves to that entry (a case-only rename on a case-insensitive volume). Two entries that
/// share an inode are *not* the same entry: hard links, and on a case-sensitive volume two
/// spellings that both exist (renaming one onto the other would replace or, for hard links,
/// silently keep both). Symbolic links are not followed.
#[cfg(unix)]
pub fn same_entry(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let ino = |p: &Path| std::fs::symlink_metadata(p).ok().map(|m| (m.dev(), m.ino()));
    if ino(a).is_none() || ino(a) != ino(b) {
        return false;
    }
    let (Some(da), Some(db), Some(na), Some(nb)) = (a.parent(), b.parent(), a.file_name(), b.file_name()) else { return false };
    let (da, db) = (or_cwd(da), or_cwd(db));
    if ino(da).is_none() || ino(da) != ino(db) {
        return false;
    }
    na == nb || !(listed(da, na) && listed(da, nb))
}

/// After a rename of one entry to another spelling of itself: is the old spelling gone?
fn respelled(from: &Path, to: &Path) -> bool {
    match (from.parent(), from.file_name(), to.file_name()) {
        (Some(d), Some(n), Some(m)) => n == m || !listed(or_cwd(d), n),
        _ => false,
    }
}

/// Renames an entry to another spelling of itself (see `same_entry`) and checks that it happened.
pub fn respell(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::rename(from, to)?;
    if !respelled(from, to) {
        return Err(std::io::Error::other(format!("{} still exists after the rename", from.display())));
    }
    Ok(())
}

/// Checks a copy or move without changing anything. `src` and `dst` must be absolute; a `dst`
/// that is a folder means "into it, under the same name".
pub fn plan(op: Op, src: &Path, dst: &Path, force: bool, home: &Home) -> Result<Plan, String> {
    let cmd = op.command();
    let named_src = src;
    let meta = std::fs::symlink_metadata(named_src).map_err(|_| format!("{} does not exist", src.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!("{} is a symbolic link; {cmd} works on the file itself.", src.display()));
    }
    if !meta.is_file() {
        return Err(format!("{} is not a file.", src.display()));
    }
    if !is_markdown(src) {
        return Err(format!("{} is not a Markdown file ({}); {cmd} only handles Markdown files.", src.display(), MARKDOWN_EXT.join(", ")));
    }
    let src = canonical_path(src);
    let mut dst = dst.to_path_buf();
    if dst.is_dir() {
        dst = dst.join(src.file_name().ok_or("the source has no file name")?);
    }
    if !is_markdown(&dst) {
        return Err(format!("{} must have a Markdown extension ({}).", dst.display(), MARKDOWN_EXT.join(", ")));
    }
    let name = dst.file_name().ok_or_else(|| format!("{} has no file name", dst.display()))?.to_owned();
    let parent = dst.parent().filter(|p| !p.as_os_str().is_empty()).ok_or_else(|| format!("{} has no folder", dst.display()))?;
    if !parent.is_dir() {
        return Err(format!("the folder {} does not exist; create it first.", parent.display()));
    }
    let dst = canonical_path(parent).join(name);
    let dst_meta = std::fs::symlink_metadata(&dst).ok();
    if dst_meta.as_ref().is_some_and(|m| m.file_type().is_symlink()) {
        return Err(format!("{} is a symbolic link; {cmd} does not write through it.", dst.display()));
    }
    if dst_meta.as_ref().is_some_and(|m| !m.is_file()) {
        return Err(format!("{} is not a file.", dst.display()));
    }
    if dst_meta.is_some() && same_inode(&src, &dst) && !same_entry(&src, &dst) {
        // Renaming one name of a file onto another is a no-op for rename(2): both names would stay
        // while the history and the approval moved.
        return Err(format!(
            "{} and {} are two names (hard links) of the same file; {cmd} does not put one onto the other. Remove one of the names first.",
            src.display(),
            dst.display()
        ));
    }
    let same_file = dst_meta.is_some() && same_entry(&src, &dst);
    if same_file && (op == Op::Copy || src == dst) {
        return Err("the source and the destination are the same file.".into());
    }
    let overwrite = dst_meta.is_some() && !same_file;
    if overwrite && !force {
        return Err(format!("{} already exists; {cmd} never overwrites without --force.", dst.display()));
    }
    let content = std::fs::read(&src).map_err(|e| format!("cannot read {}: {e}", src.display()))?;
    let dst_content = if overwrite { Some(std::fs::read(&dst).map_err(|e| format!("cannot read {}: {e}", dst.display()))?) } else { None };

    let (src_mode, dst_mode, confirm) = checks(op, &src, &dst, overwrite, same_file, &content, home)?;
    Ok(Plan {
        op,
        src,
        dst,
        overwrite,
        same_file,
        src_mode,
        dst_mode,
        confirm,
        src_sha: sha256_hex(&content),
        dst_sha: dst_content.as_deref().map(sha256_hex),
    })
}

/// The edit-policy part of a plan: the two modes, refusals, and what the user must confirm.
fn checks(op: Op, src: &Path, dst: &Path, overwrite: bool, same_file: bool, content: &[u8], home: &Home) -> Result<(Mode, Mode, Option<Vec<String>>), String> {
    let cmd = op.command();
    let src_mode = policy::resolve_mode(src).mode;
    let dst_mode = policy::resolve_with(dst, policy::frontmatter_mode(&head_text(content))).mode;
    if overwrite {
        let now = policy::resolve_mode(dst).mode;
        if protected(now) {
            return Err(format!(
                "{} is a protected file ({} mode); {cmd} never overwrites it, not even with --force. Propose the new text instead: amark propose {} --from {} --reason \"...\"",
                dst.display(),
                now.as_str(),
                dst.display(),
                src.display()
            ));
        }
    }

    let moving_protected = op == Op::Move && protected(src_mode) && !same_file;
    if moving_protected {
        // No "first sight" here: a command an agent can run must not be what approves a file.
        match home.store.status(src, src_mode).state {
            "approved" => {}
            "unknown" => return Err(format!("{} is protected ({} mode) and AMark has not seen it yet. Open it in AMark once, then move it.", src.display(), src_mode.as_str())),
            _ => return Err(format!("{} is protected ({} mode) and has changes that are not approved. Approve or revert them in AMark first, then move it.", src.display(), src_mode.as_str())),
        }
    }
    let mut lines = Vec::new();
    if moving_protected {
        lines.push(format!("{} is protected ({} mode). Moving it removes the protected file at that path.", src.display(), src_mode.as_str()));
        lines.push(if protected(dst_mode) {
            format!("Its approval moves with it: {} will count as approved with the same text.", dst.display())
        } else {
            format!("{} is not protected there ({} mode): agents may then change it.", dst.display(), dst_mode.as_str())
        });
    } else if protected(dst_mode) && !same_file {
        lines.push(format!("{} is a protected path ({} mode).", dst.display(), dst_mode.as_str()));
        lines.push("The new file there is NOT approved; approve it in AMark afterwards.".into());
    }
    Ok((src_mode, dst_mode, (!lines.is_empty()).then_some(lines)))
}

// ---- the file itself ----

/// `rename(2)` that fails with `AlreadyExists` instead of replacing an existing destination.
#[cfg(target_os = "macos")]
pub fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let c = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes()).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput));
    let (a, b) = (c(from)?, c(to)?);
    // SAFETY: both pointers are valid NUL-terminated strings for the duration of the call.
    if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_EXCL) } == 0 {
        return Ok(());
    }
    let e = std::io::Error::last_os_error();
    match e.raw_os_error() {
        // The volume has no exclusive rename: check, then rename.
        Some(libc::ENOTSUP) if std::fs::symlink_metadata(to).is_err() => std::fs::rename(from, to),
        Some(libc::ENOTSUP) => Err(std::io::ErrorKind::AlreadyExists.into()),
        _ => Err(e),
    }
}

#[cfg(not(target_os = "macos"))]
pub fn rename_exclusive(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::hard_link(from, to)?;
    std::fs::remove_file(from)
}

/// Copies through a temp file in the destination's folder. Without `replace` an existing
/// destination makes it fail.
fn copy_file(from: &Path, to: &Path, replace: bool) -> std::io::Result<()> {
    use std::io::Write;
    let dir = to.parent().unwrap_or(Path::new("."));
    let bytes = std::fs::read(from)?;
    let mut tmp = tempfile::Builder::new().prefix(".amark-").suffix(".tmp").tempfile_in(dir)?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    if let Ok(meta) = std::fs::metadata(from) {
        let _ = std::fs::set_permissions(tmp.path(), meta.permissions());
    }
    if replace {
        tmp.persist(to).map_err(|e| e.error)?;
    } else {
        tmp.persist_noclobber(to).map_err(|e| e.error)?;
    }
    Ok(())
}

fn move_file(from: &Path, to: &Path, replace: bool, same_file: bool) -> std::io::Result<()> {
    let direct = if same_file {
        respell(from, to)
    } else if replace {
        std::fs::rename(from, to)
    } else {
        rename_exclusive(from, to)
    };
    match direct {
        Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
            copy_file(from, to, replace)?;
            std::fs::remove_file(from)
        }
        other => other,
    }
}

// ---- the database ----

fn has_table(c: &Connection, name: &str) -> rusqlite::Result<bool> {
    Ok(c.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1", params![name], |r| r.get::<_, i64>(0))? > 0)
}

fn doc_id(c: &Connection, path: &str) -> rusqlite::Result<Option<String>> {
    c.query_row("SELECT id FROM documents WHERE current_path = ?1", params![path], |r| r.get(0)).optional()
}

/// A row that owns a path another file takes over is archived, never deleted (as the app's rename does).
fn archive(c: &Connection, id: &str, path: &str, now: &str) -> rusqlite::Result<()> {
    c.execute("UPDATE documents SET current_path = ?3, discarded_at = ?2, updated_at = ?2 WHERE id = ?1", params![id, now, format!("deleted:{id}:{path}")])?;
    Ok(())
}

fn new_doc(c: &Connection, path: &str, now: &str) -> rusqlite::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    c.execute("INSERT INTO documents (id, current_path, inserted_at, updated_at) VALUES (?1, ?2, ?3, ?3)", params![id, path, now])?;
    Ok(id)
}

fn count_versions(c: &Connection, id: &str) -> rusqlite::Result<usize> {
    if !has_table(c, "snapshots")? {
        return Ok(0);
    }
    c.query_row("SELECT count(*) FROM snapshots WHERE document_id = ?1", params![id], |r| r.get::<_, i64>(0)).map(|n| n as usize)
}

fn has_baseline(c: &Connection, id: &str) -> rusqlite::Result<bool> {
    if !has_table(c, "working_baselines")? {
        return Ok(false);
    }
    Ok(c.query_row("SELECT count(*) FROM working_baselines WHERE document_id = ?1", params![id], |r| r.get::<_, i64>(0))? > 0)
}

/// Keeps the text a `--force` is about to replace as a named version of the destination.
fn keep_replaced(c: &Connection, id: &str, text: &[u8], cmd: &str, now: &str) -> rusqlite::Result<bool> {
    let Ok(text) = std::str::from_utf8(text) else { return Ok(false) };
    if !has_table(c, "snapshots")? {
        return Ok(false);
    }
    c.execute(
        "INSERT INTO snapshots (document_id, content, cause, name, inserted_at) VALUES (?1, ?2, 'replaced', ?3, ?4)",
        params![id, text, format!("Replaced by {cmd}"), now],
    )?;
    Ok(true)
}

/// Versions and baseline of `from`, duplicated for `to`; version-based baselines point at the copies.
fn copy_history(c: &Connection, from: &str, to: &str, carried: &mut Carried) -> rusqlite::Result<()> {
    let mut ids = std::collections::HashMap::new();
    if has_table(c, "snapshots")? {
        let old: Vec<i64> = c.prepare("SELECT id FROM snapshots WHERE document_id = ?1 ORDER BY id")?.query_map(params![from], |r| r.get(0))?.collect::<Result<_, _>>()?;
        for id in old {
            c.execute(
                "INSERT INTO snapshots (document_id, content, cause, name, inserted_at) SELECT ?2, content, cause, name, inserted_at FROM snapshots WHERE id = ?1",
                params![id, to],
            )?;
            ids.insert(id.to_string(), c.last_insert_rowid().to_string());
            carried.versions += 1;
        }
    }
    if has_baseline(c, from)? {
        c.execute(
            "INSERT INTO working_baselines (document_id, content, origin_kind, origin_ref, origin_label, lanes, disk_text, inserted_at, updated_at)
             SELECT ?2, content, origin_kind, origin_ref, origin_label, lanes, disk_text, inserted_at, updated_at FROM working_baselines WHERE document_id = ?1",
            params![from, to],
        )?;
        let origin: (String, Option<String>) = c.query_row("SELECT origin_kind, origin_ref FROM working_baselines WHERE document_id = ?1", params![to], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if origin.0 == "version" {
            if let Some(n) = origin.1.and_then(|r| ids.get(&r).cloned()) {
                c.execute("UPDATE working_baselines SET origin_ref = ?2 WHERE document_id = ?1", params![to, n])?;
            }
        }
        carried.baseline = true;
    }
    Ok(())
}

pub const RENAMES_TABLE: &str = "CREATE TABLE IF NOT EXISTS file_renames (
    path TEXT PRIMARY KEY,
    repo_root TEXT NOT NULL,
    from_rel TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;";

/// The git repository of a file and its path in it.
fn in_repo(p: &Path) -> Option<(PathBuf, String)> {
    let (root, true) = policy::find_root(p)? else { return None };
    let rel = p.strip_prefix(&root).ok()?.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
    Some((root, rel))
}

/// Remembers that a file in a git repository had another name before this (not yet committed)
/// move, so history, blame and `git:<rev>` can follow it before git itself knows about the rename.
fn note_rename(c: &Connection, plan: &Plan, now: &str) -> rusqlite::Result<()> {
    let (Some((root, from)), Some((droot, to))) = (in_repo(&plan.src), in_repo(&plan.dst)) else { return Ok(()) };
    if root != droot {
        return Ok(());
    }
    c.execute_batch(RENAMES_TABLE)?;
    let earlier: Option<String> = c.query_row("SELECT from_rel FROM file_renames WHERE path = ?1", params![s(&plan.src)], |r| r.get(0)).optional()?;
    // Moved twice without a commit: the name git knows is the first one.
    let origin = match earlier {
        Some(e) if gitq::head_blob(&root, &from).is_none() => e,
        _ => from,
    };
    c.execute("DELETE FROM file_renames WHERE path IN (?1, ?2)", params![s(&plan.src), s(&plan.dst)])?;
    if origin != to {
        c.execute("INSERT INTO file_renames (path, repo_root, from_rel, updated_at) VALUES (?1, ?2, ?3, ?4)", params![s(&plan.dst), s(&root), origin, now])?;
    }
    Ok(())
}

/// Replaces every string equal to `from` with `to` (the saved workspace: tab paths).
fn rewrite_paths(v: &mut serde_json::Value, from: &str, to: &str) -> bool {
    match v {
        serde_json::Value::String(x) if x == from => {
            *x = to.to_owned();
            true
        }
        serde_json::Value::Array(a) => a.iter_mut().fold(false, |c, x| rewrite_paths(x, from, to) | c),
        serde_json::Value::Object(o) => o.values_mut().fold(false, |c, x| rewrite_paths(x, from, to) | c),
        _ => false,
    }
}

fn db_changes(c: &Connection, plan: &Plan, replaced: Option<&[u8]>, report: &mut Report) -> rusqlite::Result<()> {
    if !has_table(c, "documents")? {
        return Ok(());
    }
    let now = crate::guard::now_iso();
    let (src, dst) = (s(&plan.src), s(&plan.dst));
    let source = doc_id(c, &src)?;
    let target = doc_id(c, &dst)?;
    let mut owner: Option<String> = None;
    if let Some(t) = target.filter(|t| source.as_ref() != Some(t)) {
        // The history that owned the destination path stays on disk under a tombstone.
        archive(c, &t, &dst, &now)?;
    }
    match plan.op {
        Op::Move => {
            if let Some(id) = &source {
                report.carried.versions = count_versions(c, id)?;
                report.carried.baseline = has_baseline(c, id)?;
                c.execute("UPDATE documents SET current_path = ?2, discarded_at = NULL, updated_at = ?3 WHERE id = ?1", params![id, dst, now])?;
                owner = Some(id.clone());
            }
        }
        Op::Copy => {
            if let Some(id) = &source {
                let copy = new_doc(c, &dst, &now)?;
                copy_history(c, id, &copy, &mut report.carried)?;
                owner = Some(copy);
            }
        }
    }
    if let Some(old) = replaced {
        let id = match owner {
            Some(id) => id,
            None => new_doc(c, &dst, &now)?,
        };
        if keep_replaced(c, &id, old, plan.op.command(), &now)? {
            report.notes.push(format!("The replaced text of {dst} is kept as a version of that file."));
        }
    }
    if plan.op == Op::Move {
        if has_table(c, "audit_reviewed")? {
            let repo = in_repo(&plan.src).map(|r| r.0);
            let same_repo = repo.is_some() && repo == in_repo(&plan.dst).map(|r| r.0);
            c.execute("DELETE FROM audit_reviewed WHERE path = ?1 AND path != ?2", params![dst, src])?;
            if same_repo {
                report.carried.reviewed_pointer = c.execute("UPDATE audit_reviewed SET path = ?2, updated_at = ?3 WHERE path = ?1", params![src, dst, now])? > 0;
            } else if c.execute("DELETE FROM audit_reviewed WHERE path = ?1", params![src])? > 0 {
                report.notes.push("The reviewed pointer (audit) belongs to the old repository and was not carried; the review starts again at HEAD.".into());
            }
        }
        note_rename(c, plan, &now)?;
        if has_table(c, "recents")? {
            c.execute("DELETE FROM recents WHERE path = ?1 AND ?1 != ?2", params![dst, src])?;
            c.execute("UPDATE recents SET path = ?2 WHERE path = ?1", params![src, dst])?;
        }
        if has_table(c, "windows")? {
            let rows: Vec<(String, String)> = c.prepare("SELECT window_id, workspace FROM windows")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
            for (id, raw) in rows {
                let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
                if v.get_mut("tabs").is_some_and(|t| rewrite_paths(t, &src, &dst)) {
                    c.execute("UPDATE windows SET workspace = ?2 WHERE window_id = ?1", params![id, v.to_string()])?;
                }
            }
        }
    } else if has_table(c, "file_renames")? {
        c.execute("DELETE FROM file_renames WHERE path = ?1", params![dst])?;
    }
    Ok(())
}

fn open_db(path: &Path) -> Result<Option<Connection>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let c = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|e| format!("cannot open AMark's database: {e}"))?;
    c.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    c.pragma_update(None, "foreign_keys", "ON").map_err(|e| e.to_string())?;
    Ok(Some(c))
}

/// What the approval store says about a file before it moves, and the record to carry.
struct Before {
    record: Option<crate::guard::store::Approval>,
    approved: Option<crate::guard::store::Approved>,
    carry_text: Option<String>,
    confirmed: bool,
}

/// Reads the approval store before anything moves, and marks a protected destination that gets no
/// record as not approved (before the file appears there: outside git, "first sight" must not
/// approve it). `confirmed`: the user confirmed this move (terminal, or a click in AMark).
fn approvals_before(plan: &Plan, home: &Home, confirmed: bool) -> Result<Before, String> {
    let record = home.store.approval(&plan.src);
    let approved = (confirmed && plan.op == Op::Move && protected(plan.src_mode) && !plan.same_file).then(|| home.store.approved(&plan.src));
    let carry_text: Option<String> = match (&approved, plan.op) {
        (Some(a), _) => a.text.clone(),
        // Unconfirmed (outside) moves never take a protected file's record along.
        (None, Op::Move) if plan.same_file || (!protected(plan.dst_mode) && (confirmed || !protected(plan.src_mode))) => record.as_ref().map(|r| r.text.clone()),
        _ => None,
    };
    if protected(plan.dst_mode) && carry_text.is_none() && !plan.same_file {
        home.store.mark_unapproved(&plan.dst).map_err(|e| format!("could not update AMark's approval store: {e}"))?;
    }
    Ok(Before { record, approved, carry_text, confirmed })
}

/// The approval store after the file and the history are in place.
fn approvals_after(plan: &Plan, before: &Before, home: &Home, report: &mut Report) {
    let cmd = plan.op.command();
    let mut problems: Vec<std::io::Error> = Vec::new();
    if plan.op == Op::Move {
        // A protected file's record stays when the move was not confirmed (its removal is still to be approved).
        if (before.record.is_some() && (before.confirmed || !protected(plan.src_mode))) || before.approved.is_some() {
            problems.extend(home.store.forget_approval(&plan.src).err());
        }
        if let Some(text) = &before.carry_text {
            match home.store.record_approval(&plan.dst, text, &format!("moved from {} by {cmd}", plan.src.display())) {
                Ok(_) => report.carried.approval = true,
                Err(e) => problems.push(e),
            }
        }
        if let Some(sha) = before.approved.as_ref().and_then(|a| a.sha256.clone()) {
            // The user confirmed removing the protected file; a new file there needs a new approval.
            // With the record gone, `HEAD` (perhaps older than the approval) is what git compares with.
            let committed = in_repo(&plan.src).and_then(|(root, rel)| gitq::head_blob(&root, &rel)).map(|b| sha256_hex(&b));
            let shas: Vec<String> = std::iter::once(sha).chain(committed).collect();
            problems.extend(home.store.record_removal(&plan.src, &shas).err());
            problems.extend(home.store.mark_unapproved(&plan.src).err());
        }
        if !plan.same_file {
            match home.store.retarget_proposals(&plan.src, &plan.dst) {
                Ok(n) => report.carried.proposals += n,
                Err(e) => report.notes.push(format!("Proposals for the old path could not be moved: {e}")),
            }
        }
    }
    if let Some(e) = problems.first() {
        report.notes.push(format!("AMark's approval store could not be updated ({e}); check the approval state in AMark."));
    }
}

fn final_notes(plan: &Plan, home: &Home, report: &mut Report) {
    if protected(plan.dst_mode) && home.store.status(&plan.dst, plan.dst_mode).state != "approved" {
        report.notes.push(format!("{} is a protected file ({} mode) and is not approved: approve it in AMark.", plan.dst.display(), plan.dst_mode.as_str()));
    }
    if plan.src_mode != plan.dst_mode {
        report.notes.push(format!("The edit policy treats {} as {} (it was {}).", plan.dst.display(), plan.dst_mode.as_str(), plan.src_mode.as_str()));
    }
}

/// Does the move or copy. Fails (changing nothing) when either file changed since `plan`. The
/// caller has obtained the user's confirmation when `plan.confirm` is set.
pub fn execute(plan: &Plan, home: &Home) -> Result<Report, String> {
    let now_sha = |p: &Path| std::fs::read(p).ok().map(|b| sha256_hex(&b));
    if now_sha(&plan.src).as_deref() != Some(plan.src_sha.as_str()) {
        return Err(format!("{} changed while the {} was being prepared; nothing was done. Run the command again.", plan.src.display(), plan.op.word()));
    }
    if !plan.same_file && now_sha(&plan.dst) != plan.dst_sha {
        return Err(format!("{} changed while the {} was being prepared; nothing was done. Run the command again.", plan.dst.display(), plan.op.word()));
    }
    let replaced = if plan.overwrite { Some(std::fs::read(&plan.dst).map_err(|e| e.to_string())?) } else { None };
    let before = approvals_before(plan, home, true)?;

    let mut report = Report::default();
    let mut conn = open_db(&home.db)?;
    let tx = match conn.as_mut() {
        Some(c) => {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| format!("AMark's database is busy: {e}"))?;
            db_changes(&tx, plan, replaced.as_deref(), &mut report).map_err(|e| format!("could not update AMark's history: {e}"))?;
            Some(tx)
        }
        None => {
            report.notes.push("AMark has no history database yet; only the file (and its approval state) was handled.".into());
            None
        }
    };
    let done = match plan.op {
        Op::Copy => copy_file(&plan.src, &plan.dst, plan.overwrite),
        Op::Move => move_file(&plan.src, &plan.dst, plan.overwrite, plan.same_file),
    };
    done.map_err(|e| format!("could not {} {} to {}: {e}", plan.op.word(), plan.src.display(), plan.dst.display()))?;
    if let Some(tx) = tx {
        if let Err(e) = tx.commit() {
            // Put the files back so the history and the disk agree.
            match plan.op {
                Op::Move => {
                    let _ = move_file(&plan.dst, &plan.src, false, plan.same_file);
                }
                Op::Copy => {
                    let _ = std::fs::remove_file(&plan.dst);
                }
            }
            if let Some(old) = &replaced {
                let _ = std::fs::write(&plan.dst, old);
            }
            return Err(format!("could not update AMark's history: {e}. The files were put back."));
        }
    }
    approvals_after(plan, &before, home, &mut report);
    final_notes(plan, home, &mut report);
    if plan.src.parent() != plan.dst.parent() && has_relative_link(&std::fs::read_to_string(&plan.dst).unwrap_or_default()) {
        report.notes.push("The file has relative links or images; they are not rewritten and may need fixing in the new folder.".into());
    }
    Ok(report)
}

// ---- folders (AMark's file tree) ----

/// At most this many Markdown files in a folder that is moved with its history.
pub const FOLDER_FILE_LIMIT: usize = 5000;

/// A checked, not yet executed move of a folder: one plan per Markdown file inside it (other files
/// have no AMark history).
#[derive(Debug)]
pub struct FolderPlan {
    pub src: PathBuf,
    pub dst: PathBuf,
    pub files: Vec<Plan>,
    pub confirm: Option<Vec<String>>,
}

fn markdown_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    for e in entries.flatten() {
        let Ok(t) = e.file_type() else { continue };
        let p = e.path();
        if t.is_dir() {
            markdown_files(&p, out)?;
        } else if t.is_file() && is_markdown(&p) {
            out.push(p);
            if out.len() > FOLDER_FILE_LIMIT {
                return Err(format!(
                    "{} holds more than {FOLDER_FILE_LIMIT} Markdown files; AMark does not move it with its history. Move it in Finder (versions and approvals of the files will not follow).",
                    dir.display()
                ));
            }
        }
    }
    Ok(())
}

/// Checks the move of folder `src` to `dst` (which must not exist; its parent must).
pub fn plan_folder(src: &Path, dst: &Path, home: &Home) -> Result<FolderPlan, String> {
    let meta = std::fs::symlink_metadata(src).map_err(|_| format!("{} does not exist", src.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!("{} is not a folder.", src.display()));
    }
    let src = canonical_path(src);
    let name = dst.file_name().ok_or_else(|| format!("{} has no name", dst.display()))?.to_owned();
    let parent = dst.parent().filter(|p| p.is_dir()).ok_or_else(|| format!("the folder {} does not exist.", dst.display()))?;
    let dst = canonical_path(parent).join(name);
    let case_only = std::fs::symlink_metadata(&dst).is_ok() && same_entry(&src, &dst);
    if std::fs::symlink_metadata(&dst).is_ok() && !case_only {
        return Err(format!("{} already exists.", dst.display()));
    }
    if dst.starts_with(&src) {
        return Err("a folder cannot be moved into itself.".into());
    }
    let mut found = Vec::new();
    markdown_files(&src, &mut found)?;
    let mut files = Vec::new();
    let mut lines = Vec::new();
    for f in found {
        let rel = f.strip_prefix(&src).map_err(|e| e.to_string())?;
        let to = dst.join(rel);
        let content = std::fs::read(&f).map_err(|e| format!("cannot read {}: {e}", f.display()))?;
        let (src_mode, dst_mode, confirm) = checks(Op::Move, &f, &to, false, case_only, &content, home)?;
        lines.extend(confirm.unwrap_or_default());
        files.push(Plan { op: Op::Move, src: f, dst: to, overwrite: false, same_file: case_only, src_mode, dst_mode, confirm: None, src_sha: sha256_hex(&content), dst_sha: None });
    }
    Ok(FolderPlan { src, dst, files, confirm: (!lines.is_empty()).then_some(lines) })
}

/// Moves the folder and carries the history of every Markdown file in it. The caller has the
/// user's confirmation when `plan.confirm` is set.
pub fn execute_folder(plan: &FolderPlan, home: &Home) -> Result<Report, String> {
    for f in &plan.files {
        if std::fs::read(&f.src).ok().map(|b| sha256_hex(&b)).as_deref() != Some(f.src_sha.as_str()) {
            return Err(format!("{} changed while the move was being prepared; nothing was done. Try again.", f.src.display()));
        }
    }
    let mut befores = Vec::new();
    for f in &plan.files {
        befores.push(approvals_before(f, home, true)?);
    }
    let mut report = Report::default();
    let mut conn = open_db(&home.db)?;
    let tx = match conn.as_mut() {
        Some(c) => {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| format!("AMark's database is busy: {e}"))?;
            for f in &plan.files {
                let mut r = Report::default();
                db_changes(&tx, f, None, &mut r).map_err(|e| format!("could not update AMark's history: {e}"))?;
                report.carried.versions += r.carried.versions;
                report.carried.baseline |= r.carried.baseline;
                report.carried.reviewed_pointer |= r.carried.reviewed_pointer;
            }
            // Documents in the folder that AMark knows but that are not Markdown files (or are gone).
            let (from, to) = (s(&plan.src), s(&plan.dst));
            if has_table(&tx, "documents").unwrap_or(false) {
                let prefix = format!("{from}/");
                let rows: Vec<(String, String)> = tx
                    .prepare("SELECT id, current_path FROM documents WHERE substr(current_path, 1, ?2) = ?1")
                    .and_then(|mut st| st.query_map(params![prefix, prefix.chars().count() as i64], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
                    .map_err(|e: rusqlite::Error| e.to_string())?;
                for (id, old) in rows {
                    let new = format!("{to}/{}", &old[prefix.len()..]);
                    if doc_id(&tx, &new).map_err(|e| e.to_string())?.is_none() {
                        tx.execute("UPDATE documents SET current_path = ?2 WHERE id = ?1", params![id, new]).map_err(|e| e.to_string())?;
                    }
                }
            }
            if has_table(&tx, "recents").unwrap_or(false) {
                tx.execute("UPDATE recents SET path = ?2 WHERE path = ?1", params![from, to]).map_err(|e| e.to_string())?;
            }
            Some(tx)
        }
        None => None,
    };
    let respelling = std::fs::symlink_metadata(&plan.dst).is_ok() && same_entry(&plan.src, &plan.dst);
    if respelling { respell(&plan.src, &plan.dst) } else { rename_exclusive(&plan.src, &plan.dst) }
        .map_err(|e| format!("could not move {} to {}: {e}", plan.src.display(), plan.dst.display()))?;
    if let Some(tx) = tx {
        if let Err(e) = tx.commit() {
            let _ = std::fs::rename(&plan.dst, &plan.src);
            return Err(format!("could not update AMark's history: {e}. The folder was put back."));
        }
    }
    for (f, b) in plan.files.iter().zip(&befores) {
        let mut r = Report::default();
        approvals_after(f, b, home, &mut r);
        final_notes(f, home, &mut r);
        report.carried.approval |= r.carried.approval;
        report.carried.proposals += r.carried.proposals;
        report.notes.extend(r.notes);
    }
    Ok(report)
}

// ---- moves AMark did not make ----

/// Carries the history of a file that something outside AMark has already moved from `src` to
/// `dst` (the file watcher recognised it by its content). Versions, baseline, the reviewed pointer,
/// recents and proposals follow. The move was not confirmed by the user, so an approval record
/// only follows between unprotected paths; a protected destination is marked not approved, and the
/// protected source keeps its record (`amark check` reports its removal until the user approves).
pub fn carry_outside_move(src: &Path, dst: &Path, home: &Home) -> Result<Report, String> {
    let (src, dst) = (canonical_path(src), canonical_path(dst));
    let src = src.as_path();
    let content = std::fs::read(&dst).map_err(|e| format!("cannot read {}: {e}", dst.display()))?;
    // The old path has no file any more (so no front matter of its own): its mode is what it was
    // with the content that was there, i.e. the moved content's front matter under the old path's rules.
    let fm = policy::frontmatter_mode(&head_text(&content));
    let src_mode = policy::resolve_with(src, fm).mode;
    let dst_mode = policy::resolve_with(&dst, fm).mode;
    let plan = Plan { op: Op::Move, src: src.to_path_buf(), dst, overwrite: false, same_file: false, src_mode, dst_mode, confirm: None, src_sha: sha256_hex(&content), dst_sha: None };
    let before = approvals_before(&plan, home, false)?;
    let mut report = Report::default();
    if let Some(mut c) = open_db(&home.db)? {
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| format!("AMark's database is busy: {e}"))?;
        db_changes(&tx, &plan, None, &mut report).map_err(|e| format!("could not update AMark's history: {e}"))?;
        tx.commit().map_err(|e| format!("could not update AMark's history: {e}"))?;
    }
    approvals_after(&plan, &before, home, &mut report);
    final_notes(&plan, home, &mut report);
    Ok(report)
}

/// A Markdown link or image whose target is a relative path (rough: used for a hint only).
fn has_relative_link(text: &str) -> bool {
    text.split("](").skip(1).any(|rest| {
        let t = rest.split([')', ' ', '\n']).next().unwrap_or("");
        !t.is_empty() && !t.starts_with('#') && !t.starts_with('/') && !t.contains(':')
    })
}

/// The JSON of a finished transfer (`amark.transfer/1`).
pub fn report_json(plan: &Plan, r: &Report) -> serde_json::Value {
    serde_json::json!({
        "schema": "amark.transfer/1",
        "operation": plan.op.word(),
        "from": s(&plan.src),
        "to": s(&plan.dst),
        "overwritten": plan.overwrite,
        "carried": {
            "versions": r.carried.versions,
            "baseline": r.carried.baseline,
            "approval": r.carried.approval,
            "reviewed_pointer": r.carried.reviewed_pointer,
            "proposals": r.carried.proposals,
        },
        "notes": r.notes,
    })
}

pub fn render(plan: &Plan, r: &Report) -> String {
    let verb = if plan.op == Op::Move { "Moved" } else { "Copied" };
    let mut parts = Vec::new();
    if r.carried.versions > 0 {
        parts.push(format!("{} version{}", r.carried.versions, if r.carried.versions == 1 { "" } else { "s" }));
    }
    if r.carried.baseline {
        parts.push("review baseline".into());
    }
    if r.carried.approval {
        parts.push("approval".into());
    }
    if r.carried.reviewed_pointer {
        parts.push("reviewed pointer".into());
    }
    if r.carried.proposals > 0 {
        parts.push(format!("{} proposal{}", r.carried.proposals, if r.carried.proposals == 1 { "" } else { "s" }));
    }
    let mut out = format!("{verb} {} -> {}\n", plan.src.display(), plan.dst.display());
    out.push_str(&if parts.is_empty() { "No AMark history to carry.\n".to_owned() } else { format!("With its history: {}.\n", parts.join(", ")) });
    for n in &r.notes {
        out.push_str(&format!("Note: {n}\n"));
    }
    out
}
