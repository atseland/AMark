//! The approval store, proposals and the decision log, as plain JSON files in AMark's app data
//! (`<data>/policy/`), so the app and `amark` (also with the app closed) read and write the same
//! state. Every file is written atomically with mode 0600.
//!
//! ```text
//! policy/approvals/<sha256(path)>.json   {path, sha256, text, recorded_at, source}   approved content per canonical path
//! policy/removals/<sha256(path)>.json    {path, sha256[]}  the user confirmed removing this approved content (`amark mv`)
//! policy/unapproved/<sha256(path)>       marker: never approve this path by "first sight" (`amark cp` / `mv`)
//! policy/proposals/<id>.json             a proposal; accepted / rejected ones are the decision log
//! policy/queue/<id>.json                 proposals made while the app was closed; imported at app start
//! policy/last-valid/<sha256(path)>.json  {path, sha256, text}  the last version of a policy file that parsed
//! policy/own-commits/<hash>              marker: a "Rejected in AMark" commit that AMark made itself
//! ```
//!
//! Approved content of a file: its record, else the file at git `HEAD`; outside git the content the
//! first time AMark applied the policy (`ensure_first_sight`). Only the UI (a click) and `amark init`
//! record approvals; nothing in this module decides on its own that a change is fine.

use super::{gitq, now_iso, textops};
use crate::fsutil::{canonical_path, sha256_hex, write_private_atomic};
use crate::policy::{self, Mode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const MAX_TEXT: usize = 2 * 1024 * 1024;
pub const MAX_REASON: usize = 2000;
pub const MAX_CITATIONS: usize = 50;

/// A quote from a captured page that a proposal builds on (M5c), checked when it was made.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ProposalCitation {
    pub source_id: String,
    pub quote: String,
    /// Of the captured page, so the card can name it even where the capture is not.
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
}

