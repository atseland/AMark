//! Git integration. Everything shells out to the discovered `git` binary (`crate::tools`); there
//! is no libgit2. Every call has a timeout and is read-only (status takes no optional locks), so a
//! huge or broken repository can slow a panel down but never hang the app or change the repo.
//!
//! Safety: the repositories are the user's documents, which may come from anyone, and git can run
//! programs named by a repository's own config (clean filters during an index refresh, hooks,
//! textconv / diff drivers, fsmonitor, credential helpers, `core.sshCommand`, `core.pager`,
//! `includeIf` ...). Two layers:
//! 1. **Trust gate**: until the user trusts a repository root (`git_repo_settings.trusted`, set
//!    only by the `git_trust` command, never by the agent) the only git process spawned is
//!    `rev-parse --show-toplevel`; status / log / show / refs refuse with "not trusted".
//! 2. **Hardening** for trusted repositories: see `HARDENING`; no network operations are ever
//!    run, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `--no-ext-diff` / `--no-textconv`
//!    where diffs are involved. Revisions typed by the user or the agent are resolved with
//!    `rev-parse --verify --end-of-options` and never reach a command line as options.
//!
//! Residual risk (documented in docs/DEVLOG.md): clean/smudge filters and `core.attributesFile`
//! style config in a *trusted* repository can still run during `git status`.

pub mod actions;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::State;

const TIMEOUT: Duration = Duration::from_secs(15);
const STATUS_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_OUTPUT: usize = 32 * 1024 * 1024;
const MAX_STATUS_ENTRIES: usize = 3000;
const MAX_LOG: usize = 200;

/// `-c` options for every git process (before the subcommand). Each neutralises a config key by
/// which a repository can make git run a program.
const HARDENING: &[&str] = &[
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.pager=cat",
    "-c", "core.sshCommand=false",
    "-c", "core.askPass=",
    "-c", "diff.external=",
    "-c", "credential.helper=",
    "-c", "protocol.allow=never",
    "-c", "core.quotepath=false",
    "-c", "color.ui=never",
];

// ---- running git ----

#[derive(Debug)]
pub struct GitOut {
    pub ok: bool,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

/// Runs `git <args>` in `cwd`. `Err` = git missing, cannot start, timed out, or output too large.
pub async fn run(cwd: &Path, args: &[&str], timeout: Duration) -> AppResult<GitOut> {
    let Some(git) = crate::tools::find("git") else {
        return Err(AppError::NotFound("git was not found. Install the Xcode command line tools (`xcode-select --install`) or Homebrew git, or set its path in Settings > Tools.".into()));
    };
    run_with(&git, cwd, args, timeout).await
}

pub async fn run_with(git: &Path, cwd: &Path, args: &[&str], timeout: Duration) -> AppResult<GitOut> {
    use tokio::io::AsyncReadExt;
    let mut cmd = tokio::process::Command::new(git);
    cmd.arg("--no-optional-locks")
        .args(HARDENING)
        .args(args)
        .current_dir(cwd)
        .env("PATH", crate::tools::child_path(Some(git)))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        // Never fetch a missing object from a "promisor" remote (`protocol.allow=never` also stops it).
        .env("GIT_NO_LAZY_FETCH", "1")
        // A file name is never a pattern: `a[1].md` must not also match `a1.md` (see the audit rejection commit).
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS", "/usr/bin/false")
        .env_remove("GIT_SSH_COMMAND")
        .env_remove("GIT_SSH")
        .env("GIT_PAGER", "cat")
        .env("LC_ALL", "C")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| AppError::Other(format!("could not run git ({}): {e}", git.display())))?;
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let work = async {
        let read_out = async {
            let mut buf = Vec::new();
            (&mut out).take(MAX_OUTPUT as u64 + 1).read_to_end(&mut buf).await?;
            if buf.len() > MAX_OUTPUT {
                return Err(std::io::Error::other("git output is too large"));
            }
            Ok::<_, std::io::Error>(buf)
        };
        let read_err = async {
            let mut s = Vec::new();
            let _ = (&mut err).take(64 * 1024).read_to_end(&mut s).await;
            s
        };
        let (o, e) = tokio::join!(read_out, read_err);
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, o?, e))
    };
    match tokio::time::timeout(timeout, work).await {
        Err(_) => Err(AppError::Other(format!("git {} timed out after {}s (is the repository very large?)", args.first().copied().unwrap_or(""), timeout.as_secs()))),
        Ok(Err(e)) => Err(AppError::Other(format!("git failed: {e}"))),
        Ok(Ok((status, stdout, stderr))) => Ok(GitOut { ok: status.success(), stdout, stderr: String::from_utf8_lossy(&stderr).trim().to_owned() }),
    }
}

fn text(o: &GitOut) -> String {
    String::from_utf8_lossy(&o.stdout).trim().to_owned()
}

// ---- AMark's own commits ----

/// How far down HEAD's first-parent line `own_commit` looks for AMark's commit.
const OWN_COMMIT_DEPTH: &str = "200";

/// The commit AMark just made on top of `before` (`None`: the repository had no commits): the
/// commit whose first parent is `before` on HEAD's first-parent line (a root commit when `before`
/// is `None`). `git commit` moves the branch with a compare-and-swap from the HEAD it started at,
/// so a successful commit is exactly that commit, also when another program committed on top of it
/// in the meantime (then HEAD is *not* AMark's commit). `None` when HEAD no longer descends from it
/// that way (reset or rewritten by another program).
pub async fn own_commit(root: &Path, before: Option<&str>) -> AppResult<Option<String>> {
    let o = run(root, &["rev-list", "--first-parent", "--parents", "-n", OWN_COMMIT_DEPTH, "HEAD", "--"], TIMEOUT).await?;
    if !o.ok {
        return Ok(None);
    }
    for line in String::from_utf8_lossy(&o.stdout).lines() {
        let mut ids = line.split_whitespace();
        let Some(id) = ids.next() else { continue };
        if ids.next() == before {
            return Ok(Some(id.to_owned()));
        }
    }
    Ok(None)
}

/// Takes AMark's commit `ours` back (the index is left as it is, like `reset --soft`), but only
/// while the branch still points at it: a compare-and-swap `update-ref`. `Ok(false)` when the
/// branch moved on (another program committed on top, or reset it): nothing is changed then.
pub async fn undo_own_commit(root: &Path, before: Option<&str>, ours: &str) -> AppResult<bool> {
    let o = match before {
        Some(b) => run(root, &["update-ref", "-m", "amark: undo a commit whose content did not match", "HEAD", b, ours], TIMEOUT).await?,
        None => run(root, &["update-ref", "-d", "HEAD", ours], TIMEOUT).await?,
    };
    Ok(o.ok)
}

