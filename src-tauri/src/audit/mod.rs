//! Audit mode (M5a): git-based review of a file that agents may change and commit freely.
//!
//! A per-file *reviewed pointer* (a commit hash, per canonical path, in the app database) says how
//! far the user has reviewed. The review baseline is the file at that commit; this module hands the
//! frontend the commits `reviewed..HEAD` that touched the file (oldest first) with the file's text
//! after each of them, and the frontend replays them (`src/features/review/audit.ts`) to attribute
//! every pending change to the commit that last touched it. Uncommitted changes are the working
//! tree on top of that.
//!
//! Every git call goes through `crate::git::run` (hardened flags, timeouts) and the trust gate
//! (`require_trusted`): in a repository the user has not trusted nothing is run. The one write is
//! `audit_reject_commit` (revert + commit of this single file); it never runs hooks.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::git::{self, GitOut};
use crate::guard::store::Store;
use crate::policy::{self, Mode};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, State};

const TIMEOUT: Duration = Duration::from_secs(20);
/// Commits whose file text is handed to the frontend; older ones are folded into one entry.
const MAX_STEPS: usize = 60;
/// Commits listed at all (a pointer far behind in a busy repository).
const MAX_LOG: usize = 400;
const MAX_SUMMARY_FILES: usize = 5000;
const MAX_SUMMARY_LOG: usize = 2000;
/// `hash` of the synthetic first step that stands for commits older than the newest `MAX_STEPS`.
pub const EARLIER: &str = "earlier";

// ---- pointer storage ----

pub fn reviewed_get(conn: &Connection, path: &str) -> Option<String> {
    conn.query_row("SELECT reviewed FROM audit_reviewed WHERE path = ?1", params![path], |r| r.get(0)).optional().ok().flatten()
}

pub fn reviewed_set(conn: &Connection, path: &str, repo_root: &str, reviewed: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO audit_reviewed (path, repo_root, reviewed, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(path) DO UPDATE SET repo_root = excluded.repo_root, reviewed = excluded.reviewed, updated_at = excluded.updated_at",
        params![path, repo_root, reviewed, crate::db::now()],
    )?;
    Ok(())
}

fn canonical_str(path: &str) -> String {
    crate::fs::canonical_path(Path::new(path)).display().to_string()
}

fn text_of(o: &GitOut) -> String {
    String::from_utf8_lossy(&o.stdout).trim().to_owned()
}