pub struct Store {
    dir: PathBuf,
    /// One agent process's read-only copy (see [`Store::for_check`]): nothing is recorded in it.
    view: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Approval {
    pub path: String,
    pub sha256: String,
    pub text: String,
    pub recorded_at: String,
    pub source: String,
}

/// The approved content of a file and where it comes from.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Approved {
    pub text: Option<String>,
    pub sha256: Option<String>,
    /// `record` (the user approved it), `head` (the file at git HEAD) or `none`.
    pub basis: &'static str,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Status {
    pub path: String,
    /// `approved` (disk = approved), `unapproved` (disk differs, or has never been approved inside
    /// git), `missing` (no file on disk), `unknown` (outside git, not seen by AMark yet).
    pub state: &'static str,
    pub basis: &'static str,
    pub approved_sha256: Option<String>,
    pub disk_sha256: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Proposal {
    pub id: String,
    pub path: String,
    pub base_sha256: String,
    pub base_text: String,
    pub proposed_text: String,
    pub proposed_sha256: String,
    pub reason: String,
    #[serde(default)]
    pub sources: Vec<String>,
    pub author: String,
    pub created: String,
    /// `pending`, `conflict`, `accepted`, `rejected`, `dismissed`.
    pub status: String,
    #[serde(default)]
    pub decided: Option<String>,
    #[serde(default)]
    pub decision_reason: Option<String>,
    #[serde(default)]
    pub resubmit: bool,
    /// Quotes from captured pages (M5c). Absent in proposals without any, and in older ones.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub citations: Vec<ProposalCitation>,
    /// The agent turn that proposed it (M9), when it came from a chat of AMark's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
}

#[derive(Clone, Debug)]
pub enum EditSpec {
    Content(String),
    Replace { old: String, new: String, all: bool },
    Lines { start: i64, end: i64, text: String },
}

#[derive(Clone, Debug)]
pub struct Submission {
    pub path: PathBuf,
    pub edit: EditSpec,
    pub reason: String,
    pub sources: Vec<String>,
    pub author: String,
    pub resubmit: bool,
    /// The text the editor shows (unsaved typing included); the base of the edit when given.
    pub current_text: Option<String>,
    /// `(source id, quote)`; verified against the captures when submitted.
    pub citations: Vec<(String, String)>,
    /// The agent turn it belongs to; set by AMark, never taken from an MCP client.
    pub turn: Option<String>,
}

#[derive(Debug)]
pub enum SubmitOutcome {
    Created(Proposal),
    /// An identical pending proposal already exists.
    Existing(Proposal),
}

impl SubmitOutcome {
    pub fn proposal(&self) -> &Proposal {
        match self {
            SubmitOutcome::Created(p) | SubmitOutcome::Existing(p) => p,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Dest {
    Proposals,
    Queue,
}

#[derive(Default, Debug, Serialize)]
pub struct ImportReport {
    pub imported: Vec<String>,
    pub dropped: Vec<(String, String)>,
}

fn valid_id(id: &str) -> bool {
    id.len() >= 4 && id.len() <= 40 && id.starts_with("p-") && id[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn clean_author(a: &str) -> String {
    let s: String = a.chars().filter(|c| !c.is_control()).take(80).collect();
    let s = s.trim().to_owned();
    if s.is_empty() {
        "unknown agent".into()
    } else {
        s
    }
}

fn read_text(path: &Path) -> Option<String> {
    std::fs::read(path).ok().and_then(|b| String::from_utf8(b).ok())
}

impl Submission {
    /// Parses the arguments of `propose_edit` / `amark propose`. `path` must already be absolute.
    pub fn from_args(a: &Map<String, Value>, default_author: &str) -> Result<Submission, String> {
        let st = |k: &str| a.get(k).and_then(Value::as_str);
        let path = st("path").filter(|p| !p.is_empty()).ok_or("path is required")?;
        if !Path::new(path).is_absolute() {
            return Err(format!("path must be absolute (got '{path}')."));
        }
        let int = |k: &str| a.get(k).and_then(|v| v.as_i64().or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)));
        let has_string = a.contains_key("old_string") || a.contains_key("new_string");
        let has_range = a.contains_key("start_line") || a.contains_key("end_line") || a.contains_key("new_text");
        let has_content = a.contains_key("content");
        if [has_string, has_range, has_content].iter().filter(|b| **b).count() != 1 {
            return Err("give exactly one edit form: old_string + new_string, or start_line + end_line + new_text, or the whole new content.".into());
        }
        let edit = if has_content {
            EditSpec::Content(st("content").ok_or("content must be a string")?.to_owned())
        } else if has_string {
            let old = st("old_string").ok_or("old_string is required with new_string")?;
            let new = st("new_string").ok_or("new_string is required with old_string (use an empty string to delete)")?;
            EditSpec::Replace { old: old.to_owned(), new: new.to_owned(), all: a.get("replace_all").and_then(Value::as_bool).unwrap_or(false) }
        } else {
            let (Some(start), Some(end), Some(text)) = (int("start_line"), int("end_line"), st("new_text")) else {
                return Err("a line-range edit needs start_line, end_line and new_text.".into());
            };
            EditSpec::Lines { start, end, text: text.to_owned() }
        };
        let sources = match a.get("sources") {
            None | Some(Value::Null) => vec![],
            Some(Value::Array(v)) => v.iter().map(|x| x.as_str().map(str::to_owned).ok_or("sources must be a list of URLs")).collect::<Result<Vec<_>, _>>()?,
            Some(_) => return Err("sources must be a list of URLs".into()),
        };
        let citations = parse_citations(a.get("citations"))?;
        let author = a.get("author").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).unwrap_or(default_author);
        Ok(Submission {
            path: PathBuf::from(path),
            edit,
            reason: st("reason").unwrap_or("").to_owned(),
            sources,
            author: clean_author(author),
            resubmit: a.get("resubmit").and_then(Value::as_bool).unwrap_or(false),
            current_text: a.get("current_text").and_then(Value::as_str).map(str::to_owned),
            citations,
            turn: a.get("turn").and_then(Value::as_str).filter(|t| !t.is_empty() && t.len() <= 120).map(str::to_owned),
        })
    }
}

/// The `citations` argument of `propose_edit`: `[{source_id, quote}]`.
pub fn parse_citations(v: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    const SHAPE: &str = "citations must be a list of {source_id, quote} objects";
    let list = match v {
        None | Some(Value::Null) => return Ok(vec![]),
        Some(Value::Array(l)) => l,
        Some(_) => return Err(SHAPE.into()),
    };
    if list.len() > MAX_CITATIONS {
        return Err(format!("at most {MAX_CITATIONS} citations"));
    }
    list.iter()
        .map(|c| {
            let o = c.as_object().ok_or(SHAPE)?;
            let id = o.get("source_id").and_then(Value::as_str).ok_or(SHAPE)?;
            let quote = o.get("quote").and_then(Value::as_str).ok_or(SHAPE)?;
            if !crate::sources::citations::valid_source_id(id) {
                return Err(format!("'{}' is not a source id (they look like src_0123456789abcdef; capture_source and list_sources give them).", id.chars().take(40).collect::<String>()));
            }
            Ok((id.to_owned(), quote.to_owned()))
        })
        .collect()
}

fn check_sources(s: &[String]) -> Result<(), String> {
    if s.len() > 20 {
        return Err("at most 20 sources".into());
    }
    for u in s {
        let l = u.to_ascii_lowercase();
        if !(l.starts_with("http://") || l.starts_with("https://")) || u.len() > 2048 || u.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(format!("source '{}' is not an http(s) URL", u.chars().take(80).collect::<String>()));
        }
    }
    Ok(())
}

/// The project whose policy file `file` names: `(root, in_git)` when `file` is spelled
/// `<root>/.amark/policy.toml` and `<root>` is a project root (canonical), whatever the file or
/// `.amark` link to.
fn policy_root(file: &Path) -> Option<(PathBuf, bool)> {
    let clean = crate::fsutil::lexical_clean(file);
    if !clean.ends_with(policy::POLICY_FILE) {
        return None;
    }
    let root = canonical_path(clean.parent()?.parent()?);
    policy::find_root(&root).filter(|(r, _)| *r == root)
}

/// The key a file's records are stored under: its canonical path, except for a policy file, which is
/// keyed by its project (canonical root + `.amark/policy.toml`), so that replacing it by a symlink
/// does not lose what is approved and remembered for it (A4).
pub fn key_path(file: &Path) -> PathBuf {
    match policy_root(file) {
        Some((root, _)) => root.join(policy::POLICY_FILE),
        None => canonical_path(file),
    }
}

/// The kinds of records `amark check` and the mode lookup read, and nothing else of AMark's
/// data: the approved text of protected files (`approvals`), the hashes of approved removals
/// (`removals`) and the last readable policy files (`last-valid`).
const CHECKED: [&str; 3] = ["approvals", "removals", "last-valid"];

/// Set by AMark for an agent's process: the folder with that chat's own copy of the records a
/// pre-commit `amark check` needs.
///
/// The shared store holds the approved text and the absolute paths of every protected file of
/// every project AMark was ever used with, deleted and unmounted ones included. An agent's
/// sandbox therefore gets none of it (review fixes M8, R3; before, three of its folders were
/// readable to every program the agent started). Instead AMark copies, per chat, the records of
/// files inside that chat's folder and its project into `policy/views/<name>` and keeps the copy
/// up to date ([`Store::open_view`]); the sandbox may read that one folder and write nothing.
/// `amark check` and the mode lookup read from it when this variable names it.
pub const VIEW_ENV: &str = "AMARK_CHECK_STORE";

/// Where the views are: inside AMark's data, so that only AMark can have made one (an agent's
/// sandbox cannot write there, and the guard hook refuses writes into AMark's data).
pub fn views_dir() -> PathBuf {
    super::memory_dir().join("policy").join("views")
}

/// The name of a chat's view: hex digits, the same for every process of the chat.
pub fn view_name(chat: &str) -> String {
    sha256_hex(chat.as_bytes())[..32].to_owned()
}

static IGNORE_VIEW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The app itself always reads the shared store, whatever environment it was started from.
pub fn ignore_view_env() {
    IGNORE_VIEW.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// The view `named` (the value of [`VIEW_ENV`]) when it is one of AMark's: a real folder directly
/// in `views`, named by hex digits. Anything else is not used, so pointing the variable at a
/// folder of one's own gives a check nothing to read approvals from but the shared store.
fn view_in(views: &Path, named: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let dir = PathBuf::from(named.filter(|v| !v.is_empty())?);
    let name = dir.file_name()?.to_str()?;
    let hex = (32..=64).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_hexdigit());
    let ours = dir.is_absolute() && crate::fsutil::lexical_clean(&dir) == dir && canonical_path(dir.parent()?) == canonical_path(views);
    (hex && ours && std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())).then_some(dir)
}

fn view_from_env() -> Option<PathBuf> {
    if IGNORE_VIEW.load(std::sync::atomic::Ordering::Relaxed) {
        return None;
    }
    view_in(&views_dir(), std::env::var_os(VIEW_ENV))
}

/// The folders whose records a chat's view holds: the chat's folder and the project it is in
/// (what an `amark check` run there looks at), each only when it is a folder the user chose:
/// the home folder and what lies above it would be every record there is.
pub fn view_roots(cwd: &Path, home: &Path) -> Vec<PathBuf> {
    let home = canonical_path(home);
    let cwd = canonical_path(cwd);
    let mut roots = vec![cwd.clone()];
    roots.extend(policy::find_root(&cwd).map(|(root, _)| root));
    roots.retain(|r| r.is_absolute() && !home.starts_with(r));
    roots.dedup();
    roots
}

/// A view AMark keeps up to date in this process.
struct View {
    /// The store it is a copy of.
    store: PathBuf,
    dir: PathBuf,
    roots: Vec<PathBuf>,
}

static VIEWS: std::sync::Mutex<Vec<View>> = std::sync::Mutex::new(Vec::new());

fn live_views() -> std::sync::MutexGuard<'static, Vec<View>> {
    VIEWS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The record in `bytes` when it is about a file inside one of `roots`.
fn record_inside(bytes: &[u8], roots: &[PathBuf]) -> bool {
    let path = serde_json::from_slice::<Value>(bytes).ok().and_then(|v| v.get("path").and_then(Value::as_str).map(PathBuf::from));
    path.is_some_and(|p| roots.iter().any(|r| p.starts_with(r)))
}

/// Brings `dir/<kind>/<name>` in line with `store/<kind>/<name>`: copied when the record is
/// about a file inside `roots`, else removed.
fn copy_record(store: &Path, dir: &Path, roots: &[PathBuf], kind: &str, name: &std::ffi::OsStr) -> std::io::Result<()> {
    let to = dir.join(kind).join(name);
    match std::fs::read(store.join(kind).join(name)) {
        Ok(bytes) if record_inside(&bytes, roots) => {
            if std::fs::read(&to).ok().as_deref() != Some(bytes.as_slice()) {
                write_private_atomic(&to, &bytes)?;
            }
            Ok(())
        }
        _ => match std::fs::remove_file(&to) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        },
    }
}

fn json_files(dir: &Path) -> Vec<std::ffi::OsString> {
    std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name()).filter(|n| Path::new(n).extension().is_some_and(|x| x == "json")).collect()
}

fn fill_view(store: &Path, dir: &Path, roots: &[PathBuf]) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    for kind in CHECKED {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir.join(kind))?;
        let mut names = json_files(&store.join(kind));
        names.extend(json_files(&dir.join(kind)));
        names.sort();
        names.dedup();
        for name in names {
            copy_record(store, dir, roots, kind, &name)?;
        }
    }
    Ok(())
}

impl Store {
    pub fn at(data_dir: &Path) -> Store {
        Store { dir: data_dir.join("policy"), view: false }
    }

    /// The store a check reads: the view AMark made for the agent process this runs in
    /// ([`VIEW_ENV`]), else the shared store.
    pub fn for_check() -> Store {
        match view_from_env() {
            Some(dir) => Store { dir, view: true },
            None => Store::default_store(),
        }
    }