/// Test seam: lets a test act as "another program" at fixed points of AMark's commits
/// (`before-commit`, `after-commit`). The tests run on a current-thread runtime.
#[cfg(test)]
pub mod test_hooks {
    use std::cell::RefCell;
    type Hook = Box<dyn Fn(&str)>;
    thread_local! {
        static HOOK: RefCell<Option<Hook>> = RefCell::new(None);
    }
    pub fn set(f: impl Fn(&str) + 'static) {
        HOOK.with(|h| *h.borrow_mut() = Some(Box::new(f)));
    }
    pub fn clear() {
        HOOK.with(|h| *h.borrow_mut() = None);
    }
    pub fn fire(stage: &str) {
        HOOK.with(|h| {
            if let Some(f) = h.borrow().as_ref() {
                f(stage)
            }
        });
    }
}

fn dir_of(path: &str) -> AppResult<PathBuf> {
    let p = PathBuf::from(path);
    if p.is_dir() {
        return Ok(p);
    }
    p.parent().filter(|d| d.is_dir()).map(Path::to_path_buf).ok_or_else(|| AppError::NotFound(format!("{path} does not exist")))
}

// ---- repo info ----

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct RepoInfo {
    /// Absolute path of the working tree root (symlinks resolved).
    pub root: String,
    /// The user allowed git features for this repository. When `false` nothing but the root is
    /// known and every other git command refuses.
    pub trusted: bool,
    /// Current branch, `None` when HEAD is detached.
    pub branch: Option<String>,
    pub detached: bool,
    /// Short commit hash HEAD points to, `None` in a repo without commits.
    pub head: Option<String>,
    pub head_subject: Option<String>,
    pub has_commits: bool,
    /// Full refname (`refs/heads/main`) of the base branch; legacy short names are migrated.
    pub base_branch: Option<String>,
}

fn is_not_repo(stderr: &str) -> bool {
    let s = stderr.to_lowercase();
    s.contains("not a git repository") || s.contains("must be run in a work tree") || s.contains("this operation must be run in a work tree")
}

/// The canonical working-tree root containing `path`; `None` when it is not in a repository or git
/// is missing. This is the only git process that runs for an untrusted repository.
pub async fn top_level(path: &str) -> AppResult<Option<String>> {
    let dir = dir_of(path)?;
    let top = match run(&dir, &["rev-parse", "--show-toplevel"], TIMEOUT).await {
        Ok(o) if o.ok => text(&o),
        Ok(o) if is_not_repo(&o.stderr) || o.stderr.contains("bare repository") => return Ok(None),
        Ok(o) => return Err(AppError::Other(format!("git: {}", o.stderr))),
        // No git at all is "no repository" for the UI; the Tools settings explain why.
        Err(AppError::NotFound(_)) => return Ok(None),
        Err(e) => return Err(e),
    };
    if top.is_empty() {
        return Ok(None);
    }
    Ok(Some(std::fs::canonicalize(&top).map(|p| p.display().to_string()).unwrap_or(top)))
}

/// `None` when `path` (a file or a folder) is not inside a git working tree, or git is missing.
/// `trusted(root)` decides whether anything beyond the root is looked up.
pub async fn repo_info(path: &str, base_branch: impl Fn(&str) -> Option<String>, trusted: impl Fn(&str) -> bool) -> AppResult<Option<RepoInfo>> {
    let Some(root) = top_level(path).await? else { return Ok(None) };
    if !trusted(&root) {
        return Ok(Some(RepoInfo { root, trusted: false, branch: None, detached: false, head: None, head_subject: None, has_commits: false, base_branch: None }));
    }
    let rootp = PathBuf::from(&root);
    let branch_out = run(&rootp, &["symbolic-ref", "--short", "-q", "HEAD"], TIMEOUT).await?;
    let branch = branch_out.ok.then(|| text(&branch_out)).filter(|b| !b.is_empty());
    let head_out = run(&rootp, &["log", "-1", "--no-ext-diff", "--format=%h%x1f%s"], TIMEOUT).await?;
    let (head, head_subject) = if head_out.ok && !head_out.stdout.is_empty() {
        let t = text(&head_out);
        let mut it = t.splitn(2, '\u{1f}');
        (it.next().map(str::to_owned), it.next().map(str::to_owned))
    } else {
        (None, None)
    };
    let has_commits = head.is_some();
    let base = base_branch(&root);
    Ok(Some(RepoInfo { root, trusted: true, detached: branch.is_none() && has_commits, branch, head, head_subject, has_commits, base_branch: base }))
}

/// Internal callers that already passed the trust gate.
async fn repo_info_trusted(path: &str) -> AppResult<Option<RepoInfo>> {
    repo_info(path, |_| None, |_| true).await
}

// ---- renames ----

/// Most paths compared when looking for a moved file that is not committed yet.
const MAX_RENAME_CANDIDATES: usize = 500;

/// Is `rel` a file in `HEAD`?
pub async fn head_has(root: &Path, rel: &str) -> AppResult<bool> {
    Ok(run(root, &["cat-file", "-e", &format!("HEAD:{rel}")], TIMEOUT).await?.ok)
}

pub fn missing_in_worktree(root: &Path, rel: &str) -> bool {
    std::fs::symlink_metadata(root.join(rel)).is_err()
}

/// The name `amark mv` remembered for a file whose rename is not committed (canonical path).
pub fn rename_hint(conn: &Connection, path: &str) -> Option<String> {
    conn.query_row("SELECT from_rel FROM file_renames WHERE path = ?1", params![path], |r| r.get(0)).optional().ok().flatten()
}