fn rel_in(root: &str, path: &str) -> AppResult<String> {
    let abs = crate::fs::canonical_path(Path::new(path));
    abs.strip_prefix(root)
        .map(|p| p.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
        .map_err(|_| AppError::Invalid(format!("{path} is outside the repository {root}")))
}

/// Full hash of HEAD, `None` in a repository without commits.
async fn head_of(root: &Path) -> AppResult<Option<String>> {
    match git::resolve_rev(root, "HEAD").await {
        Ok(h) => Ok(Some(h)),
        Err(AppError::NotFound(_)) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The file's bytes at `rev`; `None` when it did not exist there.
async fn blob_at(root: &Path, rev: &str, rel: &str) -> AppResult<Option<Vec<u8>>> {
    let o = git::run(root, &["show", "--no-textconv", "--end-of-options", &format!("{rev}:{rel}")], TIMEOUT).await?;
    Ok(o.ok.then_some(o.stdout))
}

fn decode(bytes: Option<Vec<u8>>) -> (String, bool) {
    match bytes {
        None => (String::new(), false),
        Some(b) => match String::from_utf8(b) {
            Ok(s) => (s, false),
            Err(e) => (String::from_utf8_lossy(e.as_bytes()).into_owned(), true),
        },
    }
}

// ---- log ----

#[derive(Debug, Clone, PartialEq)]
pub struct LogEntry {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub coauthors: Vec<String>,
    pub date: String,
    pub subject: String,
    pub path: String,
}

/// "Name <mail>" -> "Name".
fn trailer_name(v: &str) -> String {
    let v = v.trim();
    match v.find('<') {
        Some(i) if !v[..i].trim().is_empty() => v[..i].trim().to_owned(),
        _ => v.trim_matches(['<', '>']).to_owned(),
    }
}

/// Parses `git log --name-only -z --format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f<Co-authored-by values joined by %x1d>`.
pub fn parse_log(out: &[u8]) -> Vec<LogEntry> {
    let mut v = Vec::new();
    for block in out.split(|b| *b == 0x1e).skip(1) {
        let mut parts = block.split(|b| *b == 0);
        let Some(head) = parts.next() else { continue };
        let head = String::from_utf8_lossy(head);
        let f: Vec<&str> = head.split('\u{1f}').collect();
        if f.len() < 5 {
            continue;
        }
        let path = parts.map(|p| String::from_utf8_lossy(p.strip_prefix(b"\n").unwrap_or(p)).into_owned()).find(|p| !p.trim().is_empty()).unwrap_or_default();
        let mut coauthors: Vec<String> = Vec::new();
        for c in f.get(5).copied().unwrap_or("").split('\u{1d}').map(trailer_name).filter(|c| !c.is_empty()) {
            if !coauthors.contains(&c) {
                coauthors.push(c);
            }
        }
        v.push(LogEntry { hash: f[0].into(), short: f[1].into(), author: f[2].into(), date: f[3].into(), subject: f[4].trim_end_matches('\n').into(), coauthors, path });
    }
    v
}

const LOG_FORMAT: &str = "--format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)";

/// Commits in `reviewed..HEAD` touching `rel` (following renames), oldest first; capped at `MAX_LOG` newest.
///
/// The history is the first-parent line (`--first-parent`): a merge commit whose result differs from
/// its first parent for the file is a step of its own, holding the merged (and, after a conflict,
/// hand-resolved) text, and the commits of the merged branch are not replayed one by one (their
/// text would not be a diff of the previous step). A merge lists no file names (`--name-only`
/// shows none for merges), so its path is taken from the neighbouring entries.
async fn commits_since(root: &Path, reviewed: &str, rel: &str) -> AppResult<Vec<LogEntry>> {
    let range = format!("{reviewed}..HEAD");
    let n = format!("-n{MAX_LOG}");
    let o = git::run(root, &["log", "--first-parent", "--follow", &n, "--no-ext-diff", "--no-textconv", "--name-only", "-z", LOG_FORMAT, &range, "--", rel], TIMEOUT).await?;
    if !o.ok {
        return Err(AppError::Other(format!("git log failed: {}", o.stderr)));
    }
    let mut v = parse_log(&o.stdout);
    v.reverse();
    fill_merge_paths(&mut v, rel);
    Ok(v)
}

/// Entries without a path (merge commits) get the name of the nearest entry before them (oldest
/// first), else the nearest after, else `rel`.
pub fn fill_merge_paths(v: &mut [LogEntry], rel: &str) {
    let names: Vec<String> = v.iter().map(|e| e.path.clone()).collect();
    for (i, e) in v.iter_mut().enumerate() {
        if e.path.trim().is_empty() {
            e.path = names[..i].iter().rev().chain(names[i + 1..].iter()).find(|p| !p.trim().is_empty()).cloned().unwrap_or_else(|| rel.to_owned());
        }
    }
}

// ---- state ----

#[derive(Serialize, Debug, Clone)]
pub struct AuditCommit {
    /// Full hash, or `"earlier"` for the entry that stands for commits older than the listed ones.
    pub hash: String,
    pub short: String,
    pub author: String,
    pub coauthors: Vec<String>,
    pub date: String,
    pub subject: String,
    /// The file's text right after this commit.
    pub text: String,
    /// A rejection AMark itself committed for the user: it is not news to review.
    pub own: bool,
}

#[derive(Serialize, Debug, Clone)]
pub struct AuditState {
    pub root: String,
    pub rel: String,
    /// Full hash of HEAD; `None` in a repository without commits (nothing to review).
    pub head: Option<String>,
    /// The reviewed pointer (full hash).
    pub reviewed: Option<String>,
    /// The pointer did not exist and was set to HEAD now.
    pub initialised: bool,
    /// The stored pointer is not a commit of this repository any more (history rewritten, gc); it was set to HEAD.
    pub reset: bool,
    /// The file at the pointer (empty when it did not exist there).
    pub reviewed_text: String,
    pub reviewed_missing: bool,
    /// The file at HEAD (empty when it is not tracked there).
    pub head_text: String,
    pub head_missing: bool,
    /// Some version of the file is not valid UTF-8 (shown lossy; a rejection must not be committed).
    pub lossy: bool,
    /// Commits that touched the file since the pointer, oldest first. The first entry may be the
    /// synthetic `earlier` one.
    pub commits: Vec<AuditCommit>,
    /// Commits that touched the file since the pointer, without AMark's own rejections.
    pub total_commits: usize,
}

async fn load_state(db: &Db, path: &str, root: &str) -> AppResult<AuditState> {
    let rootp = PathBuf::from(root);
    let rel = rel_in(root, path)?;
    let key = canonical_str(path);
    let mut st = AuditState {
        root: root.to_owned(),
        rel: rel.clone(),
        head: None,
        reviewed: None,
        initialised: false,
        reset: false,
        reviewed_text: String::new(),
        reviewed_missing: false,
        head_text: String::new(),
        head_missing: false,
        lossy: false,
        commits: vec![],
        total_commits: 0,
    };
    let Some(head) = head_of(&rootp).await? else { return Ok(st) };
    let stored = reviewed_get(&db.conn(), &key);
    let mut reviewed = match stored {
        Some(r) => match git::resolve_rev(&rootp, &r).await {
            Ok(full) => Some(full),
            Err(AppError::NotFound(_)) => {
                st.reset = true;
                None
            }
            Err(e) => return Err(e),
        },
        None => None,
    };
    if reviewed.is_none() {
        st.initialised = !st.reset;
        reviewed_set(&db.conn(), &key, root, &head)?;
        reviewed = Some(head.clone());
    }
    let reviewed = reviewed.unwrap();

    // A file moved but not committed yet (`amark mv`) is still known to git under its old name.
    let hint = git::hint_for(db, path);
    let rel = git::rename_origin(&rootp, &rel, hint.as_deref()).await?.unwrap_or(rel);

    // The file where the pointer is: its name there may differ after a rename (resolved from the history).
    let at_reviewed = match git::show_hinted(path, &reviewed, None, hint.as_deref()).await {
        Ok(f) => Some((f.content, f.lossy)),
        Err(AppError::NotFound(_)) => None,
        Err(e) => return Err(e),
    };
    let (rtext, rlossy) = at_reviewed.clone().unwrap_or_default();
    st.reviewed_missing = at_reviewed.is_none();
    st.lossy |= rlossy;
    st.reviewed_text = rtext;

    let head_blob = blob_at(&rootp, &head, &rel).await?;
    st.head_missing = head_blob.is_none();
    let (htext, hlossy) = decode(head_blob);
    st.lossy |= hlossy;
    st.head_text = htext;

    let log = if reviewed == head { vec![] } else { commits_since(&rootp, &reviewed, &rel).await? };
    let memory = Store::memory();
    st.total_commits = log.iter().filter(|e| !memory.is_own_commit(&e.hash)).count();
    let skip = log.len().saturating_sub(MAX_STEPS);
    if skip > 0 {
        // Commits older than the window become one entry holding the text after the last of them.
        let (text, lossy) = decode(blob_at(&rootp, &log[skip - 1].hash, &log[skip - 1].path).await?);
        st.lossy |= lossy;
        st.commits.push(AuditCommit {
            hash: EARLIER.into(),
            short: "…".into(),
            author: String::new(),
            coauthors: vec![],
            date: log[skip - 1].date.clone(),
            subject: format!("{skip} earlier commits"),
            text,
            own: false,
        });
    }
    for e in &log[skip..] {
        let (text, lossy) = decode(blob_at(&rootp, &e.hash, &e.path).await?);
        st.lossy |= lossy;
        st.commits.push(AuditCommit { hash: e.hash.clone(), short: e.short.clone(), author: e.author.clone(), coauthors: e.coauthors.clone(), date: e.date.clone(), subject: e.subject.clone(), text, own: memory.is_own_commit(&e.hash) });
    }
    // The replay must end at the file at HEAD. When the listed steps do not get there (a rename the
    // log could not follow, a path the log skipped), HEAD itself is the last step: what differs is
    // then attributed to that commit and not to the working tree.
    if reviewed != head && !st.head_missing && st.commits.last().map(|c| c.text != st.head_text).unwrap_or(true) {
        let o = git::run(&rootp, &["log", "-1", "--no-ext-diff", "--no-textconv", "--name-only", "-z", LOG_FORMAT, "--end-of-options", &head], TIMEOUT).await?;
        if let Some(e) = parse_log(&o.stdout).into_iter().next() {
            let own = memory.is_own_commit(&e.hash);
            st.commits.push(AuditCommit { hash: e.hash, short: e.short, author: e.author, coauthors: e.coauthors, date: e.date, subject: e.subject, text: st.head_text.clone(), own });
        }
    }
    st.head = Some(head);
    st.reviewed = Some(reviewed);
    Ok(st)
}

#[cfg(test)]
pub async fn state_for_tests(db: &Db, path: &str) -> AppResult<AuditState> {
    let root = trusted_root(db, path).await?;
    load_state(db, path, &root).await
}

async fn trusted_root(db: &Db, path: &str) -> AppResult<String> {
    git::require_trusted(db, path).await?.ok_or_else(|| AppError::NotFound(format!("{path} is not in a git repository")))
}

/// Everything the review needs for an audit file (see `AuditState`). Creates the pointer at HEAD the first time.
#[tauri::command]
pub async fn audit_state(db: State<'_, Db>, path: String) -> AppResult<AuditState> {
    let root = trusted_root(&db, &path).await?;
    load_state(&db, &path, &root).await
}

#[derive(Serialize)]
pub struct AuditHead {
    pub head: Option<String>,
    pub reviewed: Option<String>,
}

/// Cheap poll: HEAD and the pointer, no log or blobs.
#[tauri::command]
pub async fn audit_head(db: State<'_, Db>, path: String) -> AppResult<AuditHead> {
    let root = trusted_root(&db, &path).await?;
    let head = head_of(Path::new(&root)).await?;
    let reviewed = reviewed_get(&db.conn(), &canonical_str(&path));
    Ok(AuditHead { head, reviewed })
}

/// The start of the refusal `mark_reviewed` gives when HEAD is not the one the review showed; the
/// frontend recognises it (`HEAD_MOVED` in `review/service.ts`).
pub const HEAD_MOVED: &str = "HEAD moved since this review was drawn";

/// Moves the pointer to HEAD, but only when HEAD is still `expected` (the HEAD the review on screen
/// was computed from): a commit that landed meanwhile has not been seen, so it must not be marked
/// reviewed. Returns the full hash; `None` when the repository has no commits.
pub async fn mark_reviewed(db: &Db, path: &str, expected: &str) -> AppResult<Option<String>> {
    let root = trusted_root(db, path).await?;
    let Some(head) = head_of(Path::new(&root)).await? else { return Ok(None) };
    if head != expected {
        return Err(AppError::Invalid(format!("{HEAD_MOVED} (a newer commit exists); the reviewed mark did not move.")));
    }
    reviewed_set(&db.conn(), &canonical_str(path), &root, &head)?;
    Ok(Some(head))
}

/// Moves the pointer to HEAD ("Mark reviewed up to HEAD", or no changes left) if HEAD is still
/// `expected_head` (see `mark_reviewed`). Returns the full hash.
#[tauri::command]
pub async fn audit_mark_reviewed(db: State<'_, Db>, path: String, expected_head: String) -> AppResult<Option<String>> {
    mark_reviewed(&db, &path, &expected_head).await
}

// ---- reject = revert + commit ----

/// `Rejected in AMark: <reason>` (one line, capped); without a reason just `Rejected in AMark`.
pub fn reject_message(reason: &str) -> String {
    let one: String = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    let one: String = one.chars().take(200).collect();
    if one.is_empty() {
        "Rejected in AMark".into()
    } else {
        format!("Rejected in AMark: {one}")
    }
}

#[derive(Serialize, Debug)]
pub struct RejectCommit {
    pub hash: String,
    pub short: String,
    pub message: String,
}

/// What the user was looking at when they rejected: the rejection is refused when HEAD or the file
/// moved since (a newer commit, an edit in another program).
#[derive(Debug, Clone)]
pub struct RejectGuard {
    /// Full hash of the HEAD the card was built from.
    pub head: String,
    /// `content_hash` of the file on disk the card was built from.
    pub disk_hash: String,
}

/// Puts `original` back after a failed commit, but only when the file still holds `written` (the
/// rejection text): anything else was written by someone else meanwhile and stays. Returns whether it restored.
pub fn restore_if_unchanged(file: &Path, written: &str, original: &str) -> bool {
    match std::fs::read(file) {
        Ok(b) if b == written.as_bytes() => crate::fs::write_atomic(file, original).is_ok(),
        _ => false,
    }
}

/// Writes `new_text` over the file and commits only that file with `Rejected in AMark: <reason>`.
/// Refused (nothing is written) unless HEAD and the file are what `guard` says the user saw, the file
/// on disk is byte for byte what HEAD has and nothing of it is staged: otherwise the commit would
/// carry foreign changes. On a failed commit the file is put back unless it changed again meanwhile.
pub async fn reject_commit(app: Option<&AppHandle>, db: &Db, path: &str, new_text: &str, reason: &str, guard: &RejectGuard) -> AppResult<RejectCommit> {
    let root = trusted_root(db, path).await?;
    let rootp = PathBuf::from(&root);
    let rel = rel_in(&root, path)?;
    let file = crate::fs::canonical_path(Path::new(path));
    let Some(head) = head_of(&rootp).await? else { return Err(AppError::Invalid("this repository has no commits yet".into())) };
    if head != guard.head {
        return Err(AppError::Invalid("HEAD moved since this card was drawn (a newer commit exists); nothing was written. The list has been refreshed: look at it again.".into()));
    }
    let Some(blob) = blob_at(&rootp, &head, &rel).await? else {
        return Err(AppError::Invalid("the file is not tracked at HEAD, so a rejection cannot be committed".into()));
    };
    if std::str::from_utf8(&blob).is_err() {
        return Err(AppError::Invalid("the file is not valid UTF-8; AMark will not rewrite and commit it".into()));
    }
    let disk = std::fs::read(&file)?;
    if crate::fs::content_hash(&disk) != guard.disk_hash {
        return Err(AppError::Invalid("the file changed on disk since this card was drawn; nothing was written. Look at the list again.".into()));
    }
    if disk != blob {
        return Err(AppError::Invalid("the file on disk differs from HEAD (uncommitted changes), so its rejection cannot be committed on its own".into()));
    }
    let staged = git::run(&rootp, &["diff", "--cached", "--name-only", "--no-ext-diff", "--", &rel], TIMEOUT).await?;
    if !staged.ok || !staged.stdout.is_empty() {
        return Err(AppError::Invalid("the file has staged changes; commit or unstage them first".into()));
    }
    let original = String::from_utf8_lossy(&blob).into_owned();
    let note = |t: &str| {
        if let Some(a) = app {
            crate::watch::note_write(a, path, t);
        }
    };
    note(new_text);
    crate::fs::write_atomic(&file, new_text)?;
    let message = reject_message(reason);
    let restore = |why: String| {
        note(&original);
        if !restore_if_unchanged(&file, new_text, &original) {
            return AppError::Other(format!("{why} (the file changed again meanwhile, so it was left as it is)"));
        }
        AppError::Other(why)
    };
    #[cfg(test)]
    git::test_hooks::fire("before-commit");
    let committed = git::run(&rootp, &["commit", "--only", "--quiet", "-m", &message, "--", &rel], TIMEOUT).await;
    #[cfg(test)]
    git::test_hooks::fire("after-commit");
    match committed {
        Err(e) => return Err(restore(e.to_string())),
        Ok(o) if !o.ok => {
            let why = if o.stderr.is_empty() { text_of(&o) } else { o.stderr.clone() };
            return Err(restore(format!("git commit failed: {why}")));
        }
        Ok(_) => {}
    }
    // HEAD may already be another program's commit on top of ours: report and check our own commit,
    // and take it back only while the branch still points at it.
    let Some(ours) = git::own_commit(&rootp, Some(&head)).await? else {
        return Err(AppError::Other("the rejection was committed, but another program moved the branch right after it, so AMark could not check it. Look at `git log`.".into()));
    };
    let short = git::run(&rootp, &["rev-parse", "--short", "--verify", &ours], TIMEOUT).await.map(|o| text_of(&o)).unwrap_or_default();
    let as_path = format!("--path={rel}");
    let want = {
        let tmp = tempfile::NamedTempFile::new()?;
        std::fs::write(tmp.path(), new_text)?;
        let file = tmp.path().display().to_string();
        git::run(&rootp, &["hash-object", &as_path, "--", &file], TIMEOUT).await.map(|o| text_of(&o))?
    };
    let got = git::run(&rootp, &["rev-parse", "--verify", "--quiet", &format!("{ours}:{rel}")], TIMEOUT).await?;
    if !got.ok || text_of(&got) != want {
        // Someone wrote the file between AMark's write and the commit: the commit is not the rejection.
        if git::undo_own_commit(&rootp, Some(&head), &ours).await? {
            return Err(AppError::Other("the file changed while the rejection was being committed; the commit was undone and the file left as it is. Look at it again.".into()));
        }
        return Err(AppError::Other(format!(
            "the file changed while the rejection was being committed, and another commit was made on top of it ({short}) meanwhile, so it was left in place. Check that commit in git."
        )));
    }
    if let Err(e) = Store::memory().record_own_commit(&ours) {
        crate::diag::warn(&format!("could not record the rejection commit {short}: {e}"));
    }
    Ok(RejectCommit { hash: ours, short, message })
}

#[tauri::command]
pub async fn audit_reject_commit(app: AppHandle, db: State<'_, Db>, path: String, new_text: String, reason: Option<String>, head: String, disk_hash: String) -> AppResult<RejectCommit> {
    reject_commit(Some(&app), &db, &path, &new_text, reason.as_deref().unwrap_or(""), &RejectGuard { head, disk_hash }).await
}

// ---- folder summary (sidebar badge) ----

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct AuditFileCount {
    pub path: String,
    pub new_commits: usize,
}

#[derive(Serialize, Debug, Default)]
pub struct AuditSummary {
    /// Git features are enabled for the repository (when `false` the list is empty).
    pub trusted: bool,
    pub root: Option<String>,
    pub files: Vec<AuditFileCount>,
}

/// Commits per file in `<reviewed>..HEAD` from one `git log --name-only` (renames are not followed here).
#[cfg(test)]
fn count_paths(out: &[u8]) -> HashMap<String, usize> {
    count_paths_except(out, &|_| false)
}

/// [`count_paths`] leaving out the commits `skip` names (by full hash).
fn count_paths_except(out: &[u8], skip: &dyn Fn(&str) -> bool) -> HashMap<String, usize> {
    let mut m: HashMap<String, usize> = HashMap::new();
    for block in out.split(|b| *b == 0x1e).skip(1) {
        if block.split(|b| *b == 0).next().is_some_and(|head| skip(String::from_utf8_lossy(head).trim())) {
            continue;
        }
        let mut seen: Vec<String> = Vec::new();
        for p in block.split(|b| *b == 0).skip(1) {
            let p = String::from_utf8_lossy(p.strip_prefix(b"\n").unwrap_or(p)).into_owned();
            if !p.trim().is_empty() && !seen.contains(&p) {
                seen.push(p);
            }
        }
        for p in seen {
            *m.entry(p).or_default() += 1;
        }
    }
    m
}

fn is_markdown(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

/// The audit files under `folder` (policy + front matter) as absolute paths with their root-relative names.
fn audit_files(folder: &Path, root: &Path) -> Vec<(PathBuf, String)> {
    let loaded = policy::load_policy(root);
    let mut out = Vec::new();
    for (n, entry) in ignore::WalkBuilder::new(folder).build().filter_map(Result::ok).enumerate() {
        if n > MAX_SUMMARY_FILES * 4 || out.len() >= MAX_SUMMARY_FILES {
            break;
        }
        let p = entry.path();
        if !entry.file_type().is_some_and(|t| t.is_file()) || !is_markdown(p) {
            continue;
        }
        let file = crate::fs::canonical_path(p);
        let fm = policy::frontmatter_mode(&policy::read_head(&file));
        let info = policy::resolve_in(&file, Some((root, true)), Some(&loaded), fm);
        if info.mode == Mode::Audit {
            if let Some(rel) = info.rel {
                out.push((file, rel));
            }
        }
    }
    out
}

#[tauri::command]
pub async fn audit_summary(db: State<'_, Db>, folder: String) -> AppResult<AuditSummary> {
    let Some(root) = git::top_level(&folder).await? else { return Ok(AuditSummary::default()) };
    if !git::is_trusted(&db.conn(), &root) {
        return Ok(AuditSummary { trusted: false, root: Some(root), files: vec![] });
    }
    summarise(&db, &folder, &root).await
}

pub async fn summarise(db: &Db, folder: &str, root: &str) -> AppResult<AuditSummary> {
    let rootp = PathBuf::from(root);
    let mut res = AuditSummary { trusted: true, root: Some(root.to_owned()), files: vec![] };
    let Some(head) = head_of(&rootp).await? else { return Ok(res) };
    let files = audit_files(Path::new(folder), &rootp);
    // Pointers: a file seen for the first time starts at HEAD, so nothing old floods the review.
    let mut by_pointer: HashMap<String, Vec<(PathBuf, String)>> = HashMap::new();
    {
        let conn = db.conn();
        for (file, rel) in files {
            let key = file.display().to_string();
            let reviewed = match reviewed_get(&conn, &key) {
                Some(r) => r,
                None => {
                    reviewed_set(&conn, &key, root, &head)?;
                    head.clone()
                }
            };
            by_pointer.entry(reviewed).or_default().push((file, rel));
        }
    }
    for (reviewed, group) in by_pointer {
        let mut counts = HashMap::new();
        if reviewed != head {
            let range = format!("{reviewed}..HEAD");
            let n = format!("-n{MAX_SUMMARY_LOG}");
            let o = git::run(&rootp, &["log", &n, "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--format=%x1e%H", &range], TIMEOUT).await?;
            if o.ok {
                let memory = Store::memory();
                counts = count_paths_except(&o.stdout, &|hash| memory.is_own_commit(hash));
            } else {
                // The pointer is gone (history rewritten): start over from HEAD.
                let conn = db.conn();
                for (file, _) in &group {
                    reviewed_set(&conn, &file.display().to_string(), root, &head)?;
                }
            }
        }
        for (file, rel) in group {
            res.files.push(AuditFileCount { path: file.display().to_string(), new_commits: counts.get(&rel).copied().unwrap_or(0) });
        }
    }
    res.files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(res)
}

#[cfg(test)]
mod tests;