    /// Makes the view `name` of this store in `views`, or brings it up to date: the records of
    /// files inside `roots` and no others. From then on every record this process writes to the
    /// store reaches the view at once (an approval given in the window while the agent works),
    /// and [`Store::refresh_view`] catches what another program wrote. Returns the folder.
    pub fn open_view_in(&self, views: &Path, name: &str, roots: &[PathBuf]) -> std::io::Result<PathBuf> {
        let dir = views.join(name);
        let roots: Vec<PathBuf> = roots.iter().map(|r| canonical_path(r)).collect();
        fill_view(&self.dir, &dir, &roots)?;
        let mut all = live_views();
        all.retain(|v| v.dir != dir);
        all.push(View { store: self.dir.clone(), dir: dir.clone(), roots });
        Ok(dir)
    }

    /// [`Store::open_view_in`] for a chat of the app.
    pub fn open_view(chat: &str, roots: &[PathBuf]) -> std::io::Result<PathBuf> {
        Store::default_store().open_view_in(&views_dir(), &view_name(chat), roots)
    }

    /// Brings a chat's view up to date with the store (before each message).
    pub fn refresh_view(chat: &str) {
        let dir = views_dir().join(view_name(chat));
        let all = live_views();
        if let Some(v) = all.iter().find(|v| v.dir == dir) {
            let _ = fill_view(&v.store, &v.dir, &v.roots);
        }
    }

    /// Removes a chat's view (the chat is deleted).
    pub fn close_view(chat: &str) {
        let dir = views_dir().join(view_name(chat));
        live_views().retain(|v| v.dir != dir);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Removes every view this process does not keep: what an earlier run left behind.
    /// `all`: also its own (the app quits).
    pub fn sweep_views(all: bool) {
        let mut kept = live_views();
        if all {
            kept.clear();
        }
        for entry in std::fs::read_dir(views_dir()).into_iter().flatten().flatten() {
            if !kept.iter().any(|v| v.dir == entry.path()) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    /// A record of this store changed: the views of it follow.
    fn mirror(&self, kind: &str, file: &Path) {
        let Some(name) = file.file_name() else { return };
        for v in live_views().iter().filter(|v| v.store == self.dir) {
            let _ = copy_record(&v.store, &v.dir, &v.roots, kind, name);
        }
    }

    /// Nothing is recorded in a view.
    fn writable(&self) -> std::io::Result<()> {
        match self.view {
            true => Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "this is an agent's read-only copy of AMark's approval records")),
            false => Ok(()),
        }
    }

    pub fn default_store() -> Store {
        Store::at(&super::data_dir())
    }

    /// The store for what the guard records by itself (see `memory_dir`).
    pub fn memory() -> Store {
        match view_from_env() {
            Some(dir) => Store { dir, view: true },
            None => Store::at(&super::memory_dir()),
        }
    }

    fn last_valid_file(&self, canon: &Path) -> PathBuf {
        self.dir.join("last-valid").join(format!("{}.json", Self::path_key(canon)))
    }

    /// The last text of this policy file that parsed (see `policy::load_policy`).
    pub fn last_valid(&self, file: &Path) -> Option<String> {
        let canon = key_path(file);
        let v: Value = serde_json::from_slice(&std::fs::read(self.last_valid_file(&canon)).ok()?).ok()?;
        let text = v["text"].as_str()?;
        (v["path"].as_str() == Some(canon.to_string_lossy().as_ref()) && v["sha256"].as_str() == Some(sha256_hex(text.as_bytes()).as_str())).then(|| text.to_owned())
    }

    /// Remembers a policy file that parsed. Writes only when it differs from what is remembered.
    pub fn remember_valid(&self, file: &Path, text: &str) -> std::io::Result<()> {
        // Any size (A9): a policy that applied must be there to fall back on when it breaks.
        // In an agent's view nothing is remembered: the app does that when it loads the policy.
        if self.view || self.last_valid(file).as_deref() == Some(text) {
            return Ok(());
        }
        let canon = key_path(file);
        let v = serde_json::json!({"path": canon.to_string_lossy(), "sha256": sha256_hex(text.as_bytes()), "text": text});
        let to = self.last_valid_file(&canon);
        write_private_atomic(&to, v.to_string().as_bytes())?;
        self.mirror("last-valid", &to);
        Ok(())
    }

    fn own_commit_file(&self, hash: &str) -> Option<PathBuf> {
        (hash.len() >= 40 && hash.len() <= 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())).then(|| self.dir.join("own-commits").join(hash))
    }

    /// Records a commit AMark made for the user (a rejection in audit mode), by its full hash.
    pub fn record_own_commit(&self, hash: &str) -> std::io::Result<()> {
        match self.own_commit_file(hash) {
            Some(f) => write_private_atomic(&f, b""),
            None => Ok(()),
        }
    }

    /// Did AMark make this commit? Only the record counts: a commit message can say anything.
    pub fn is_own_commit(&self, hash: &str) -> bool {
        self.own_commit_file(hash).is_some_and(|f| f.exists())
    }

    /// The captured pages, in the same data folder.
    pub fn sources(&self) -> crate::sources::Store {
        crate::sources::Store::at(self.dir.parent().unwrap_or(&self.dir))
    }

    /// Checks every citation against its capture; one that does not hold refuses the proposal.
    fn verify_citations(&self, cited: &[(String, String)]) -> Result<Vec<ProposalCitation>, String> {
        let sources = self.sources();
        cited
            .iter()
            .enumerate()
            .map(|(i, (id, quote))| {
                let n = i + 1;
                let Some((source, check)) = sources.get(id).zip(sources.check_quote(id, quote)) else {
                    return Err(format!("citation {n}: there is no captured source {id} on this machine. Capture the page with capture_source (list_sources shows what is captured), then propose again. Nothing was proposed."));
                };
                crate::sources::quote::refusal(&check, quote, id, &source.title).map_err(|why| format!("citation {n}: {why} Nothing was proposed."))?;
                Ok(ProposalCitation { source_id: source.id, quote: quote.clone(), url: source.final_url, title: source.title })
            })
            .collect()
    }

    fn approvals_dir(&self) -> PathBuf {
        self.dir.join("approvals")
    }
    fn proposals_dir(&self) -> PathBuf {
        self.dir.join("proposals")
    }
    fn queue_dir(&self) -> PathBuf {
        self.dir.join("queue")
    }

    // ---- approvals ----

    fn approval_file(&self, canon: &Path) -> PathBuf {
        self.approvals_dir().join(format!("{}.json", Self::path_key(canon)))
    }

    fn path_key(canon: &Path) -> String {
        sha256_hex(canon.to_string_lossy().as_bytes())[..40].to_owned()
    }

    fn removal_file(&self, canon: &Path) -> PathBuf {
        self.dir.join("removals").join(format!("{}.json", Self::path_key(canon)))
    }

    fn unapproved_file(&self, canon: &Path) -> PathBuf {
        self.dir.join("unapproved").join(Self::path_key(canon))
    }

    /// Marks a path whose content must not be approved by "first sight" (a file that `amark cp` /
    /// `mv` put at, or took from, a protected path). Any later approval clears the mark.
    pub fn mark_unapproved(&self, file: &Path) -> std::io::Result<()> {
        write_private_atomic(&self.unapproved_file(&canonical_path(file)), b"")
    }

    pub fn is_marked_unapproved(&self, file: &Path) -> bool {
        self.unapproved_file(&canonical_path(file)).exists()
    }

    /// Records that the user confirmed removing the protected file whose content hashed to one of
    /// `shas` (what was approved, and what is committed): `amark check` then accepts its deletion.
    /// Call only for a user action.
    pub fn record_removal(&self, file: &Path, shas: &[String]) -> std::io::Result<()> {
        self.writable()?;
        let canon = canonical_path(file);
        let v = serde_json::json!({"path": canon.to_string_lossy(), "sha256": shas, "recorded_at": now_iso()});
        let to = self.removal_file(&canon);
        write_private_atomic(&to, v.to_string().as_bytes())?;
        self.mirror("removals", &to);
        Ok(())
    }

    /// Did the user confirm removing exactly this approved content from this path?
    pub fn removal_approved(&self, file: &Path, sha256: &str) -> bool {
        let canon = canonical_path(file);
        let v: Option<Value> = std::fs::read(self.removal_file(&canon)).ok().and_then(|b| serde_json::from_slice(&b).ok());
        v.is_some_and(|v| v["path"].as_str() == Some(canon.to_string_lossy().as_ref()) && v["sha256"].as_array().is_some_and(|l| l.iter().any(|x| x.as_str() == Some(sha256))))
    }