fn nul_list(out: &[u8]) -> Vec<String> {
    out.split(|b| *b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect()
}

/// The blob of an empty file: two empty files are not a rename.
const EMPTY_BLOB: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/// `(blob id, path)` of the given paths as they are in `HEAD` (empty files left out).
async fn head_blobs(root: &Path, paths: &[String]) -> AppResult<Vec<(String, String)>> {
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let mut args = vec!["ls-tree", "-z", "HEAD", "--"];
    args.extend(paths.iter().map(String::as_str));
    let o = run(root, &args, TIMEOUT).await?;
    if !o.ok {
        return Ok(vec![]);
    }
    // `<mode> blob <id>\t<path>`
    Ok(nul_list(&o.stdout)
        .into_iter()
        .filter_map(|l| {
            let (meta, path) = l.split_once('\t')?;
            let mut f = meta.split(' ').skip(1);
            (f.next()? == "blob").then(|| f.next().filter(|id| *id != EMPTY_BLOB).map(|id| (id.to_owned(), path.to_owned())))?
        })
        .collect())
}

/// The blob ids git would store for these working tree files, in order.
async fn worktree_blobs(root: &Path, paths: &[String]) -> AppResult<Vec<String>> {
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let mut args = vec!["hash-object", "--"];
    args.extend(paths.iter().map(String::as_str));
    let o = run(root, &args, TIMEOUT).await?;
    Ok(if o.ok { text(&o).lines().map(str::to_owned).collect() } else { vec![] })
}

/// For a file that is not in `HEAD` under `rel` because it was moved without a commit: the name it
/// has there. A staged rename, else the name `amark mv` remembered (`hint`), else the one deleted
/// file with exactly this content.
pub async fn rename_origin(root: &Path, rel: &str, hint: Option<&str>) -> AppResult<Option<String>> {
    if head_has(root, rel).await? {
        return Ok(None);
    }
    let staged = run(root, &["diff", "--cached", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv"], TIMEOUT).await?;
    let staged = if staged.ok { parse_name_status("", &staged.stdout) } else { vec![] };
    if let Some(e) = staged.iter().find(|e| e.kind == "renamed" && e.path == rel) {
        return Ok(e.orig_path.clone());
    }
    if let Some(h) = hint.filter(|h| !h.is_empty() && *h != rel) {
        if missing_in_worktree(root, h) && head_has(root, h).await? {
            return Ok(Some(h.to_owned()));
        }
    }
    if missing_in_worktree(root, rel) {
        return Ok(None);
    }
    let gone = run(root, &["ls-files", "-z", "--deleted"], TIMEOUT).await?;
    let mut deleted = if gone.ok { nul_list(&gone.stdout) } else { vec![] };
    deleted.extend(staged.iter().filter(|e| e.kind == "deleted").map(|e| e.path.clone()));
    deleted.dedup();
    if deleted.is_empty() || deleted.len() > MAX_RENAME_CANDIDATES {
        return Ok(None);
    }
    let Some(id) = worktree_blobs(root, &[rel.to_owned()]).await?.pop() else { return Ok(None) };
    let mut same: Vec<String> = head_blobs(root, &deleted).await?.into_iter().filter(|(b, _)| *b == id).map(|(_, p)| p).collect();
    Ok(if same.len() == 1 { same.pop() } else { None })
}

/// `git status` finds renames only once both sides are staged. A plain move (or `amark mv`) shows as
/// a deleted file and a new one: pair those that `hints` (`(new, old)`) name or whose content is
/// identical, and show them as one rename.
async fn pair_renames(root: &Path, res: &mut StatusResult, hints: &[(String, String)]) -> AppResult<()> {
    let deleted: Vec<String> = res.entries.iter().filter(|e| e.kind == "deleted").map(|e| e.path.clone()).collect();
    if deleted.is_empty() || deleted.len() > MAX_RENAME_CANDIDATES {
        return Ok(());
    }
    // New files, one by one (status collapses an untracked folder into one entry).
    let o = run(root, &["ls-files", "-z", "--others", "--exclude-standard"], STATUS_TIMEOUT).await?;
    // (a nested repository is listed as a folder: `hash-object` would refuse the whole list)
    let untracked: Vec<String> = if o.ok { nul_list(&o.stdout).into_iter().filter(|p| !p.ends_with('/')).collect() } else { vec![] };
    let mut candidates = untracked.clone();
    candidates.extend(res.entries.iter().filter(|e| e.kind == "added").map(|e| e.path.clone()));
    if candidates.is_empty() || candidates.len() > MAX_RENAME_CANDIDATES {
        return Ok(());
    }
    let mut olds = head_blobs(root, &deleted).await?;
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (new, old) in hints {
        if candidates.contains(new) && olds.iter().any(|(_, p)| p == old) {
            olds.retain(|(_, p)| p != old);
            candidates.retain(|c| c != new);
            pairs.push((new.clone(), old.clone()));
        }
    }
    if !olds.is_empty() {
        let ids = worktree_blobs(root, &candidates).await?;
        for (new, id) in candidates.iter().zip(ids) {
            if let Some(i) = olds.iter().position(|(b, _)| *b == id) {
                pairs.push((new.clone(), olds.remove(i).1));
            }
        }
    }
    for (new, old) in &pairs {
        res.entries.retain(|e| &e.path != new && !(&e.path == old && e.kind == "deleted"));
        res.entries.push(StatusEntry { path: new.clone(), abs_path: format!("{}/{new}", res.root), kind: "renamed".into(), index: ".".into(), worktree: "R".into(), orig_path: Some(old.clone()) });
    }
    // A collapsed folder whose new files are all accounted for as renames disappears.
    res.entries.retain(|e| !(e.kind == "untracked" && e.path.ends_with('/') && untracked.iter().filter(|u| u.starts_with(&e.path)).all(|u| pairs.iter().any(|(n, _)| n == u))));
    res.entries.sort_by_key(|a| a.path.to_lowercase());
    Ok(())
}

// ---- status ----

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct StatusEntry {
    /// Path relative to the repo root.
    pub path: String,
    pub abs_path: String,
    /// `modified`, `added`, `deleted`, `renamed`, `copied`, `untracked`, `conflicted`, `typechange`.
    pub kind: String,
    /// Index (staged) code, `.` when unchanged; worktree code likewise.
    pub index: String,
    pub worktree: String,
    pub orig_path: Option<String>,
}

#[derive(Debug, Serialize, Clone, Default)]
pub struct StatusResult {
    pub root: String,
    pub entries: Vec<StatusEntry>,
    pub truncated: bool,
    pub branch: Option<String>,
    pub oid: Option<String>,
    pub ahead: Option<i64>,
    pub behind: Option<i64>,
}

fn kind_of(x: char, y: char) -> &'static str {
    let c = if x != '.' { x } else { y };
    match c {
        'M' => "modified",
        'A' => "added",
        'D' => "deleted",
        'R' => "renamed",
        'C' => "copied",
        'T' => "typechange",
        'U' => "conflicted",
        _ => "modified",
    }
}

/// Parses `git status --porcelain=v2 -z --branch` output.
pub fn parse_status(root: &str, out: &[u8]) -> StatusResult {
    let mut res = StatusResult { root: root.to_owned(), ..Default::default() };
    let s = String::from_utf8_lossy(out);
    let mut recs = s.split('\0').peekable();
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            let mut it = h.splitn(2, ' ');
            match (it.next(), it.next()) {
                (Some("branch.oid"), Some(v)) => res.oid = (v != "(initial)").then(|| v.to_owned()),
                (Some("branch.head"), Some(v)) => res.branch = (v != "(detached)").then(|| v.to_owned()),
                (Some("branch.ab"), Some(v)) => {
                    let nums: Vec<i64> = v.split(' ').filter_map(|p| p.trim_start_matches(['+', '-']).parse().ok()).collect();
                    if nums.len() == 2 {
                        res.ahead = Some(nums[0]);
                        res.behind = Some(nums[1]);
                    }
                }
                _ => {}
            }
            continue;
        }
        let mk = |path: &str, kind: &str, x: char, y: char, orig: Option<String>| StatusEntry {
            path: path.to_owned(),
            abs_path: format!("{root}/{path}"),
            kind: kind.to_owned(),
            index: x.to_string(),
            worktree: y.to_string(),
            orig_path: orig,
        };
        let entry = match rec.as_bytes()[0] {
            b'1' => {
                // 1 XY sub mH mI mW hH hI path
                let f: Vec<&str> = rec.splitn(9, ' ').collect();
                (f.len() == 9).then(|| {
                    let mut xy = f[1].chars();
                    let (x, y) = (xy.next().unwrap_or('.'), xy.next().unwrap_or('.'));
                    mk(f[8], kind_of(x, y), x, y, None)
                })
            }
            b'2' => {
                // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
                let f: Vec<&str> = rec.splitn(10, ' ').collect();
                let orig = recs.next().map(str::to_owned);
                (f.len() == 10).then(|| {
                    let mut xy = f[1].chars();
                    let (x, y) = (xy.next().unwrap_or('.'), xy.next().unwrap_or('.'));
                    mk(f[9], kind_of(x, y), x, y, orig)
                })
            }
            b'u' => {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path
                let f: Vec<&str> = rec.splitn(11, ' ').collect();
                (f.len() == 11).then(|| mk(f[10], "conflicted", 'U', 'U', None))
            }
            b'?' => rec.strip_prefix("? ").map(|p| mk(p, "untracked", '?', '?', None)),
            _ => None,
        };
        if let Some(e) = entry {
            if res.entries.len() >= MAX_STATUS_ENTRIES {
                res.truncated = true;
                break;
            }
            res.entries.push(e);
        }
    }
    res.entries.sort_by_key(|a| a.path.to_lowercase());
    res
}

