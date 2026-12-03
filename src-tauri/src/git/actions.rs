//! Git actions on one file: its state, stage, unstage, commit (that file only) and blame.
//!
//! Same rules as the rest of `git`: the hardened runner (no hooks, no fsmonitor, literal
//! pathspecs, timeouts) and the trust gate. A commit also passes the edit policy: the content of a
//! `propose` / `comment` file that is not approved is never committed from here (the same rules as
//! `amark check`, which the repository's pre-commit hook would run; this runner does not run
//! hooks).
//!
//! A file that was moved but not yet committed is one unit with its old name: the state says
//! `renamed_from` and stage / unstage / commit include both paths.

use super::{head_has, missing_in_worktree, rename_origin, require_trusted, run, text, GitOut, TIMEOUT};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::guard::{check, store::Store};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, State};

const MAX_LISTED: usize = 50;
const MAX_MESSAGE: usize = 20_000;
const BLAME_MAX_BYTES: u64 = 2 * 1024 * 1024;
const BLAME_MAX_LINES: usize = 20_000;
/// Emitted after the index or HEAD changed through AMark, so the panels refresh.
pub const CHANGED_EVENT: &str = "amark://git-changed";

#[derive(Debug, Serialize, Clone, Default, PartialEq)]
pub struct FileState {
    pub root: String,
    /// Path relative to the repository root.
    pub rel: String,
    pub branch: Option<String>,
    pub has_commits: bool,
    /// The file is in `HEAD`.
    pub in_head: bool,
    pub untracked: bool,
    pub ignored: bool,
    /// Something of it is staged (index differs from `HEAD`).
    pub staged: bool,
    /// Something of it is not staged (working tree differs from the index).
    pub unstaged: bool,
    pub conflicted: bool,
    /// A merge, rebase or cherry-pick is in progress: git can not commit single files then.
    pub in_progress: Option<String>,
    /// The old name of a moved file whose rename is not committed yet.
    pub renamed_from: Option<String>,
    /// Other files with staged changes (not part of a commit of this file), capped.
    pub other_staged: Vec<String>,
    pub other_staged_count: usize,
    /// Why a commit would be refused (unapproved content of a protected file).
    pub blocked: Option<String>,
}

struct Target {
    root: PathBuf,
    rel: String,
}