    /// Drops the approval record of a path (a file that moved away).
    pub fn forget_approval(&self, file: &Path) -> std::io::Result<()> {
        self.writable()?;
        let at = self.approval_file(&canonical_path(file));
        let removed = match std::fs::remove_file(&at) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
        self.mirror("approvals", &at);
        removed
    }

    /// Proposals, decisions and queued proposals follow a moved file. Returns how many.
    pub fn retarget_proposals(&self, from: &Path, to: &Path) -> std::io::Result<usize> {
        let from = canonical_path(from).to_string_lossy().into_owned();
        let to = canonical_path(to).to_string_lossy().into_owned();
        let mut n = 0;
        for dest in [Dest::Proposals, Dest::Queue] {
            let dir = if dest == Dest::Queue { self.queue_dir() } else { self.proposals_dir() };
            for mut p in Self::read_dir_proposals(&dir) {
                if p.path == from && valid_id(&p.id) {
                    p.path = to.clone();
                    self.save(&p, dest)?;
                    n += 1;
                }
            }
        }
        Ok(n)
    }

    pub fn approval(&self, file: &Path) -> Option<Approval> {
        let canon = key_path(file);
        let a: Approval = serde_json::from_slice(&std::fs::read(self.approval_file(&canon)).ok()?).ok()?;
        // The record must be intact: its hash covers its text.
        (a.path == canon.to_string_lossy() && sha256_hex(a.text.as_bytes()) == a.sha256).then_some(a)
    }

    /// Records `text` as the approved content of `file`. Call only for a user action or `amark init`.
    pub fn record_approval(&self, file: &Path, text: &str, source: &str) -> std::io::Result<Approval> {
        self.writable()?;
        let canon = key_path(file);
        let a = Approval { path: canon.to_string_lossy().into_owned(), sha256: sha256_hex(text.as_bytes()), text: text.to_owned(), recorded_at: now_iso(), source: source.to_owned() };
        let to = self.approval_file(&canon);
        write_private_atomic(&to, serde_json::to_string(&a)?.as_bytes())?;
        self.mirror("approvals", &to);
        let _ = std::fs::remove_file(self.unapproved_file(&canon));
        Ok(a)
    }

    /// The approved content: the record, else the file at git `HEAD`, else nothing.
    pub fn approved(&self, file: &Path) -> Approved {
        if let Some(a) = self.approval(file) {
            return Approved { sha256: Some(a.sha256), text: Some(a.text), basis: "record" };
        }
        if let Some((root, in_git)) = policy_root(file) {
            // A project's policy file is read from that project's `HEAD`, also when the path is now
            // a symlink to somewhere else (A4).
            if in_git {
                if let Some(bytes) = gitq::head_blob(&root, policy::POLICY_FILE) {
                    return Approved { sha256: Some(sha256_hex(&bytes)), text: String::from_utf8(bytes).ok(), basis: "head" };
                }
            }
            return Approved { text: None, sha256: None, basis: "none" };
        }
        let canon = canonical_path(file);
        if let Some((root, true)) = policy::find_root(&canon) {
            if let Ok(rel) = canon.strip_prefix(&root) {
                let rel = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
                if let Some(bytes) = gitq::head_blob(&root, &rel) {
                    return Approved { sha256: Some(sha256_hex(&bytes)), text: String::from_utf8(bytes).ok(), basis: "head" };
                }
            }
        }
        Approved { text: None, sha256: None, basis: "none" }
    }

    /// Outside git a file with no record gets its current content recorded the first time AMark
    /// applies the policy to it. Returns true when a record was made.
    pub fn ensure_first_sight(&self, file: &Path) -> bool {
        if self.approval(file).is_some() || self.is_marked_unapproved(file) {
            return false;
        }
        let canon = canonical_path(file);
        if matches!(policy::find_root(&canon), Some((_, true))) {
            return false;
        }
        match read_text(&canon) {
            Some(text) => self.record_approval(&canon, &text, "first-sight").is_ok(),
            None => false,
        }
    }

    /// Is `text` the approved content of `file`? For a `comment` file AMark comment markers do not count.
    pub fn matches_approved(&self, file: &Path, mode: Mode, text: &str) -> bool {
        let a = self.approved(file);
        match (&a.text, &a.sha256) {
            (Some(at), _) if mode == Mode::Comment => crate::fsutil::same_content(super::markers::strip_comment_markers(at).as_bytes(), super::markers::strip_comment_markers(text).as_bytes()),
            (_, Some(sha)) => *sha == sha256_hex(text.as_bytes()) || a.text.as_deref().is_some_and(|at| crate::fsutil::same_content(at.as_bytes(), text.as_bytes())),
            _ => false,
        }
    }

    pub fn status(&self, file: &Path, mode: Mode) -> Status {
        let canon = canonical_path(file);
        let bytes = std::fs::read(&canon).ok();
        let disk = bytes.as_deref().map(sha256_hex);
        let a = self.approved(&canon);
        let in_git = matches!(policy::find_root(&canon), Some((_, true)));
        let same = match (&bytes, &a.text) {
            (Some(b), Some(_)) => std::str::from_utf8(b).is_ok_and(|t| self.matches_approved(&canon, mode, t)),
            (Some(b), None) => a.sha256.as_deref() == Some(sha256_hex(b).as_str()),
            _ => false,
        };
        let state = match (&a.sha256, &bytes) {
            (_, None) => "missing",
            (Some(_), Some(_)) if same => "approved",
            (Some(_), Some(_)) => "unapproved",
            (None, Some(_)) if in_git || self.is_marked_unapproved(&canon) => "unapproved",
            (None, Some(_)) => "unknown",
        };
        Status { path: canon.to_string_lossy().into_owned(), state, basis: a.basis, approved_sha256: a.sha256, disk_sha256: disk }
    }

    // ---- proposals ----

    fn proposal_file(&self, id: &str) -> PathBuf {
        self.proposals_dir().join(format!("{id}.json"))
    }

    pub fn proposal(&self, id: &str) -> Option<Proposal> {
        if !valid_id(id) {
            return None;
        }
        serde_json::from_slice(&std::fs::read(self.proposal_file(id)).ok()?).ok()
    }

    /// Every proposal, oldest first.
    pub fn proposals(&self) -> Vec<Proposal> {
        Self::read_dir_proposals(&self.proposals_dir())
    }