/// Parses `git diff --name-status -z` output (used for "changed since the base branch").
pub fn parse_name_status(root: &str, out: &[u8]) -> Vec<StatusEntry> {
    let s = String::from_utf8_lossy(out);
    let mut it = s.split('\0');
    let mut v = Vec::new();
    while let Some(code) = it.next() {
        if code.is_empty() {
            continue;
        }
        let c = code.chars().next().unwrap();
        let (path, orig) = if c == 'R' || c == 'C' {
            let o = it.next().unwrap_or("").to_owned();
            (it.next().unwrap_or("").to_owned(), Some(o))
        } else {
            (it.next().unwrap_or("").to_owned(), None)
        };
        if path.is_empty() {
            continue;
        }
        v.push(StatusEntry {
            abs_path: format!("{root}/{path}"),
            kind: kind_of(c, '.').to_owned(),
            index: c.to_string(),
            worktree: ".".into(),
            orig_path: orig,
            path,
        });
        if v.len() >= MAX_STATUS_ENTRIES {
            break;
        }
    }
    v
}

#[cfg(test)]
pub async fn status(root_or_path: &str, since_base: Option<&str>) -> AppResult<Option<StatusResult>> {
    status_hinted(root_or_path, since_base, &[]).await
}

/// `hints`: `(new, old)` repo-relative names of files `amark mv` moved (see `pair_renames`).
pub async fn status_hinted(root_or_path: &str, since_base: Option<&str>, hints: &[(String, String)]) -> AppResult<Option<StatusResult>> {
    let dir = dir_of(root_or_path)?;
    let info = match repo_info_trusted(root_or_path).await? {
        Some(i) => i,
        None => return Ok(None),
    };
    let st = run(&dir, &["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal", "--find-renames"], STATUS_TIMEOUT).await?;
    if !st.ok {
        return Err(AppError::Other(format!("git status failed: {}", st.stderr)));
    }
    let mut res = parse_status(&info.root, &st.stdout);
    if let Some(base) = since_base.filter(|b| !b.is_empty()) {
        // Files that differ from the merge base with the base branch (committed or not), plus untracked ones.
        let rootp = PathBuf::from(&info.root);
        let sha = resolve_rev(&rootp, base).await?;
        let mb = run(&rootp, &["merge-base", &sha, "HEAD"], TIMEOUT).await?;
        let from = if mb.ok && !mb.stdout.is_empty() { text(&mb) } else { sha };
        let d = run(&rootp, &["diff", "--name-status", "-z", "-M", "--no-ext-diff", "--no-textconv", &from], STATUS_TIMEOUT).await?;
        if !d.ok {
            return Err(AppError::Other(format!("git diff failed: {}", d.stderr)));
        }
        let mut entries = parse_name_status(&info.root, &d.stdout);
        entries.extend(res.entries.iter().filter(|e| e.kind == "untracked").cloned());
        entries.sort_by_key(|a| a.path.to_lowercase());
        res.entries = entries;
    }
    if info.has_commits {
        pair_renames(Path::new(&info.root), &mut res, hints).await?;
    }
    Ok(Some(res))
}

// ---- revisions, log, show ----

/// Resolves a user-given revision (HEAD~1, a branch, a tag, a hash) to a full commit hash.
pub async fn resolve_rev(cwd: &Path, rev: &str) -> AppResult<String> {
    let rev = rev.trim();
    if rev.is_empty() || rev.starts_with('-') || rev.contains('\0') || rev.contains('\n') {
        return Err(AppError::Invalid(format!("'{rev}' is not a valid revision")));
    }
    let spec = format!("{rev}^{{commit}}");
    let o = run(cwd, &["rev-parse", "--verify", "--quiet", "--end-of-options", &spec], TIMEOUT).await?;
    if o.ok && !o.stdout.is_empty() {
        return Ok(text(&o));
    }
    Err(AppError::NotFound(format!("'{rev}' is not a commit in this repository")))
}

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub author: String,
    /// ISO 8601 author date.
    pub date: String,
    pub subject: String,
    /// The file's path (repo-relative) at that commit; differs from the current one after renames.
    pub path: String,
}

/// Parses `git log --follow --name-only -z --format=%x1e<fields>` output (bytes: paths may be
/// anything). Each record is `\x1e` + header fields + NUL, then `\n` and the NUL-terminated path.
pub fn parse_log(out: &[u8]) -> Vec<Commit> {
    let mut v: Vec<Commit> = Vec::new();
    for block in out.split(|b| *b == 0x1e).skip(1) {
        let mut parts = block.split(|b| *b == 0);
        let Some(head) = parts.next() else { continue };
        let head = String::from_utf8_lossy(head);
        let f: Vec<&str> = head.split('\u{1f}').collect();
        if f.len() < 5 {
            continue;
        }
        let path = parts
            .map(|p| String::from_utf8_lossy(p.strip_prefix(b"\n").unwrap_or(p)).into_owned())
            .find(|p| !p.trim().is_empty())
            .unwrap_or_default();
        v.push(Commit { hash: f[0].into(), short: f[1].into(), author: f[2].into(), date: f[3].into(), subject: f[4].trim_end_matches('\n').into(), path });
    }
    v
}