async fn target(db: &Db, path: &str) -> AppResult<Target> {
    let root = require_trusted(db, path).await?.ok_or_else(|| AppError::NotFound(format!("{path} is not in a git repository")))?;
    let abs = crate::fs::canonical_path(Path::new(path));
    let rel = abs
        .strip_prefix(&root)
        .map(|p| p.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
        .map_err(|_| AppError::Invalid(format!("{path} is outside the repository {root}")))?;
    if abs.is_dir() || rel.is_empty() {
        return Err(AppError::Invalid(format!("{path} is a folder; git actions here work on one file")));
    }
    Ok(Target { root: PathBuf::from(root), rel })
}

fn failed(what: &str, o: &GitOut) -> AppError {
    let why = if o.stderr.is_empty() { text(o) } else { o.stderr.clone() };
    AppError::Other(format!("git {what} failed: {why}"))
}

async fn git_ok(root: &Path, args: &[&str]) -> AppResult<GitOut> {
    let o = run(root, args, TIMEOUT).await?;
    if o.ok {
        Ok(o)
    } else {
        Err(failed(args.first().copied().unwrap_or(""), &o))
    }
}

/// `(status letter, path, old path)` of everything staged, renames detected.
async fn staged_changes(root: &Path) -> AppResult<Vec<(char, String, Option<String>)>> {
    let o = git_ok(root, &["diff", "--cached", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv"]).await?;
    Ok(super::parse_name_status("", &o.stdout).into_iter().map(|e| (e.index.chars().next().unwrap_or('M'), e.path, e.orig_path)).collect())
}

async fn in_progress(root: &Path) -> Option<String> {
    for (name, what) in [("MERGE_HEAD", "a merge"), ("CHERRY_PICK_HEAD", "a cherry-pick"), ("REVERT_HEAD", "a revert"), ("rebase-merge", "a rebase"), ("rebase-apply", "a rebase")] {
        if let Ok(o) = run(root, &["rev-parse", "--git-path", name], TIMEOUT).await {
            if o.ok && root.join(text(&o)).exists() {
                return Some(what.to_owned());
            }
        }
    }
    None
}

/// The paths one action on the file covers: the file, and its old name while a rename is pending.
fn unit(st: &FileState) -> Vec<String> {
    std::iter::once(st.rel.clone()).chain(st.renamed_from.clone()).collect()
}

async fn load(db: &Db, path: &str) -> AppResult<(Target, FileState)> {
    let t = target(db, path).await?;
    let mut st = FileState { root: t.root.display().to_string(), rel: t.rel.clone(), ..FileState::default() };
    let branch = run(&t.root, &["symbolic-ref", "--short", "-q", "HEAD"], TIMEOUT).await?;
    st.branch = branch.ok.then(|| text(&branch)).filter(|b| !b.is_empty());
    st.has_commits = run(&t.root, &["rev-parse", "--verify", "--quiet", "HEAD"], TIMEOUT).await?.ok;
    st.in_head = st.has_commits && head_has(&t.root, &t.rel).await?;
    let hint = super::rename_hint(&db.conn(), &crate::fs::canonical_path(Path::new(path)).display().to_string());
    if !st.in_head && st.has_commits {
        // A new file under the old name is a file of its own: committing this one must not take it along.
        st.renamed_from = rename_origin(&t.root, &t.rel, hint.as_deref()).await?.filter(|old| missing_in_worktree(&t.root, old));
    }
    let mut args = vec!["status", "--porcelain=v2", "-z", "--find-renames", "--untracked-files=all", "--ignored=matching", "--", t.rel.as_str()];
    if let Some(old) = &st.renamed_from {
        args.push(old);
    }
    let o = git_ok(&t.root, &args).await?;
    let raw = String::from_utf8_lossy(&o.stdout);
    st.ignored = raw.split('\0').any(|r| r.strip_prefix("! ") == Some(t.rel.as_str()));
    for e in super::parse_status("", &o.stdout).entries {
        match e.kind.as_str() {
            "untracked" => {
                st.untracked |= e.path == t.rel;
                st.unstaged = true;
            }
            "conflicted" => st.conflicted = true,
            _ => {
                st.staged |= e.index != ".";
                st.unstaged |= e.worktree != ".";
            }
        }
    }
    let ours = unit(&st);
    for (_, p, orig) in staged_changes(&t.root).await? {
        // A staged rename counts as ours when either end is ours.
        if ours.contains(&p) || orig.as_ref().is_some_and(|o| ours.contains(o)) {
            continue;
        }
        st.other_staged_count += 1;
        if st.other_staged.len() < MAX_LISTED {
            st.other_staged.push(p);
        }
    }
    st.in_progress = in_progress(&t.root).await;
    Ok((t, st))
}

/// The content each path of the unit would be committed with (`None`: it goes away).
fn worktree_contents(root: &Path, paths: &[String]) -> Vec<(String, Option<Vec<u8>>)> {
    paths.iter().map(|p| (p.clone(), std::fs::read(root.join(p)).ok())).collect()
}

/// `Some(message)` when the edit policy does not allow committing these files as they are.
fn policy_refusal(root: &Path, files: &[(String, Option<Vec<u8>>)], store: &Store) -> Option<String> {
    let r = check::check_commit(root, files, store);
    if r.violations.is_empty() {
        return None;
    }
    let list: Vec<String> = r.violations.iter().map(|v| format!("{} ({}) {}", v.path, v.mode.as_str(), v.what)).collect();
    Some(format!("Not committed: {}. The edit policy needs the user's approval first: approve or revert it in AMark (the banner on the document), or propose the change.", list.join("; ")))
}

pub async fn file_state(db: &Db, path: &str, store: &Store) -> AppResult<FileState> {
    let (t, mut st) = load(db, path).await?;
    if st.staged || st.unstaged || st.untracked {
        st.blocked = policy_refusal(&t.root, &worktree_contents(&t.root, &unit(&st)), store);
    }
    Ok(st)
}

/// The paths of the unit git can be told about: the file, and the old name while it is still tracked.
async fn addable(t: &Target, st: &FileState) -> AppResult<Vec<String>> {
    let mut v = vec![t.rel.clone()];
    if let Some(old) = &st.renamed_from {
        if !run(&t.root, &["ls-files", "--error-unmatch", "--", old], TIMEOUT).await?.ok {
            return Ok(v);
        }
        v.push(old.clone());
    }
    Ok(v)
}

pub async fn stage(db: &Db, path: &str) -> AppResult<()> {
    let (t, st) = load(db, path).await?;
    if st.conflicted {
        return Err(AppError::Invalid("the file has merge conflicts; resolve them in git first".into()));
    }
    if st.ignored {
        return Err(AppError::Invalid("git ignores this file (.gitignore); it is not staged".into()));
    }
    let paths = addable(&t, &st).await?;
    let mut args = vec!["add", "-A", "--"];
    args.extend(paths.iter().map(String::as_str));
    git_ok(&t.root, &args).await?;
    Ok(())
}

async fn unstage_paths(root: &Path, has_commits: bool, paths: &[String]) -> AppResult<()> {
    let mut args = if has_commits { vec!["reset", "--quiet", "HEAD", "--"] } else { vec!["rm", "--cached", "--quiet", "--force", "--ignore-unmatch", "--"] };
    args.extend(paths.iter().map(String::as_str));
    git_ok(root, &args).await?;
    Ok(())
}

pub async fn unstage(db: &Db, path: &str) -> AppResult<()> {
    let (t, st) = load(db, path).await?;
    if st.conflicted {
        return Err(AppError::Invalid("the file has merge conflicts; resolve them in git first".into()));
    }
    if !st.staged {
        return Ok(());
    }
    unstage_paths(&t.root, st.has_commits, &unit(&st)).await
}

#[derive(Debug, Serialize, Clone, Default, PartialEq)]
pub struct CommitOutcome {
    pub committed: bool,
    pub hash: Option<String>,
    pub short: Option<String>,
    /// Not committed: other files have staged changes and the user has not confirmed.
    pub needs_confirmation: bool,
    pub other_staged: Vec<String>,
    pub other_staged_count: usize,
    /// Paths in the commit (two for a rename).
    pub paths: Vec<String>,
}

/// The blob id git would store for `bytes` at `rel` (filters and line ending rules applied).
async fn blob_id(root: &Path, rel: &str, bytes: &[u8]) -> AppResult<String> {
    let tmp = tempfile::NamedTempFile::new()?;
    std::fs::write(tmp.path(), bytes)?;
    let as_path = format!("--path={rel}");
    let file = tmp.path().display().to_string();
    Ok(text(&git_ok(root, &["hash-object", &as_path, "--", &file]).await?))
}

/// Commits only this file (and its old name when it was moved) with `message`. Refused: nothing to
/// commit, conflicts, a merge or rebase in progress, unapproved content of a protected file, and
/// (unless `allow_other_staged`) when other files have staged changes. `git commit --only` leaves
/// those staged either way. If what ended up in the commit is not what was checked (the file
/// changed in that instant), the commit is undone.
pub async fn commit(db: &Db, path: &str, message: &str, allow_other_staged: bool, store: &Store) -> AppResult<CommitOutcome> {
    let message = message.trim();
    if message.is_empty() {
        return Err(AppError::Invalid("a commit message is required".into()));
    }
    if message.len() > MAX_MESSAGE || message.contains('\0') {
        return Err(AppError::Invalid("the commit message is too long".into()));
    }
    let (t, st) = load(db, path).await?;
    if st.conflicted {
        return Err(AppError::Invalid("the file has merge conflicts; resolve them in git first".into()));
    }
    if let Some(what) = &st.in_progress {
        return Err(AppError::Invalid(format!("{what} is in progress: git cannot commit a single file now. Finish or abort it in git first.")));
    }
    if st.ignored {
        return Err(AppError::Invalid("git ignores this file (.gitignore); it is not committed".into()));
    }
    if !(st.staged || st.unstaged || st.untracked || st.renamed_from.is_some()) {
        return Err(AppError::Invalid("there is nothing to commit for this file".into()));
    }
    if st.other_staged_count > 0 && !allow_other_staged {
        return Ok(CommitOutcome { needs_confirmation: true, other_staged: st.other_staged, other_staged_count: st.other_staged_count, ..CommitOutcome::default() });
    }
    let paths = unit(&st);
    let files = worktree_contents(&t.root, &paths);
    if let Some(why) = policy_refusal(&t.root, &files, store) {
        return Err(AppError::Invalid(why));
    }
    let mut expected: Vec<(String, Option<String>)> = Vec::new();
    for (rel, content) in &files {
        expected.push((
            rel.clone(),
            match content {
                Some(c) => Some(blob_id(&t.root, rel, c).await?),
                None => None,
            },
        ));
    }
    // `commit --only` does not take untracked files: put the new one in the index first.
    let added = st.untracked;
    if added {
        git_ok(&t.root, &["add", "--", &t.rel]).await?;
    }
    let before = if st.has_commits { Some(text(&git_ok(&t.root, &["rev-parse", "--verify", "HEAD"]).await?)) } else { None };
    // The old name of a rename that is already staged is only in HEAD: git finds it there.
    let mut args = vec!["commit", "--only", "--quiet", "--cleanup=whitespace", "-m", message, "--"];
    args.extend(paths.iter().map(String::as_str));
    #[cfg(test)]
    super::test_hooks::fire("before-commit");
    let done = run(&t.root, &args, TIMEOUT).await;
    #[cfg(test)]
    super::test_hooks::fire("after-commit");
    let why = match done {
        Ok(o) if o.ok => None,
        Ok(o) => Some(failed("commit", &o)),
        Err(e) => Some(e),
    };
    if let Some(e) = why {
        if added {
            let _ = unstage_paths(&t.root, st.has_commits, std::slice::from_ref(&t.rel)).await;
        }
        return Err(e);
    }
    // HEAD may already be another program's commit on top of ours: find ours, check ours, and undo
    // only ours, only while the branch still points at it.
    let Some(hash) = super::own_commit(&t.root, before.as_deref()).await? else {
        return Err(AppError::Other("the commit was made, but another program moved the branch right after it, so AMark could not check it. Look at `git log`.".into()));
    };
    for (rel, want) in &expected {
        let got = run(&t.root, &["rev-parse", "--verify", "--quiet", &format!("{hash}:{rel}")], TIMEOUT).await?;
        if got.ok.then(|| text(&got)) != *want {
            let short: String = hash.chars().take(7).collect();
            if super::undo_own_commit(&t.root, before.as_deref(), &hash).await? {
                return Err(AppError::Invalid(format!("{rel} changed while it was being committed; the commit was undone. Try again.")));
            }
            return Err(AppError::Invalid(format!(
                "{rel} changed while it was being committed, and another commit was made on top of AMark's commit {short} meanwhile, so it was left in place. Check that commit in git."
            )));
        }
    }
    if let Some(old) = &st.renamed_from {
        let conn = db.conn();
        let _ = conn.execute("DELETE FROM file_renames WHERE from_rel = ?1 AND repo_root = ?2", rusqlite::params![old, st.root]);
    }
    let short = text(&git_ok(&t.root, &["rev-parse", "--short", "--verify", &hash]).await?);
    Ok(CommitOutcome { committed: true, hash: Some(hash), short: Some(short), paths, other_staged: st.other_staged, other_staged_count: st.other_staged_count, ..CommitOutcome::default() })
}

// ---- blame ----

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct BlameCommit {
    pub hash: String,
    pub short: String,
    pub author: String,
    /// Author time, seconds since the epoch.
    pub time: i64,
    pub subject: String,
    /// The line is not committed yet.
    pub uncommitted: bool,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct BlameLine {
    pub line: usize,
    /// Index into `commits`.
    pub commit: usize,
    pub text: String,
}

#[derive(Debug, Serialize, Clone, Default)]
pub struct Blame {
    pub commits: Vec<BlameCommit>,
    pub lines: Vec<BlameLine>,
    pub truncated: bool,
    /// Why there is no blame (untracked file, no commits, too large).
    pub unavailable: Option<String>,
}

/// Parses `git blame --porcelain`.
pub fn parse_blame(out: &[u8]) -> Blame {
    let mut b = Blame::default();
    let mut index = std::collections::HashMap::<String, usize>::new();
    let s = String::from_utf8_lossy(out);
    let mut current: Option<(usize, usize)> = None; // (commit index, final line)
    for l in s.split('\n') {
        if let Some(content) = l.strip_prefix('\t') {
            if let Some((commit, line)) = current.take() {
                if b.lines.len() >= BLAME_MAX_LINES {
                    b.truncated = true;
                    break;
                }
                b.lines.push(BlameLine { line, commit, text: content.trim_end_matches('\r').chars().take(200).collect() });
            }
            continue;
        }
        let mut it = l.splitn(2, ' ');
        let (key, value) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        if key.len() >= 40 && key.bytes().all(|c| c.is_ascii_hexdigit()) {
            let line = value.split(' ').nth(1).and_then(|n| n.parse().ok()).unwrap_or(0);
            let i = *index.entry(key.to_owned()).or_insert_with(|| {
                let uncommitted = key.bytes().all(|c| c == b'0');
                b.commits.push(BlameCommit { hash: key.to_owned(), short: key[..7].to_owned(), author: String::new(), time: 0, subject: String::new(), uncommitted });
                b.commits.len() - 1
            });
            current = Some((i, line));
            continue;
        }
        let Some((i, _)) = current else { continue };
        let c = &mut b.commits[i];
        match key {
            "author" => c.author = value.to_owned(),
            "author-time" => c.time = value.parse().unwrap_or(0),
            "summary" => c.subject = value.to_owned(),
            _ => {}
        }
    }
    for c in b.commits.iter_mut().filter(|c| c.uncommitted) {
        c.author = "Not committed".into();
        c.subject = String::new();
        c.short = String::new();
    }
    b
}

/// Blame of the file on disk: which commit wrote each line (uncommitted lines say so). Follows
/// renames, also one that is not committed yet.
pub async fn blame(db: &Db, path: &str) -> AppResult<Blame> {
    let t = target(db, path).await?;
    let none = |why: &str| Blame { unavailable: Some(why.to_owned()), ..Blame::default() };
    let abs = t.root.join(&t.rel);
    let meta = std::fs::metadata(&abs)?;
    if meta.len() > BLAME_MAX_BYTES {
        return Ok(none("The file is too large for blame."));
    }
    if !run(&t.root, &["rev-parse", "--verify", "--quiet", "HEAD"], TIMEOUT).await?.ok {
        return Ok(none("The repository has no commits yet."));
    }
    let in_head = head_has(&t.root, &t.rel).await?;
    let hint = super::rename_hint(&db.conn(), &crate::fs::canonical_path(Path::new(path)).display().to_string());
    let origin = if in_head { None } else { rename_origin(&t.root, &t.rel, hint.as_deref()).await? };
    let file = abs.display().to_string();
    let mut args = vec!["blame", "--porcelain", "--no-textconv"];
    let rel = match &origin {
        // Moved but not committed: the contents of the new file against the history of the old name.
        Some(old) if missing_in_worktree(&t.root, old) => {
            args.extend(["--contents", file.as_str(), "HEAD"]);
            old.as_str()
        }
        _ if in_head => t.rel.as_str(),
        _ => return Ok(none("The file is not committed yet.")),
    };
    args.extend(["--", rel]);
    let o = git_ok(&t.root, &args).await?;
    let mut b = parse_blame(&o.stdout);
    // `--contents` calls the lines that are in no commit "External file".
    for c in b.commits.iter_mut().filter(|c| c.uncommitted) {
        c.author = "Not committed".into();
    }
    Ok(b)
}

// ---- commands ----

#[tauri::command]
pub async fn git_file_state(db: State<'_, Db>, path: String) -> AppResult<FileState> {
    file_state(&db, &path, &Store::default_store()).await
}

#[tauri::command]
pub async fn git_stage(app: AppHandle, db: State<'_, Db>, path: String) -> AppResult<()> {
    stage(&db, &path).await?;
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(())
}

#[tauri::command]
pub async fn git_unstage(app: AppHandle, db: State<'_, Db>, path: String) -> AppResult<()> {
    unstage(&db, &path).await?;
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(())
}

#[tauri::command]
pub async fn git_commit(app: AppHandle, db: State<'_, Db>, path: String, message: String, allow_other_staged: Option<bool>) -> AppResult<CommitOutcome> {
    let r = commit(&db, &path, &message, allow_other_staged.unwrap_or(false), &Store::default_store()).await?;
    if r.committed {
        let _ = app.emit(CHANGED_EVENT, ());
    }
    Ok(r)
}

#[tauri::command]
pub async fn git_blame(db: State<'_, Db>, path: String) -> AppResult<Blame> {
    blame(&db, &path).await
}

#[cfg(test)]
mod tests;