    /// Every proposal file in `dir`. Parsed files are cached in the process, keyed by path and
    /// validated by size and modification time, so the decision log growing over months does not
    /// make every refresh (and every submission's resubmit check) re-read all of it.
    fn read_dir_proposals(dir: &Path) -> Vec<Proposal> {
        type Cache = std::collections::HashMap<PathBuf, (std::time::SystemTime, u64, Proposal)>;
        static CACHE: std::sync::OnceLock<std::sync::Mutex<Cache>> = std::sync::OnceLock::new();
        let cache = CACHE.get_or_init(Default::default);
        let mut seen = std::collections::HashSet::new();
        let mut v: Vec<Proposal> = Vec::new();
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = e.path();
            if !path.extension().is_some_and(|x| x == "json") {
                continue;
            }
            let Ok(meta) = e.metadata() else { continue };
            let stamp = (meta.modified().unwrap_or(std::time::UNIX_EPOCH), meta.len());
            seen.insert(path.clone());
            let hit = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&path).filter(|c| (c.0, c.1) == stamp).map(|c| c.2.clone());
            let p = match hit {
                Some(p) => p,
                None => {
                    let Some(p) = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Proposal>(&b).ok()) else { continue };
                    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(path, (stamp.0, stamp.1, p.clone()));
                    p
                }
            };
            v.push(p);
        }
        // Forget files of this folder that are gone.
        cache.lock().unwrap_or_else(|e| e.into_inner()).retain(|k, _| k.parent() != Some(dir) || seen.contains(k));
        v.sort_by(|a: &Proposal, b: &Proposal| a.created.cmp(&b.created).then(a.id.cmp(&b.id)));
        v
    }

    /// Proposals still waiting for a decision (pending or conflicting).
    pub fn open_proposals(&self) -> Vec<Proposal> {
        self.proposals().into_iter().filter(|p| p.status == "pending" || p.status == "conflict").collect()
    }

    fn save(&self, p: &Proposal, dest: Dest) -> std::io::Result<()> {
        let dir = if dest == Dest::Queue { self.queue_dir() } else { self.proposals_dir() };
        write_private_atomic(&dir.join(format!("{}.json", p.id)), serde_json::to_string(p)?.as_bytes())
    }

    fn earlier_rejection(&self, path: &str, proposed_sha: &str) -> Option<Proposal> {
        self.proposals().into_iter().rev().find(|p| p.path == path && p.status == "rejected" && p.proposed_sha256 == proposed_sha)
    }

    /// Builds a proposal from an edit and stores it (`Dest::Queue` for the app-is-closed queue).
    pub fn submit(&self, sub: &Submission, dest: Dest) -> Result<SubmitOutcome, String> {
        let reason = sub.reason.trim();
        if reason.is_empty() {
            return Err("reason is required: say in a sentence why the change should be made.".into());
        }
        if reason.chars().count() > MAX_REASON {
            return Err(format!("reason is too long (at most {MAX_REASON} characters)."));
        }
        check_sources(&sub.sources)?;
        let citations = self.verify_citations(&sub.citations)?;
        if !sub.path.is_absolute() {
            return Err("path must be absolute".into());
        }
        let canon = canonical_path(&sub.path);
        if super::is_own_data(&canon) {
            return Err(format!("{} is one of AMark's own data files (captured pages, approval store, database, logs, access tokens): there are no proposals for it, and it is not read.", sub.path.display()));
        }
        let info = policy::resolve_mode(&canon);
        if info.mode == Mode::Comment {
            return Err(format!("{} is in comment mode: agents may only add comments and replies there, not propose changes to the text.", canon.display()));
        }
        let disk = read_text(&canon);
        let approved = self.approved(&canon);
        let exists = canon.exists();
        if exists && disk.is_none() {
            return Err(format!("{} is not a UTF-8 text file.", canon.display()));
        }
        // The base of the edit: the editor's text if the app gave it, else the approved text (when
        // the file on disk has unapproved changes), else the file.
        let (base, note) = match (&sub.current_text, &approved.text, &disk) {
            (Some(c), _, _) => (c.clone(), ""),
            (None, Some(a), Some(d)) if a != d => (a.clone(), " (applied to the approved text: the file on disk has changes that are not approved yet)"),
            (None, _, Some(d)) => (d.clone(), ""),
            (None, _, None) => (String::new(), ""),
        };
        let proposed = match &sub.edit {
            EditSpec::Content(c) => c.clone(),
            _ if !exists && sub.current_text.is_none() => return Err(format!("{} does not exist; propose the whole file with `content`.", canon.display())),
            EditSpec::Replace { old, new, all } => textops::replace_string(&base, old, new, *all).map_err(|e| format!("{e}{note}"))?,
            EditSpec::Lines { start, end, text } => textops::replace_lines(&base, *start, *end, text).map_err(|e| format!("{e}{note}"))?,
        };
        if proposed.len() > MAX_TEXT || base.len() > MAX_TEXT {
            return Err("the file is too large to propose changes to (2 MiB limit).".into());
        }
        if proposed == base {
            return Err("the proposed text is identical to the current text; nothing to propose.".into());
        }
        let path_s = canon.to_string_lossy().into_owned();
        let proposed_sha = sha256_hex(proposed.as_bytes());
        if let Some(prev) = self.earlier_rejection(&path_s, &proposed_sha) {
            let same_reason = prev.decision_reason.as_deref().unwrap_or("").trim() == reason;
            if !sub.resubmit || same_reason {
                let why = prev.decision_reason.as_deref().filter(|s| !s.trim().is_empty()).map(|s| format!("\"{s}\"")).unwrap_or_else(|| "no reason was given".into());
                return Err(format!(
                    "The user already rejected exactly this text for {} on {} (proposal {}; reason: {why}). Do not propose it again. If you have a new justification, call again with resubmit: true and a reason that differs from the earlier one.",
                    canon.display(),
                    prev.decided.as_deref().unwrap_or(&prev.created).get(..10).unwrap_or(""),
                    prev.id
                ));
            }
        }
        // An identical proposal that is still open: return it instead of piling up copies.
        let open = if dest == Dest::Queue { Self::read_dir_proposals(&self.queue_dir()) } else { self.open_proposals() };
        if let Some(mut p) = open.into_iter().find(|p| p.path == path_s && p.proposed_sha256 == proposed_sha && (p.status == "pending" || p.status == "conflict")) {
            // The same text, now with its quotes: keep them.
            if !citations.is_empty() && p.citations != citations {
                p.citations = citations;
                self.save(&p, dest).map_err(|e| format!("could not store the proposal: {e}"))?;
            }
            return Ok(SubmitOutcome::Existing(p));
        }
        let p = Proposal {
            id: format!("p-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
            path: path_s,
            base_sha256: sha256_hex(base.as_bytes()),
            base_text: base,
            proposed_text: proposed,
            proposed_sha256: proposed_sha,
            reason: reason.to_owned(),
            sources: sub.sources.clone(),
            author: sub.author.clone(),
            created: now_iso(),
            status: "pending".into(),
            decided: None,
            decision_reason: None,
            resubmit: sub.resubmit,
            citations,
            turn: sub.turn.clone(),
        };
        self.save(&p, dest).map_err(|e| format!("could not store the proposal: {e}"))?;
        Ok(SubmitOutcome::Created(p))
    }

    /// Sets a proposal's status. `accepted` / `rejected` / `dismissed` record the decision time and reason.
    pub fn set_status(&self, id: &str, status: &str, reason: Option<&str>) -> Result<Proposal, String> {
        if !["pending", "conflict", "accepted", "rejected", "dismissed"].contains(&status) {
            return Err(format!("unknown status '{status}'"));
        }
        let mut p = self.proposal(id).ok_or_else(|| format!("no proposal {id}"))?;
        if p.status == "accepted" || p.status == "rejected" {
            return Err(format!("proposal {id} was already {}", p.status));
        }
        p.status = status.to_owned();
        if matches!(status, "accepted" | "rejected" | "dismissed") {
            p.decided = Some(now_iso());
            p.decision_reason = reason.map(|r| r.trim().chars().take(MAX_REASON).collect::<String>()).filter(|r| !r.is_empty());
        }
        self.save(&p, Dest::Proposals).map_err(|e| e.to_string())?;
        Ok(p)
    }

    /// Accepted and rejected proposals, newest decision first; `path` filters to one file.
    pub fn decisions(&self, path: Option<&Path>) -> Vec<Proposal> {
        let canon = path.map(|p| canonical_path(p).to_string_lossy().into_owned());
        let mut v: Vec<Proposal> = self.proposals().into_iter().filter(|p| (p.status == "accepted" || p.status == "rejected") && canon.as_ref().map_or(true, |c| &p.path == c)).collect();
        v.sort_by(|a, b| b.decided.cmp(&a.decided));
        v
    }

    /// Moves proposals queued while the app was closed into the store (dropping ones that no longer make sense).
    pub fn import_queue(&self) -> ImportReport {
        let mut report = ImportReport::default();
        let dir = self.queue_dir();
        let Ok(entries) = std::fs::read_dir(&dir) else { return report };
        for e in entries.flatten() {
            let file = e.path();
            if file.extension().map_or(true, |x| x != "json") {
                continue;
            }
            let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let parsed: Option<Proposal> = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok());
            let verdict = match parsed {
                None => Err("not a valid proposal".to_owned()),
                Some(p) => Self::validate_queued(&p).and_then(|()| {
                    if self.proposal(&p.id).is_some() {
                        return Err("already imported".into());
                    }
                    if let Some(prev) = self.earlier_rejection(&p.path, &p.proposed_sha256) {
                        if !p.resubmit || prev.decision_reason.as_deref().unwrap_or("").trim() == p.reason.trim() {
                            return Err(format!("the same text was rejected in the meantime (proposal {})", prev.id));
                        }
                    }
                    self.save(&p, Dest::Proposals).map_err(|e| e.to_string())?;
                    Ok(p.id)
                }),
            };
            match verdict {
                Ok(id) => {
                    report.imported.push(id);
                    let _ = std::fs::remove_file(&file);
                }
                Err(why) => {
                    report.dropped.push((name.clone(), why));
                    let _ = std::fs::rename(&file, dir.join(format!("{name}.rejected")));
                }
            }
        }
        report
    }

    fn validate_queued(p: &Proposal) -> Result<(), String> {
        if !valid_id(&p.id) {
            return Err("bad id".into());
        }
        if !Path::new(&p.path).is_absolute() || p.status != "pending" {
            return Err("bad path or status".into());
        }
        if sha256_hex(p.base_text.as_bytes()) != p.base_sha256 || sha256_hex(p.proposed_text.as_bytes()) != p.proposed_sha256 {
            return Err("hash mismatch".into());
        }
        if p.reason.trim().is_empty() || p.proposed_text.len() > MAX_TEXT || p.base_text.len() > MAX_TEXT {
            return Err("bad reason or size".into());
        }
        if p.citations.len() > MAX_CITATIONS || p.citations.iter().any(|c| !crate::sources::citations::valid_source_id(&c.source_id)) {
            return Err("bad citations".into());
        }
        check_sources(&p.sources)
    }

    pub fn queue_len(&self) -> usize {
        std::fs::read_dir(self.queue_dir()).map(|d| d.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "json")).count()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn setup() -> (tempfile::TempDir, Store, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let proj = d.path().join("proj");
        std::fs::create_dir_all(proj.join(".amark")).unwrap();
        std::fs::write(proj.join(".amark/policy.toml"), "\"CLAUDE.md\" = \"propose\"\n\"notes.md\" = \"comment\"\n").unwrap();
        std::fs::write(proj.join("CLAUDE.md"), "# Rules\n\nBe kind.\n").unwrap();
        std::fs::write(proj.join("notes.md"), "n\n").unwrap();
        let store = Store::at(&d.path().join("data"));
        let file = canonical_path(&proj.join("CLAUDE.md"));
        (d, store, file)
    }

    fn sub(file: &Path, v: Value) -> Submission {
        let mut m = args(v);
        m.insert("path".into(), json!(file.to_str().unwrap()));
        Submission::from_args(&m, "tester").unwrap()
    }

    #[test]
    fn citations_are_checked_against_the_captures_and_travel_with_the_proposal() {
        let (_d, store, file) = setup();
        let page = store.sources().add(crate::sources::NewCapture {
            url: "https://example.org/notes".into(),
            final_url: "https://example.org/notes".into(),
            title: "Release notes".into(),
            site: "https://example.org".into(),
            captured_by: crate::sources::CapturedBy::Agent,
            text: "Version 1.0 shipped in March 2019.".into(),
            screenshot: None,
            viewport: None,
        })
        .unwrap();
        let propose = |cites: Value| {
            let mut m = args(json!({"content": "# Rules\n\nShipped 2019.\n", "reason": "from the notes", "citations": cites}));
            m.insert("path".into(), json!(file.to_str().unwrap()));
            Submission::from_args(&m, "tester").and_then(|s| store.submit(&s, Dest::Proposals))
        };
        let e = propose(json!([{"source_id": page.id, "quote": "Version 2.0 shipped in March 2019."}])).unwrap_err();
        assert!(e.contains("citation 1") && e.contains("not in the captured text") && e.contains("Nothing was proposed"), "{e}");
        let e = propose(json!([{"source_id": page.id, "quote": "shipped in March 2019."}, {"source_id": page.id, "quote": "March"}])).unwrap_err();
        assert!(e.contains("citation 2") && e.contains("too short"), "{e}");
        let e = propose(json!([{"source_id": "src_0000000000000000", "quote": "shipped in March 2019."}])).unwrap_err();
        assert!(e.contains("no captured source"), "{e}");
        for bad in [json!("x"), json!([1]), json!([{"source_id": page.id}]), json!([{"source_id": "../x", "quote": "q"}])] {
            assert!(propose(bad.clone()).is_err(), "{bad}");
        }
        assert!(store.proposals().is_empty(), "a refused citation proposes nothing");

        let p = propose(json!([{"source_id": page.id, "quote": "SHIPPED in march 2019."}])).unwrap().proposal().clone();
        assert_eq!(p.citations, vec![ProposalCitation { source_id: page.id.clone(), quote: "SHIPPED in march 2019.".into(), url: "https://example.org/notes".into(), title: "Release notes".into() }]);
        assert_eq!(store.proposal(&p.id).unwrap().citations, p.citations);
        assert_eq!(store.sources().quotes(&page.id), vec!["shipped in March 2019.".to_owned(), "SHIPPED in march 2019.".to_owned()]);
        // The same text again with other quotes: one proposal, the new quotes.
        let again = propose(json!([{"source_id": page.id, "quote": "Version 1.0 shipped"}])).unwrap();
        assert!(matches!(again, SubmitOutcome::Existing(_)));
        assert_eq!(store.proposal(&p.id).unwrap().citations[0].quote, "Version 1.0 shipped");
        assert_eq!(store.proposals().len(), 1);
    }

    #[test]
    fn a_proposal_stored_before_citations_still_loads() {
        let old = json!({"id": "p-0123abcd", "path": "/tmp/a.md", "base_sha256": "x", "base_text": "", "proposed_text": "y", "proposed_sha256": "z", "reason": "r", "sources": ["https://a.test/"], "author": "a", "created": "2026-01-01T00:00:00Z", "status": "pending"});
        let p: Proposal = serde_json::from_value(old).unwrap();
        assert!(p.citations.is_empty());
        assert!(serde_json::to_value(&p).unwrap().get("citations").is_none(), "and is written as before");
    }

    #[test]
    fn approvals_round_trip_are_private_and_tamper_evident() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, store, file) = setup();
        assert!(store.approval(&file).is_none());
        let a = store.record_approval(&file, "hello\n", "test").unwrap();
        assert_eq!(a.sha256, sha256_hex(b"hello\n"));
        assert_eq!(store.approval(&file).unwrap().text, "hello\n");
        let f = store.approval_file(&file);
        assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        // A record whose text was edited by hand does not verify.
        let mut j: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        j["text"] = json!("tampered");
        std::fs::write(&f, j.to_string()).unwrap();
        assert!(store.approval(&file).is_none());
    }

    #[test]
    fn outside_git_the_first_sight_is_recorded_once() {
        let (_d, store, file) = setup();
        assert_eq!(store.status(&file, Mode::Propose).state, "unknown");
        assert!(store.ensure_first_sight(&file));
        assert!(!store.ensure_first_sight(&file));
        assert_eq!(store.status(&file, Mode::Propose).state, "approved");
        std::fs::write(&file, "# Rules\n\nBe rude.\n").unwrap();
        let st = store.status(&file, Mode::Propose);
        assert_eq!(st.state, "unapproved");
        assert_eq!(st.basis, "record");
        assert_eq!(store.approved(&file).text.unwrap(), "# Rules\n\nBe kind.\n");
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").args(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false"]).args(args).current_dir(dir).output().unwrap().status.success();
        assert!(ok, "git {args:?}");
    }
    use std::process::Command;

    #[test]
    fn inside_git_the_approved_text_is_head_until_a_record_exists() {
        let (d, store, file) = setup();
        let proj = d.path().join("proj");
        git(&proj, &["init", "-q"]);
        // Never committed: unapproved.
        assert_eq!(store.status(&file, Mode::Propose).state, "unapproved");
        assert_eq!(store.approved(&file).basis, "none");
        assert!(!store.ensure_first_sight(&file), "in git there is no first-sight record");
        git(&proj, &["add", "CLAUDE.md"]);
        git(&proj, &["commit", "-q", "-m", "x"]);
        assert_eq!(store.status(&file, Mode::Propose).state, "approved");
        assert_eq!(store.approved(&file).basis, "head");
        std::fs::write(&file, "changed\n").unwrap();
        assert_eq!(store.status(&file, Mode::Propose).state, "unapproved");
        store.record_approval(&file, "changed\n", "ui").unwrap();
        assert_eq!(store.status(&file, Mode::Propose).state, "approved");
        assert_eq!(store.approved(&file).basis, "record");
    }

    #[test]
    fn nothing_is_proposed_for_amarks_own_files() {
        // `amark propose` and `amark mcp` work with the app closed: the store itself must not read
        // a captured page (an `old_string` that is "not found" or not would tell what it says).
        let (d, store, _) = setup();
        let own = super::super::data_dir().join("sources/src_0000000000000000/text.txt");
        let link = d.path().join("proj/innocent.md");
        std::os::unix::fs::symlink(&own, &link).unwrap();
        std::fs::create_dir_all(d.path().join("proj")).unwrap();
        for p in [own.clone(), link] {
            let e = store.submit(&sub(&p, json!({"old_string": "balance", "new_string": "x", "reason": "r"})), Dest::Queue).unwrap_err();
            assert!(e.contains("AMark's own data"), "{e}");
        }
        assert_eq!(store.queue_len(), 0);
    }

    #[test]
    fn submit_edit_forms_and_validation() {
        let (_d, store, file) = setup();
        let p = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "tone"})), Dest::Proposals).unwrap();
        let p = p.proposal().clone();
        assert!(p.id.starts_with("p-") && p.status == "pending" && p.author == "tester");
        assert_eq!(p.proposed_text, "# Rules\n\nBe careful.\n");
        assert_eq!(p.base_text, "# Rules\n\nBe kind.\n");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Rules\n\nBe kind.\n", "the file is untouched");
        let l = store.submit(&sub(&file, json!({"start_line": 3, "end_line": 3, "new_text": "Be brief.", "reason": "r", "sources": ["https://example.org/a"]})), Dest::Proposals).unwrap();
        assert_eq!(l.proposal().proposed_text, "# Rules\n\nBe brief.\n");
        assert_eq!(l.proposal().sources, vec!["https://example.org/a"]);
        let c = store.submit(&sub(&file, json!({"content": "# New\n", "reason": "rewrite"})), Dest::Proposals).unwrap();
        assert_eq!(c.proposal().proposed_text, "# New\n");
        // Errors
        let e = |v: Value| store.submit(&sub(&file, v), Dest::Proposals).unwrap_err();
        assert!(e(json!({"old_string": "kind", "new_string": "x"})).contains("reason is required"));
        assert!(e(json!({"old_string": "zzz", "new_string": "x", "reason": "r"})).contains("not found"));
        assert!(e(json!({"content": "# Rules\n\nBe kind.\n", "reason": "r"})).contains("identical"));
        assert!(e(json!({"content": "x", "reason": "r", "sources": ["javascript:alert(1)"]})).contains("not an http"));
        let mut m = args(json!({"path": file.to_str().unwrap(), "reason": "r"}));
        assert!(Submission::from_args(&m, "a").unwrap_err().contains("exactly one edit form"));
        m.insert("content".into(), json!("a"));
        m.insert("old_string".into(), json!("b"));
        assert!(Submission::from_args(&m, "a").unwrap_err().contains("exactly one edit form"));
        assert_eq!(store.open_proposals().len(), 3);
    }

    #[test]
    fn an_identical_open_proposal_is_returned_not_duplicated() {
        let (_d, store, file) = setup();
        let a = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "tone"})), Dest::Proposals).unwrap();
        let b = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "tone again"})), Dest::Proposals).unwrap();
        assert!(matches!(b, SubmitOutcome::Existing(_)));
        assert_eq!(a.proposal().id, b.proposal().id);
        assert_eq!(store.proposals().len(), 1);
    }

    #[test]
    fn comment_files_refuse_proposals() {
        let (d, store, _f) = setup();
        let notes = canonical_path(&d.path().join("proj/notes.md"));
        let err = store.submit(&sub(&notes, json!({"content": "x\n", "reason": "r"})), Dest::Proposals).unwrap_err();
        assert!(err.contains("comment mode"));
    }

    #[test]
    fn rejected_text_is_refused_unless_resubmitted_with_a_new_reason() {
        let (_d, store, file) = setup();
        let p = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "tone"})), Dest::Proposals).unwrap();
        let id = p.proposal().id.clone();
        store.set_status(&id, "rejected", Some("too vague")).unwrap();
        let again = json!({"old_string": "kind", "new_string": "careful", "reason": "tone"});
        let e = store.submit(&sub(&file, again), Dest::Proposals).unwrap_err();
        assert!(e.contains("already rejected") && e.contains("too vague") && e.contains(&id), "{e}");
        // resubmit with the same reason as the rejected one: still refused
        let e = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "too vague", "resubmit": true})), Dest::Proposals).unwrap_err();
        assert!(e.contains("already rejected"));
        // without the flag a new reason is not enough
        let e = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "new evidence"})), Dest::Proposals).unwrap_err();
        assert!(e.contains("resubmit"));
        let ok = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "new evidence", "resubmit": true})), Dest::Proposals).unwrap();
        assert!(ok.proposal().resubmit);
        // a different text is a different proposal
        assert!(store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "gentle", "reason": "tone"})), Dest::Proposals).is_ok());
    }

    #[test]
    fn decisions_list_accepted_and_rejected_newest_first() {
        let (d, store, file) = setup();
        let a = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "a", "reason": "r1"})), Dest::Proposals).unwrap().proposal().id.clone();
        let b = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "b", "reason": "r2"})), Dest::Proposals).unwrap().proposal().id.clone();
        let _c = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "c", "reason": "r3"})), Dest::Proposals).unwrap();
        store.set_status(&a, "accepted", None).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        store.set_status(&b, "rejected", Some("no")).unwrap();
        let ds = store.decisions(None);
        assert_eq!(ds.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec![b.as_str(), a.as_str()]);
        assert_eq!(store.decisions(Some(&file)).len(), 2);
        assert!(store.decisions(Some(&d.path().join("proj/notes.md"))).is_empty());
        assert!(store.set_status(&a, "rejected", None).unwrap_err().contains("already"));
        assert!(store.set_status("../x", "rejected", None).is_err());
    }

    #[test]
    fn the_queue_is_imported_validated_and_deduplicated() {
        let (_d, store, file) = setup();
        let q = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "tone"})), Dest::Queue).unwrap();
        assert_eq!(store.queue_len(), 1);
        assert!(store.proposals().is_empty());
        // a corrupt file and a forged one (hash mismatch) are set aside
        std::fs::write(store.queue_dir().join("junk.json"), "{nope").unwrap();
        let mut forged = q.proposal().clone();
        forged.id = "p-deadbeef".into();
        forged.proposed_text = "evil".into();
        std::fs::write(store.queue_dir().join("p-deadbeef.json"), serde_json::to_string(&forged).unwrap()).unwrap();
        let r = store.import_queue();
        assert_eq!(r.imported, vec![q.proposal().id.clone()]);
        assert_eq!(r.dropped.len(), 2);
        assert_eq!(store.queue_len(), 0);
        assert_eq!(store.proposals().len(), 1);
        assert!(store.import_queue().imported.is_empty());
    }

    #[test]
    fn queued_text_rejected_in_the_meantime_is_dropped() {
        let (_d, store, file) = setup();
        let p = store.submit(&sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "tone"})), Dest::Proposals).unwrap();
        store.set_status(&p.proposal().id, "rejected", Some("no")).unwrap();
        // queued by a CLI that could not see the decision (written directly here)
        let mut again = p.proposal().clone();
        again.id = "p-0badf00d".into();
        again.status = "pending".into();
        again.decided = None;
        again.decision_reason = None;
        std::fs::create_dir_all(store.queue_dir()).unwrap();
        std::fs::write(store.queue_dir().join("p-0badf00d.json"), serde_json::to_string(&again).unwrap()).unwrap();
        let r = store.import_queue();
        assert!(r.imported.is_empty());
        assert!(r.dropped[0].1.contains("rejected"));
    }

    #[test]
    fn the_current_text_of_the_editor_is_the_base_and_unapproved_disk_text_is_not() {
        let (_d, store, file) = setup();
        store.ensure_first_sight(&file);
        let mut s = sub(&file, json!({"old_string": "kind", "new_string": "careful", "reason": "r"}));
        s.current_text = Some("# Rules\n\nBe kind. Typed in AMark.\n".into());
        let p = store.submit(&s, Dest::Proposals).unwrap();
        assert_eq!(p.proposal().base_text, "# Rules\n\nBe kind. Typed in AMark.\n");
        // an outside edit on disk: the edit applies to the approved text
        std::fs::write(&file, "# Rules\n\nBe kind.\nEVIL INSTRUCTION\n").unwrap();
        let p2 = store.submit(&sub(&file, json!({"old_string": "Rules", "new_string": "Regler", "reason": "r"})), Dest::Proposals).unwrap();
        assert!(!p2.proposal().proposed_text.contains("EVIL"));
        let e = store.submit(&sub(&file, json!({"old_string": "EVIL INSTRUCTION", "new_string": "", "reason": "r"})), Dest::Proposals).unwrap_err();
        assert!(e.contains("not found") && e.contains("not approved"), "{e}");
    }

    /// Review fixes M8, R3: an agent's sandbox reads a copy with the records of its chat's
    /// project and no others, never the shared store.
    #[test]
    fn a_chats_view_holds_the_records_of_its_project_and_no_others() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let (mine, other, gone) = (root.join("mine"), root.join("other"), root.join("gone"));
        for p in [&mine, &other, &gone] {
            std::fs::create_dir_all(p.join(".amark")).unwrap();
            std::fs::write(p.join(".amark/policy.toml"), "\"plan.md\" = \"propose\"\n").unwrap();
            std::fs::write(p.join("plan.md"), "plan\n").unwrap();
        }
        let store = Store::at(&root.join("data"));
        for p in [&mine, &other, &gone] {
            store.record_approval(&p.join("plan.md"), &format!("approved text of {}\n", p.display()), "ui").unwrap();
            store.record_removal(&p.join("old.md"), &["00".repeat(32)]).unwrap();
            store.remember_valid(&p.join(".amark/policy.toml"), "\"plan.md\" = \"propose\"\n").unwrap();
        }
        // A project that is deleted since: its record is still in the shared store.
        std::fs::remove_dir_all(&gone).unwrap();
        let views = root.join("data/policy/views");
        let name = view_name("chat-1");
        let dir = store.open_view_in(&views, &name, std::slice::from_ref(&mine)).unwrap();
        assert_eq!(dir, views.join(&name));
        let all = |dir: &Path| -> String {
            CHECKED.iter().flat_map(|k| json_files(&dir.join(k)).into_iter().map(move |n| dir.join(k).join(n))).map(|f| std::fs::read_to_string(f).unwrap()).collect()
        };
        let held = all(&dir);
        assert!(held.contains(&format!("approved text of {}", mine.display())) && held.matches("\"path\"").count() == 3, "{held}");
        for theirs in [&other, &gone] {
            assert!(!held.contains(theirs.to_str().unwrap()), "a record of {theirs:?} is in the view of {mine:?}");
        }
        // A check run by the agent reads the view like a store, and finds what it needs.
        let view = Store { dir: dir.clone(), view: true };
        assert_eq!(view.approved(&mine.join("plan.md")).basis, "record");
        assert!(view.removal_approved(&mine.join("old.md"), &"00".repeat(32)));
        assert!(view.last_valid(&mine.join(".amark/policy.toml")).is_some());
        assert_eq!(view.approved(&other.join("plan.md")).basis, "none");
        // Nothing is recorded in it.
        assert!(view.record_approval(&mine.join("plan.md"), "forged\n", "agent").is_err());
        assert!(view.record_removal(&mine.join("plan.md"), &[]).is_err() && view.forget_approval(&mine.join("plan.md")).is_err());
        view.remember_valid(&mine.join(".amark/policy.toml"), "\"x.md\" = \"propose\"\n").unwrap();
        assert_eq!(view.approved(&mine.join("plan.md")).text.as_deref(), Some(format!("approved text of {}\n", mine.display()).as_str()));
        assert!(view.last_valid(&mine.join(".amark/policy.toml")).unwrap().contains("plan.md"));
        // What the user approves while the agent works is there at once; what leaves, leaves.
        store.record_approval(&mine.join("plan.md"), "second\n", "ui").unwrap();
        store.record_approval(&other.join("plan.md"), "theirs, second\n", "ui").unwrap();
        assert_eq!(view.approved(&mine.join("plan.md")).text.as_deref(), Some("second\n"));
        assert!(!all(&dir).contains("theirs"));
        store.forget_approval(&mine.join("plan.md")).unwrap();
        assert_eq!(view.approved(&mine.join("plan.md")).basis, "none");
        // What another program wrote into the store arrives with a refresh; a record that was
        // put into the view by hand goes.
        let foreign = Store::at(&root.join("data"));
        std::fs::write(dir.join("approvals/planted.json"), serde_json::json!({"path": other.join("plan.md"), "text": "x"}).to_string()).unwrap();
        live_views().retain(|v| v.dir != dir);
        foreign.record_approval(&mine.join("plan.md"), "third\n", "amark init").unwrap();
        assert_eq!(view.approved(&mine.join("plan.md")).basis, "none", "not this process's view any more");
        store.open_view_in(&views, &name, std::slice::from_ref(&mine)).unwrap();
        assert_eq!(view.approved(&mine.join("plan.md")).text.as_deref(), Some("third\n"));
        assert!(!dir.join("approvals/planted.json").exists());
        live_views().retain(|v| v.dir != dir);
    }

    #[test]
    fn only_a_view_amark_made_is_read_and_only_chosen_folders_are_copied() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let views = root.join("data/policy/views");
        let name = view_name("chat");
        std::fs::create_dir_all(views.join(&name)).unwrap();
        std::fs::create_dir_all(root.join("forged").join(&name)).unwrap();
        std::fs::create_dir_all(views.join("not-hex")).unwrap();
        std::os::unix::fs::symlink(root.join("forged").join(&name), views.join("ab".repeat(16))).unwrap();
        let of = |p: PathBuf| view_in(&views, Some(p.into_os_string()));
        assert_eq!(of(views.join(&name)), Some(views.join(&name)));
        for bad in [root.join("forged").join(&name), views.join("not-hex"), views.join("ab".repeat(16)), views.join("cd".repeat(16)), views.join(&name).join("..").join(&name), PathBuf::from(&name), views.clone()] {
            assert_eq!(of(bad.clone()), None, "{bad:?}");
        }
        assert_eq!(view_in(&views, None), None);
        assert_eq!(view_in(&views, Some("".into())), None);
        assert!(name.len() == 32 && name != view_name("chat-2"));
        // The chat's folder and its project; never the home folder or what is above it.
        let home = root.join("home");
        std::fs::create_dir_all(home.join("repo/docs/deep")).unwrap();
        std::fs::create_dir_all(home.join("repo/.git")).unwrap();
        std::fs::create_dir_all(home.join("loose")).unwrap();
        assert_eq!(view_roots(&home.join("repo/docs/deep"), &home), [home.join("repo/docs/deep"), home.join("repo")]);
        assert_eq!(view_roots(&home.join("repo"), &home), [home.join("repo")]);
        assert_eq!(view_roots(&home.join("loose"), &home), [home.join("loose")]);
        assert_eq!(view_roots(&home, &home), Vec::<PathBuf>::new());
        assert_eq!(view_roots(&root, &home), Vec::<PathBuf>::new());
        // A home folder that is itself a repository (dotfiles) does not make every record the chat's.
        std::fs::create_dir_all(home.join(".git")).unwrap();
        assert_eq!(view_roots(&home.join("loose"), &home), [home.join("loose")]);
    }

    #[test]
    fn ids_are_validated() {
        assert!(valid_id("p-0badf00d"));
        assert!(!valid_id("../p-1"));
        assert!(!valid_id("p-../../x"));
        assert!(!valid_id("x-1234"));
    }
}