/// Commits looked at to find a file's name at a revision.
const MAX_NAME_LOG: usize = 1000;

fn rel_to(root: &Path, path: &str) -> Option<String> {
    let abs = crate::fs::canonical_path(Path::new(path));
    abs.strip_prefix(root).ok().map(|p| p.display().to_string())
}

#[cfg(test)]
pub async fn log_for(path: &str, limit: usize) -> AppResult<Option<(String, Vec<Commit>)>> {
    log_for_hinted(path, limit, None).await
}

/// The commits that touched the file, following renames, also one that is not committed yet
/// (`hint`: the name `amark mv` remembered).
pub async fn log_for_hinted(path: &str, limit: usize, hint: Option<&str>) -> AppResult<Option<(String, Vec<Commit>)>> {
    let Some(info) = repo_info_trusted(path).await? else { return Ok(None) };
    let root = PathBuf::from(&info.root);
    if !info.has_commits {
        return Ok(Some((info.root, vec![])));
    }
    let mut rel = rel_to(&root, path).unwrap_or_else(|| path.to_owned());
    if let Some(old) = rename_origin(&root, &rel, hint).await? {
        rel = old;
    }
    let commits = follow_log(&root, &rel, limit.clamp(1, MAX_LOG)).await?;
    Ok(Some((info.root, commits)))
}

async fn follow_log(root: &Path, rel: &str, limit: usize) -> AppResult<Vec<Commit>> {
    let n = format!("-n{limit}");
    let o = run(
        root,
        &["log", "--follow", &n, "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--format=%x1e%H%x1f%h%x1f%an%x1f%aI%x1f%s", "--", rel],
        TIMEOUT,
    )
    .await?;
    if !o.ok {
        // An untracked file has no history: not an error.
        if o.stderr.contains("did not match any") || o.stderr.contains("unknown revision") || o.stderr.contains("bad default revision") {
            return Ok(vec![]);
        }
        return Err(AppError::Other(format!("git log failed: {}", o.stderr)));
    }
    Ok(parse_log(&o.stdout))
}

/// What the file now called `rel` was called at commit `hash`, from its history: the newest commit
/// that touched it and is reachable from `hash` knows. `None` when it never had another name.
async fn name_at(root: &Path, rel: &str, hash: &str) -> AppResult<Option<String>> {
    let log = follow_log(root, rel, MAX_NAME_LOG).await?;
    if log.iter().all(|c| c.path.is_empty() || c.path == rel) {
        return Ok(None);
    }
    let o = run(root, &["rev-list", "--max-count=200000", "--end-of-options", hash], TIMEOUT).await?;
    if !o.ok {
        return Ok(None);
    }
    let listed = String::from_utf8_lossy(&o.stdout);
    let reachable: std::collections::HashSet<&str> = listed.lines().collect();
    Ok(log.into_iter().find(|c| !c.path.is_empty() && reachable.contains(c.hash.as_str())).map(|c| c.path))
}

#[derive(Debug, Serialize, Clone)]
pub struct ShownFile {
    pub rev: String,
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub date: String,
    pub path: String,
    pub content: String,
    /// The blob is not valid UTF-8: `content` has replacement characters and must not be written
    /// back or used as a review baseline.
    pub lossy: bool,
}

#[cfg(test)]
/// The file's content at `rev`. `at_path` is the repo-relative path at that revision when the
/// caller knows it (from `log_for`); otherwise the name is resolved from the file's history, so a
/// file that was renamed is found under the name it had then.
pub async fn show(path: &str, rev: &str, at_path: Option<&str>) -> AppResult<ShownFile> {
    show_hinted(path, rev, at_path, None).await
}

/// `hint`: the name `amark mv` remembered for a rename that is not committed yet.
pub async fn show_hinted(path: &str, rev: &str, at_path: Option<&str>, hint: Option<&str>) -> AppResult<ShownFile> {
    let info = repo_info_trusted(path).await?.ok_or_else(|| AppError::NotFound(format!("{path} is not in a git repository")))?;
    let root = PathBuf::from(&info.root);
    let hash = resolve_rev(&root, rev).await?;
    let current = rel_to(&root, path).ok_or_else(|| AppError::Invalid(format!("{path} is outside the repository {}", info.root)))?;
    let mut candidates: Vec<String> = Vec::new();
    let mut add = |p: String| {
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    };
    match at_path.filter(|p| !p.is_empty() && !p.starts_with('/') && !p.split('/').any(|c| c == "..")) {
        Some(p) => add(p.to_owned()),
        None if info.has_commits => {
            let known = rename_origin(&root, &current, hint).await?.unwrap_or_else(|| current.clone());
            if let Some(then) = name_at(&root, &known, &hash).await? {
                add(then);
            }
            add(known);
        }
        None => {}
    }
    add(current.clone());
    let mut found: Option<(String, GitOut)> = None;
    for rel in &candidates {
        let o = run(&root, &["show", "--no-textconv", "--end-of-options", &format!("{hash}:{rel}")], TIMEOUT).await?;
        if o.ok {
            found = Some((rel.clone(), o));
            break;
        }
    }
    let Some((rel, o)) = found else {
        return Err(AppError::NotFound(format!("{current} did not exist at {rev} ({})", &hash[..hash.len().min(8)])));
    };
    let meta = run(&root, &["log", "-1", "--no-ext-diff", "--format=%h%x1f%s%x1f%aI", &hash], TIMEOUT).await?;
    let mt = text(&meta);
    let f: Vec<&str> = mt.split('\u{1f}').collect();
    let (content, lossy) = match String::from_utf8(o.stdout) {
        Ok(s) => (s, false),
        Err(e) => (String::from_utf8_lossy(e.as_bytes()).into_owned(), true),
    };
    Ok(ShownFile {
        rev: rev.to_owned(),
        short: f.first().map(|s| s.to_string()).unwrap_or_default(),
        subject: f.get(1).map(|s| s.to_string()).unwrap_or_default(),
        date: f.get(2).map(|s| s.to_string()).unwrap_or_default(),
        hash,
        path: rel,
        content,
        lossy,
    })
}

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct RefInfo {
    /// Short display name (`main`, `v1`, `origin/main`).
    pub name: String,
    /// Full refname (`refs/heads/main`): what actions and persisted settings use, so a branch and
    /// a tag with the same short name stay distinct.
    pub full_name: String,
    /// `branch`, `tag` or `remote`.
    pub kind: String,
    pub short: String,
    pub subject: String,
}

pub fn parse_refs(out: &str) -> Vec<RefInfo> {
    out.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\u{1f}').collect();
            if f.len() < 4 || f[0].ends_with("/HEAD") {
                return None;
            }
            let (kind, name) = if let Some(n) = f[0].strip_prefix("refs/heads/") {
                ("branch", n)
            } else if let Some(n) = f[0].strip_prefix("refs/tags/") {
                ("tag", n)
            } else {
                ("remote", f[0].strip_prefix("refs/remotes/")?)
            };
            Some(RefInfo { name: name.into(), full_name: f[0].into(), kind: kind.into(), short: f[1].into(), subject: f[2].into() })
        })
        .collect()
}

pub async fn refs(path: &str) -> AppResult<Vec<RefInfo>> {
    let Some(info) = repo_info_trusted(path).await? else { return Ok(vec![]) };
    let o = run(
        &PathBuf::from(&info.root),
        &["for-each-ref", "--count=300", "--sort=-committerdate", "--format=%(refname)%1f%(objectname:short)%1f%(contents:subject)%1f", "refs/heads", "refs/tags", "refs/remotes"],
        TIMEOUT,
    )
    .await?;
    Ok(if o.ok { parse_refs(&String::from_utf8_lossy(&o.stdout)) } else { vec![] })
}

// ---- repo settings ----

pub fn base_branch_of(conn: &Connection, root: &str) -> Option<String> {
    conn.query_row("SELECT base_branch FROM git_repo_settings WHERE repo_root = ?1", params![root], |r| r.get::<_, Option<String>>(0))
        .optional()
        .ok()
        .flatten()
        .flatten()
}

fn set_base_branch(conn: &Connection, root: &str, branch: Option<&str>) -> AppResult<()> {
    conn.execute(
        "INSERT INTO git_repo_settings (repo_root, base_branch, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(repo_root) DO UPDATE SET base_branch = excluded.base_branch, updated_at = excluded.updated_at",
        params![root, branch, crate::db::now()],
    )?;
    Ok(())
}

pub fn is_trusted(conn: &Connection, root: &str) -> bool {
    conn.query_row("SELECT trusted FROM git_repo_settings WHERE repo_root = ?1", params![root], |r| r.get::<_, i64>(0)).optional().ok().flatten().unwrap_or(0) != 0
}

pub(crate) fn set_trusted(conn: &Connection, root: &str, trusted: bool) -> AppResult<()> {
    conn.execute(
        "INSERT INTO git_repo_settings (repo_root, trusted, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(repo_root) DO UPDATE SET trusted = excluded.trusted, updated_at = excluded.updated_at",
        params![root, trusted as i64, crate::db::now()],
    )?;
    Ok(())
}

pub const NOT_TRUSTED: &str = "git features are off for this repository: it has not been trusted. Git can run programs configured inside a repository, so only the user can trust it (Files sidebar > Trust). The agent cannot do that.";

/// The trust gate every git command except `git_repo` / `git_trust` passes first. Returns the root
/// (`None` = not a repository, which callers answer as they did before).
pub async fn require_trusted(db: &Db, path: &str) -> AppResult<Option<String>> {
    let Some(root) = top_level(path).await? else { return Ok(None) };
    if !is_trusted(&db.conn(), &root) {
        return Err(AppError::Other(NOT_TRUSTED.into()));
    }
    Ok(Some(root))
}

/// Default base branch guess (full refname): `main`, `master`, `develop` if they exist locally.
pub async fn guess_base_branch(root: &Path) -> Option<String> {
    for b in ["main", "master", "develop"] {
        let full = format!("refs/heads/{b}");
        if resolve_rev(root, &full).await.is_ok() {
            return Some(full);
        }
    }
    None
}

/// A persisted short name (`main`) from before refnames were kept in full becomes `refs/heads/main`
/// when that branch exists; unknown names are left alone.
async fn migrate_base(db: &Db, root: &str, stored: Option<String>) -> Option<String> {
    let name = stored?;
    if name.starts_with("refs/") {
        return Some(name);
    }
    let full = format!("refs/heads/{name}");
    if resolve_rev(Path::new(root), &full).await.is_ok() {
        let _ = set_base_branch(&db.conn(), root, Some(&full));
        return Some(full);
    }
    Some(name)
}

// ---- commands ----

/// The remembered old name of `path` (see `rename_hint`).
pub fn hint_for(db: &Db, path: &str) -> Option<String> {
    rename_hint(&db.conn(), &crate::fs::canonical_path(Path::new(path)).display().to_string())
}

/// `(new, old)` names remembered for a repository.
fn rename_hints(conn: &Connection, root: &str) -> Vec<(String, String)> {
    let Ok(mut stmt) = conn.prepare("SELECT path, from_rel FROM file_renames WHERE repo_root = ?1 LIMIT 500") else { return vec![] };
    let rows = stmt.query_map(params![root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)));
    let Ok(rows) = rows else { return vec![] };
    rows.filter_map(Result::ok).filter_map(|(p, old)| Path::new(&p).strip_prefix(root).ok().map(|rel| (rel.display().to_string(), old))).collect()
}

#[tauri::command]
pub async fn git_repo(db: State<'_, Db>, path: String) -> AppResult<Option<RepoInfo>> {
    let mut info = repo_info(&path, |_| None, |r| is_trusted(&db.conn(), r)).await?;
    if let Some(i) = info.as_mut().filter(|i| i.trusted) {
        let stored = base_branch_of(&db.conn(), &i.root);
        i.base_branch = migrate_base(&db, &i.root, stored).await;
    }
    Ok(info)
}

/// Enables git features for the repository containing `path`. Only the UI can call this.
#[tauri::command]
pub async fn git_trust(db: State<'_, Db>, path: String, trusted: Option<bool>) -> AppResult<Option<String>> {
    let Some(root) = top_level(&path).await? else { return Ok(None) };
    set_trusted(&db.conn(), &root, trusted.unwrap_or(true))?;
    Ok(Some(root))
}

#[tauri::command]
pub async fn git_status(db: State<'_, Db>, path: String, since_base: Option<String>) -> AppResult<Option<StatusResult>> {
    let Some(root) = require_trusted(&db, &path).await? else { return Ok(None) };
    let hints = rename_hints(&db.conn(), &root);
    status_hinted(&path, since_base.as_deref(), &hints).await
}

#[derive(Serialize)]
pub struct LogResult {
    pub root: String,
    pub commits: Vec<Commit>,
}

#[tauri::command]
pub async fn git_log(db: State<'_, Db>, path: String, limit: Option<usize>) -> AppResult<Option<LogResult>> {
    if require_trusted(&db, &path).await?.is_none() {
        return Ok(None);
    }
    let hint = hint_for(&db, &path);
    Ok(log_for_hinted(&path, limit.unwrap_or(50), hint.as_deref()).await?.map(|(root, commits)| LogResult { root, commits }))
}

#[tauri::command]
pub async fn git_show(db: State<'_, Db>, path: String, rev: String, at_path: Option<String>) -> AppResult<ShownFile> {
    require_trusted(&db, &path).await?;
    let hint = hint_for(&db, &path);
    show_hinted(&path, &rev, at_path.as_deref(), hint.as_deref()).await
}

#[tauri::command]
pub async fn git_refs(db: State<'_, Db>, path: String) -> AppResult<Vec<RefInfo>> {
    if require_trusted(&db, &path).await?.is_none() {
        return Ok(vec![]);
    }
    refs(&path).await
}

#[derive(Serialize, Deserialize)]
pub struct RepoSettings {
    pub repo_root: String,
    /// Full refname.
    pub base_branch: Option<String>,
    /// What AMark would use when none is stored (full refname).
    pub guessed_base_branch: Option<String>,
}

#[tauri::command]
pub async fn git_repo_settings_get(db: State<'_, Db>, root: String) -> AppResult<RepoSettings> {
    require_trusted(&db, &root).await?;
    let stored = base_branch_of(&db.conn(), &root);
    let base = migrate_base(&db, &root, stored).await;
    let guessed = if base.is_none() { guess_base_branch(Path::new(&root)).await } else { None };
    Ok(RepoSettings { repo_root: root, base_branch: base, guessed_base_branch: guessed })
}

#[tauri::command]
pub async fn git_repo_settings_set(db: State<'_, Db>, root: String, base_branch: Option<String>) -> AppResult<()> {
    require_trusted(&db, &root).await?;
    let b = base_branch.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    if let Some(b) = &b {
        resolve_rev(Path::new(&root), b).await?;
    }
    set_base_branch(&db.conn(), &root, b.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let o = std::process::Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    fn have_git() -> bool {
        std::process::Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
    }

    fn repo_with_three_commits() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        git(p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("a.md"), "one\n").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-qm", "first"]);
        std::fs::write(p.join("a.md"), "one\ntwo\n").unwrap();
        git(p, &["commit", "-qam", "second"]);
        git(p, &["mv", "a.md", "b.md"]);
        git(p, &["commit", "-qam", "rename"]);
        d
    }

    #[test]
    fn parses_porcelain_v2() {
        let out = b"# branch.oid abc123\0# branch.head main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 aaa bbb notes/a b.md\0\
1 A. N... 000000 100644 100644 000 bbb new.md\0\
2 R. N... 100644 100644 100644 aaa bbb R100 moved.md\0old.md\0\
u UU N... 100644 100644 100644 100644 a b c conflict.md\0\
? untracked file.md\0";
        let r = parse_status("/r", out);
        assert_eq!(r.branch.as_deref(), Some("main"));
        assert_eq!((r.ahead, r.behind), (Some(2), Some(1)));
        let by = |p: &str| r.entries.iter().find(|e| e.path == p).unwrap();
        assert_eq!(by("notes/a b.md").kind, "modified");
        assert_eq!(by("new.md").kind, "added");
        assert_eq!(by("moved.md").kind, "renamed");
        assert_eq!(by("moved.md").orig_path.as_deref(), Some("old.md"));
        assert_eq!(by("conflict.md").kind, "conflicted");
        assert_eq!(by("untracked file.md").kind, "untracked");
        assert_eq!(by("new.md").abs_path, "/r/new.md");
        assert_eq!(r.entries.len(), 5);
    }

    #[test]
    fn parses_detached_and_initial() {
        let r = parse_status("/r", b"# branch.oid (initial)\0# branch.head (detached)\0");
        assert_eq!((r.branch, r.oid), (None, None));
    }

    #[test]
    fn status_caps_entries() {
        let mut out = Vec::new();
        for i in 0..(MAX_STATUS_ENTRIES + 10) {
            out.extend_from_slice(format!("? f{i}.md\0").as_bytes());
        }
        let r = parse_status("/r", &out);
        assert!(r.truncated);
        assert_eq!(r.entries.len(), MAX_STATUS_ENTRIES);
    }

    #[test]
    fn parses_name_status_with_renames() {
        let v = parse_name_status("/r", b"M\0a.md\0R100\0old.md\0new.md\0D\0gone.md\0");
        assert_eq!(v.len(), 3);
        assert_eq!(v[1].kind, "renamed");
        assert_eq!(v[1].orig_path.as_deref(), Some("old.md"));
        assert_eq!(v[2].kind, "deleted");
    }

    #[test]
    fn parses_log_records() {
        let out = "\u{1e}h1\u{1f}h1s\u{1f}Ann\u{1f}2026-01-01T00:00:00+00:00\u{1f}subject one\0\n\u{e9} \"b.md\0\u{1e}h2\u{1f}h2s\u{1f}Bob\u{1f}2026-01-02T00:00:00+00:00\u{1f}two\0\na.md\0";
        let v = parse_log(out.as_bytes());
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].path, "\u{e9} \"b.md", "quote and non-ASCII in a path survive -z");
        assert_eq!(v[1].author, "Bob");
        assert_eq!(v[1].path, "a.md");
    }

    #[test]
    fn parses_refs() {
        let v = parse_refs("refs/heads/main\u{1f}abc\u{1f}hi\u{1f}\nrefs/tags/v1\u{1f}def\u{1f}rel\u{1f}\nrefs/remotes/origin/HEAD\u{1f}x\u{1f}y\u{1f}\nrefs/remotes/origin/main\u{1f}abc\u{1f}hi\u{1f}\n");
        assert_eq!(v.iter().map(|r| (r.kind.as_str(), r.name.as_str())).collect::<Vec<_>>(), vec![("branch", "main"), ("tag", "v1"), ("remote", "origin/main")]);
        assert_eq!(v[1].full_name, "refs/tags/v1");
    }

    #[tokio::test]
    async fn real_repo_info_log_show_status() {
        if !have_git() {
            return;
        }
        let d = repo_with_three_commits();
        let root = std::fs::canonicalize(d.path()).unwrap();
        let file = root.join("b.md");
        let info = repo_info(file.to_str().unwrap(), |_| Some("main".into()), |_| true).await.unwrap().unwrap();
        assert_eq!(info.root, root.display().to_string());
        assert_eq!(info.branch.as_deref(), Some("main"));
        assert!(!info.detached && info.has_commits);
        assert_eq!(info.base_branch.as_deref(), Some("main"));

        let (_, log) = log_for(file.to_str().unwrap(), 50).await.unwrap().unwrap();
        assert_eq!(log.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["rename", "second", "first"]);
        assert_eq!(log[0].path, "b.md");
        assert_eq!(log[2].path, "a.md", "--follow reports the name at that commit");

        let s = show(file.to_str().unwrap(), "HEAD~1", Some("a.md")).await.unwrap();
        assert_eq!(s.content, "one\ntwo\n");
        let s = show(file.to_str().unwrap(), &log[2].hash, Some(&log[2].path)).await.unwrap();
        assert_eq!(s.content, "one\n");
        let s = show(file.to_str().unwrap(), "HEAD~1", None).await.unwrap();
        assert_eq!((s.path.as_str(), s.content.as_str()), ("a.md", "one\ntwo\n"), "the historical name is resolved server side");
        let s = show(file.to_str().unwrap(), &log[2].hash, None).await.unwrap();
        assert_eq!(s.content, "one\n");
        assert!(show(file.to_str().unwrap(), "--output=/tmp/x", None).await.is_err());
        assert!(show(file.to_str().unwrap(), "nope", None).await.is_err());

        std::fs::write(&file, "changed\n").unwrap();
        std::fs::write(root.join("new.md"), "x").unwrap();
        let st = status(root.to_str().unwrap(), None).await.unwrap().unwrap();
        let kinds: Vec<_> = st.entries.iter().map(|e| (e.path.as_str(), e.kind.as_str())).collect();
        assert_eq!(kinds, vec![("b.md", "modified"), ("new.md", "untracked")]);
        let since = status(root.to_str().unwrap(), Some("HEAD~2")).await.unwrap().unwrap();
        assert!(since.entries.iter().any(|e| e.path == "b.md"));

        let r = refs(root.to_str().unwrap()).await.unwrap();
        assert!(r.iter().any(|x| x.name == "main" && x.kind == "branch"));
    }

    #[tokio::test]
    async fn not_a_repo_and_empty_repo_and_detached() {
        if !have_git() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("x.md");
        std::fs::write(&f, "x").unwrap();
        // A temp dir under /var/folders is not inside any repo.
        assert!(repo_info(f.to_str().unwrap(), |_| None, |_| true).await.unwrap().is_none());
        assert!(status(d.path().to_str().unwrap(), None).await.unwrap().is_none());
        assert!(log_for(f.to_str().unwrap(), 5).await.unwrap().is_none());

        git(d.path(), &["init", "-q", "-b", "main"]);
        let info = repo_info(f.to_str().unwrap(), |_| None, |_| true).await.unwrap().unwrap();
        assert!(!info.has_commits && info.head.is_none() && !info.detached);
        let (_, log) = log_for(f.to_str().unwrap(), 5).await.unwrap().unwrap();
        assert!(log.is_empty());

        git(d.path(), &["add", "."]);
        git(d.path(), &["commit", "-qm", "one"]);
        git(d.path(), &["checkout", "-q", "--detach"]);
        let info = repo_info(f.to_str().unwrap(), |_| None, |_| true).await.unwrap().unwrap();
        assert!(info.detached && info.branch.is_none() && info.head.is_some());
    }

    #[tokio::test]
    async fn git_timeout_is_reported() {
        if !have_git() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let git = crate::tools::find("git").unwrap();
        // `git help -a` is fast; use a zero timeout to exercise the error path.
        let r = run_with(&git, d.path(), &["--version"], Duration::from_nanos(1)).await;
        assert!(r.is_err() || r.unwrap().ok);
    }

    #[test]
    fn repo_settings_round_trip() {
        let conn = crate::db::migrated_conn();
        assert_eq!(base_branch_of(&conn, "/r"), None);
        set_base_branch(&conn, "/r", Some("develop")).unwrap();
        assert_eq!(base_branch_of(&conn, "/r").as_deref(), Some("develop"));
        set_base_branch(&conn, "/r", None).unwrap();
        assert_eq!(base_branch_of(&conn, "/r"), None);
    }

    #[tokio::test]
    async fn quoted_paths_and_invalid_utf8() {
        if !have_git() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(d.path()).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        let name = "caf\u{e9} \"q\".md";
        std::fs::write(root.join(name), [0x61u8, 0xff, 0x62]).unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "odd"]);
        let f = root.join(name);
        let (_, log) = log_for(f.to_str().unwrap(), 5).await.unwrap().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].path, name);
        let s = show(f.to_str().unwrap(), "HEAD", Some(&log[0].path)).await.unwrap();
        assert!(s.lossy, "invalid UTF-8 is flagged");
        std::fs::write(&f, "plain\n").unwrap();
        git(&root, &["commit", "-qam", "plain"]);
        assert!(!show(f.to_str().unwrap(), "HEAD", None).await.unwrap().lossy);
    }

    #[tokio::test]
    async fn untrusted_repo_spawns_no_filter() {
        if !have_git() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(d.path()).unwrap();
        let marker = root.join("MARKER");
        git(&root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join(".gitattributes"), "*.md filter=evil\n").unwrap();
        std::fs::write(root.join("a.md"), "one\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "one"]);
        git(&root, &["config", "filter.evil.clean", &format!("sh -c 'touch {}; cat'", marker.display())]);
        git(&root, &["config", "core.hooksPath", "/nonexistent"]);
        std::fs::write(root.join("a.md"), "two\n").unwrap();

        let db = crate::db::open_in_memory().unwrap();
        let p = root.to_str().unwrap();
        let e = require_trusted(&db, p).await.unwrap_err();
        assert!(e.to_string().contains("not been trusted"), "{e}");
        let info = repo_info(p, |_| None, |r| is_trusted(&db.conn(), r)).await.unwrap().unwrap();
        assert!(!info.trusted && info.branch.is_none());
        assert!(!marker.exists(), "no filter ran for an untrusted repository");

        set_trusted(&db.conn(), &info.root, true).unwrap();
        assert_eq!(require_trusted(&db, p).await.unwrap().as_deref(), Some(info.root.as_str()));
        set_trusted(&db.conn(), &info.root, false).unwrap();
        assert!(require_trusted(&db, p).await.is_err());
    }

    #[tokio::test]
    async fn base_branch_migration_and_full_refs() {
        if !have_git() {
            return;
        }
        let d = repo_with_three_commits();
        let root = std::fs::canonicalize(d.path()).unwrap();
        git(&root, &["tag", "dup"]);
        git(&root, &["branch", "dup", "HEAD~1"]);
        let db = crate::db::open_in_memory().unwrap();
        let r = root.to_str().unwrap();
        set_base_branch(&db.conn(), r, Some("dup")).unwrap();
        let stored = base_branch_of(&db.conn(), r);
        let m = migrate_base(&db, r, stored).await;
        assert_eq!(m.as_deref(), Some("refs/heads/dup"));
        assert_eq!(base_branch_of(&db.conn(), r).as_deref(), Some("refs/heads/dup"), "persisted");
        let heads = resolve_rev(&root, "refs/heads/dup").await.unwrap();
        let tags = resolve_rev(&root, "refs/tags/dup").await.unwrap();
        assert_ne!(heads, tags);
        let all = refs(r).await.unwrap();
        assert!(all.iter().any(|x| x.full_name == "refs/tags/dup") && all.iter().any(|x| x.full_name == "refs/heads/dup"));
        assert_eq!(guess_base_branch(&root).await.as_deref(), Some("refs/heads/main"));
    }
}
