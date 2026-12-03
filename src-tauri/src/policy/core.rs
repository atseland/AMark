//! Agent edit policy (M5a): which mode (`direct`, `audit`, `propose`, `comment`) applies to a file.
//!
//! This file (`policy/core.rs`) is plain Rust (std + `globset` + `toml_edit`, no Tauri types, no database) so the
//! app and the `amark` command line tool can share it; the Tauri commands are in `commands.rs`.
//!
//! Resolution (see docs/PLAN.md, "M5 Agent edit policy"):
//! - the project root is the git top level (the nearest ancestor holding `.git`), else the nearest
//!   ancestor holding an `.amark/` folder;
//! - `<root>/.amark/policy.toml` maps keys (paths or globs relative to the root) to modes. An exact
//!   path beats a glob; among globs the longest pattern wins; unmatched files are `direct`;
//! - a broken policy file never lowers protection: the default protected set is `propose`, and the
//!   approved policy (record, else git `HEAD`) and the last version that parsed keep applying next
//!   to it (the strictest answer wins); the result carries the error so the UI can say so;
//! - front matter `amark: { agent: <mode> }` can only make a file stricter;
//! - `audit` needs git: outside a repository it behaves as `direct`.
//!
//! The only process that can run is the guard's hardened `git cat-file` (the policy file at `HEAD`,
//! asked for a broken file only; see `guard::gitq`), so this is safe to call for any path, trusted
//! repository or not. A file that parses is remembered in AMark's app data (`policy/last-valid/`).

use globset::{GlobBuilder, GlobMatcher};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Policy file, relative to the project root.
pub const POLICY_FILE: &str = ".amark/policy.toml";

/// Files treated as `propose` when the policy file is broken, and the entries `amark init` (M5b)
/// writes into a new policy file.
pub const DEFAULT_PROTECTED: &[&str] = &["CLAUDE.md", "**/CLAUDE.md", "AGENTS.md", ".amark/policy.toml", ".claude/settings.json", ".claude/settings.local.json"];

/// How much of a document (in bytes) counts when looking for front matter. One limit for every
/// caller: the editor sends at most this many characters, `frontmatter_mode` cuts any text it is
/// given to this many bytes itself, and the disk readers (`read_head`, `amark check`, the hook) read
/// this many bytes, so a file never gets two different answers in two places.
pub const FRONT_MATTER_LIMIT: usize = 16 * 1024;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Direct,
    Audit,
    Propose,
    Comment,
}

impl Mode {
    pub fn parse(s: &str) -> Option<Mode> {
        match s.trim().to_ascii_lowercase().as_str() {
            "direct" => Some(Mode::Direct),
            "audit" => Some(Mode::Audit),
            "propose" => Some(Mode::Propose),
            "comment" => Some(Mode::Comment),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Direct => "direct",
            Mode::Audit => "audit",
            Mode::Propose => "propose",
            Mode::Comment => "comment",
        }
    }

    /// Strictness for front matter: direct < audit < propose < comment (comment is the strictest for edits).
    pub fn rank(self) -> u8 {
        match self {
            Mode::Direct => 0,
            Mode::Audit => 1,
            Mode::Propose => 2,
            Mode::Comment => 3,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// A rule in `.amark/policy.toml`.
    Policy,
    /// The document's own front matter made it stricter than the policy.
    Frontmatter,
    /// No rule matched (or the policy is broken and the file is not in the default protected set).
    Default,
    /// The policy file is broken; the file is in the default protected set.
    Fallback,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ModeInfo {
    /// The mode that applies now (`audit` outside git is already `direct`).
    pub mode: Mode,
    /// What the policy / front matter asked for, before the git requirement of `audit`.
    pub requested: Mode,
    pub source: Source,
    /// The policy key that matched (`docs/**`), when `source` is `policy` (or the rule under a front matter override).
    pub rule: Option<String>,
    /// Project root (canonical), `None` when the file is in no repository and no folder with `.amark/`.
    pub root: Option<String>,
    /// Path relative to the root, with `/` separators.
    pub rel: Option<String>,
    /// The file is inside a git working tree (found by looking for `.git`, no process is run).
    pub in_git: bool,
    /// Why the policy file could not be used; set means the fallback applies.
    pub policy_error: Option<String>,
    /// With `policy_error`: the earlier policy that keeps applying (`approved` or `last_valid`);
    /// `None` means AMark knows no earlier one and only the default protected set applies.
    pub policy_kept: Option<String>,
    /// Where the policy file is (or would be created), when there is a root.
    pub policy_file: Option<String>,
    /// The mode the document's front matter asks for, whether or not it took effect.
    pub frontmatter: Option<Mode>,
    /// One line for the UI when something changed the result (`audit` without git, front matter ignored).
    pub note: Option<String>,
}

// ---- policy file ----

#[derive(Debug, Clone)]
struct Rule {
    pattern: String,
    /// `pattern` as a disk that ignores case and Unicode form sees it (`fsutil::folded_name`).
    folded: String,
    mode: Mode,
    exact: bool,
    glob: Option<GlobMatcher>,
}

#[derive(Debug, Clone, Default)]
pub struct Policy {
    rules: Vec<Rule>,
    /// Further policies that also apply (the approved one while a changed policy file waits for
    /// review): a lookup gives the strictest answer of all of them.
    also: Vec<Policy>,
}

fn is_glob(p: &str) -> bool {
    p.contains(['*', '?', '[', ']', '{', '}', '\\'])
}

fn clean_key(key: &str) -> Result<String, String> {
    let mut k = key.trim();
    while let Some(rest) = k.strip_prefix("./") {
        k = rest;
    }
    if k.is_empty() {
        return Err("an entry has an empty key".into());
    }
    if k.starts_with('/') {
        return Err(format!("the key \"{key}\" is absolute; keys are relative to the project root"));
    }
    if k.split('/').any(|c| c == "..") {
        return Err(format!("the key \"{key}\" leaves the project root"));
    }
    Ok(k.to_owned())
}

/// Keys and paths are compared as the default macOS disk compares names: `CLAUDE.md` and `claude.md`
/// are one file there, so a rule for one must cover the other (on a case-sensitive disk this is only
/// stricter).
fn folded(path: &str) -> String {
    crate::fsutil::folded_name(path)
}

fn make_rule(pattern: String, mode: Mode) -> Result<Rule, String> {
    let f = folded(&pattern);
    if is_glob(&pattern) {
        let glob = GlobBuilder::new(&f).literal_separator(true).case_insensitive(true).build().map_err(|e| format!("the key \"{pattern}\" is not a valid glob: {e}"))?;
        Ok(Rule { pattern, folded: f, mode, exact: false, glob: Some(glob.compile_matcher()) })
    } else {
        Ok(Rule { pattern, folded: f, mode, exact: true, glob: None })
    }
}

impl Policy {
    /// The policy used when the file is broken: only the default protected set, as `propose`.
    pub fn fallback() -> Policy {
        Policy { rules: DEFAULT_PROTECTED.iter().filter_map(|p| make_rule((*p).to_owned(), Mode::Propose).ok()).collect(), also: vec![] }
    }

    /// Parses the text of a policy file. The error says what is wrong in one sentence.
    pub fn parse(src: &str) -> Result<Policy, String> {
        let doc = src.parse::<toml_edit::DocumentMut>().map_err(|e| format!("not valid TOML: {}", e.message()))?;
        let mut rules = Vec::new();
        for (key, item) in doc.iter() {
            let Some(v) = item.as_value().and_then(|v| v.as_str()) else {
                return Err(format!("the entry \"{key}\" must be one of direct, audit, propose, comment (a string)"));
            };
            let mode = Mode::parse(v).ok_or_else(|| format!("the entry \"{key}\" has the unknown mode \"{v}\" (use direct, audit, propose or comment)"))?;
            rules.push(make_rule(clean_key(key)?, mode)?);
        }
        Ok(Policy { rules, also: vec![] })
    }

    /// Adds a policy that applies as well (see `also`).
    pub fn with_also(mut self, other: Policy) -> Policy {
        self.also.push(other);
        self
    }

    /// Every rule as `(key, mode, is_exact_path)`, in file order (the additional policies' after).
    pub fn entries(&self) -> Vec<(String, Mode, bool)> {
        let mut v: Vec<_> = self.rules.iter().map(|r| (r.pattern.clone(), r.mode, r.exact)).collect();
        for a in &self.also {
            v.extend(a.entries());
        }
        v
    }

    fn lookup_own(&self, rel: &str) -> Option<(Mode, &str)> {
        let rel = folded(rel);
        // Two exact keys that name one file under different spellings: the stricter one applies.
        if let Some(r) = self.rules.iter().filter(|r| r.exact && r.folded == rel).reduce(|best, r| if r.mode.rank() > best.mode.rank() { r } else { best }) {
            return Some((r.mode, &r.pattern));
        }
        // Longest pattern wins; equal length: the earlier entry in the file.
        self.rules
            .iter()
            .filter(|r| r.glob.as_ref().is_some_and(|g| g.is_match(&rel)))
            .reduce(|best, r| if r.pattern.len() > best.pattern.len() { r } else { best })
            .map(|r| (r.mode, r.pattern.as_str()))
    }

    /// `(mode, matching key)` for a root-relative path, or `None` when no rule matches. The policy
    /// file itself is never looser than `propose`, whatever the file says (an agent that rewrites the
    /// policy must not be able to unprotect it), and an additional policy can only make it stricter.
    pub fn lookup(&self, rel: &str) -> Option<(Mode, &str)> {
        let mut best = self.lookup_own(rel);
        for a in &self.also {
            if let Some(c) = a.lookup(rel) {
                if !matches!(best, Some(b) if b.0.rank() >= c.0.rank()) {
                    best = Some(c);
                }
            }
        }
        if folded(rel) == folded(POLICY_FILE) && !matches!(best, Some(b) if b.0.rank() >= Mode::Propose.rank()) {
            return Some((Mode::Propose, POLICY_FILE));
        }
        best
    }
}

/// What keeps applying next to the defaults while the policy file is broken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kept {
    /// The approved policy file: the user's approval, else the file at git `HEAD`.
    Approved,
    /// The last version of the file AMark (or `amark`) could read.
    LastValid,
}

impl Kept {
    pub fn as_str(self) -> &'static str {
        match self {
            Kept::Approved => "approved",
            Kept::LastValid => "last_valid",
        }
    }
}

/// The policy of one root: the parsed rules, or the fallback plus the reason.
#[derive(Debug, Clone)]
pub struct LoadedPolicy {
    pub policy: Policy,
    pub error: Option<String>,
    /// The fallback is in use (a broken file).
    pub fallback: bool,
    /// A broken file only: the earlier policy that applies as well (`None`: only the defaults).
    pub kept: Option<Kept>,
    /// Symlinks named by an exact rule: `(canonical target, mode of the rule, the rule's key)`. A
    /// protected symlink protects its target as well (see `symlink_targets`).
    pub aliases: Vec<(PathBuf, Mode, String)>,
    /// A readable policy that could not be remembered as the last readable one (A9): said in the UI,
    /// because a later break would then fall back further than the user expects.
    pub memory_error: Option<String>,
}

/// Protected symlinks. A file that is protected by name (`CLAUDE.md`) and is a symlink to another
/// file (`instructions.md`) is protected under both names: the lookup by the named path uses the
/// rules for that name, and the target inherits the mode of every exact rule whose path links to it
/// (glob rules protect the named link only; their targets are not searched for). The same list is
/// used by the app, the bridge, the hook and `amark check`.
pub fn symlink_targets(root: &Path, policy: &Policy) -> Vec<(PathBuf, Mode, String)> {
    let mut out = vec![];
    for (key, mode, exact) in policy.entries() {
        if !exact {
            continue;
        }
        let p = root.join(&key);
        if std::fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
            let target = canonical(&p);
            if target != p {
                out.push((target, mode, key));
            }
        }
    }
    out
}

pub fn load_policy(root: &Path) -> LoadedPolicy {
    load_policy_with(root, &crate::guard::store::Store::memory(), &crate::guard::store::Store::default_store())
}

/// `load_policy` with the stores spelled out: `memory` for the last readable version, `approvals`
/// for the approved one.
pub fn load_policy_with(root: &Path, memory: &crate::guard::store::Store, approvals: &crate::guard::store::Store) -> LoadedPolicy {
    let file = root.join(POLICY_FILE);
    let disk = std::fs::read_to_string(&file);
    let broken = |error: String| LoadedPolicy { policy: Policy::fallback(), error: Some(error), fallback: true, kept: None, aliases: vec![], memory_error: None };
    let mut l = match &disk {
        Ok(src) => match Policy::parse(src) {
            Ok(policy) => {
                let memory_error = memory.remember_valid(&file, src).err().map(|e| format!("The policy file could not be remembered ({e}); if it breaks later, only the approved version and the defaults will apply."));
                LoadedPolicy { policy, error: None, fallback: false, kept: None, aliases: vec![], memory_error }
            }
            Err(e) => broken(e),
        },
        // A symlink whose target is gone is a broken policy, not a missing one (F5-1): someone put
        // a link there, so the earlier rules must keep applying.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && std::fs::symlink_metadata(&file).is_ok_and(|m| m.file_type().is_symlink()) => broken(format!("the policy file is a symlink to a file that does not exist: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => LoadedPolicy { policy: Policy::default(), error: None, fallback: false, kept: None, aliases: vec![], memory_error: None },
        Err(e) => broken(format!("the policy file cannot be read: {e}")),
    };
    if l.fallback {
        // A broken file never lowers protection: what applied before keeps applying next to the defaults.
        let approved = approvals.approved(&file).text;
        for (kept, text) in [(Kept::LastValid, memory.last_valid(&file)), (Kept::Approved, approved)] {
            if let Some(Ok(earlier)) = text.map(|t| Policy::parse(&t)) {
                l.policy = l.policy.with_also(earlier);
                l.kept = Some(kept);
            }
        }
    } else if let Some(approved) = approvals.approval(&file).map(|a| a.text) {
        // A policy file that differs from the approved one (an outside change nobody has approved
        // yet, or a deleted file) cannot loosen anything: the approved rules keep applying next to it.
        if disk.as_deref().ok() != Some(approved.as_str()) {
            let extra = Policy::parse(&approved).unwrap_or_else(|_| Policy::fallback());
            l.policy = l.policy.with_also(extra);
        }
    }
    l.aliases = symlink_targets(root, &l.policy);
    l
}

// ---- root ----

fn canonical(p: &Path) -> PathBuf {
    crate::fsutil::canonical_path(p)
}

/// `(root, in_git)` for a file or folder: the nearest ancestor holding `.git` (file or folder, so
/// worktrees and submodules count), else the nearest ancestor holding an `.amark` folder.
pub fn find_root(path: &Path) -> Option<(PathBuf, bool)> {
    let start = canonical(path);
    let start = if start.is_dir() { start } else { start.parent()?.to_path_buf() };
    if let Some(g) = start.ancestors().find(|a| a.join(".git").exists()) {
        return Some((g.to_path_buf(), true));
    }
    start.ancestors().find(|a| a.join(".amark").is_dir()).map(|a| (a.to_path_buf(), false))
}

fn rel_of(root: &Path, file: &Path) -> Option<String> {
    let rel = file.strip_prefix(root).ok()?;
    Some(rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
}

// ---- front matter ----

fn strip_comment(v: &str) -> &str {
    match v.find(" #") {
        Some(i) => &v[..i],
        None => v,
    }
}

fn unquote(v: &str) -> &str {
    let v = strip_comment(v).trim();
    for q in ['"', '\''] {
        if let Some(inner) = v.strip_prefix(q).and_then(|s| s.strip_suffix(q)) {
            return inner;
        }
    }
    v
}

/// `text` cut to `FRONT_MATTER_LIMIT` bytes at a character boundary.
fn cut_to_limit(text: &str) -> &str {
    if text.len() <= FRONT_MATTER_LIMIT {
        return text;
    }
    let mut end = FRONT_MATTER_LIMIT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The mode requested by `amark: { agent: <mode> }` in the leading front matter block of `text`
/// (block or flow style); anything else is `None`.
pub fn frontmatter_mode(text: &str) -> Option<Mode> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = cut_to_limit(text);
    let mut lines = text.lines();
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    let mut in_amark = false;
    for line in lines {
        let t = line.trim_end();
        if t == "---" || t == "..." {
            return None;
        }
        if t.trim().is_empty() || t.trim_start().starts_with('#') {
            continue;
        }
        let indented = t.starts_with(' ') || t.starts_with('\t');
        if !indented {
            in_amark = false;
            if let Some(rest) = t.strip_prefix("amark:") {
                let rest = strip_comment(rest).trim();
                if let Some(flow) = rest.strip_prefix('{').and_then(|r| r.strip_suffix('}')) {
                    for part in flow.split(',') {
                        if let Some(v) = part.trim().strip_prefix("agent:") {
                            return Mode::parse(unquote(v));
                        }
                    }
                    return None;
                }
                in_amark = rest.is_empty();
            }
        } else if in_amark {
            if let Some(v) = t.trim_start().strip_prefix("agent:") {
                return Mode::parse(unquote(v));
            }
        }
    }
    None
}

/// The start of a file (lossy UTF-8), where its front matter is.
pub fn read_head(path: &Path) -> String {
    use std::io::Read;
    let Ok(f) = std::fs::File::open(path) else { return String::new() };
    let mut buf = Vec::new();
    let _ = f.take(FRONT_MATTER_LIMIT as u64).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

// ---- resolution ----

/// Mode of `path`, reading the file's own front matter from disk.
pub fn resolve_mode(path: &Path) -> ModeInfo {
    let fm = frontmatter_mode(&read_head(&canonical(path)));
    resolve_with(path, fm)
}

/// Mode of `path` with the front matter already parsed (the editor passes its unsaved text).
pub fn resolve_with(path: &Path, frontmatter: Option<Mode>) -> ModeInfo {
    let file = canonical(path);
    let root = find_root(&file);
    let loaded = root.as_ref().map(|(r, _)| load_policy(r));
    let r = root.as_ref().map(|(r, g)| (r.as_path(), *g));
    let mut info = resolve_in(&file, r, loaded.as_ref(), frontmatter);
    // A symlink is protected under the name it is reached by as well as under its target's name.
    let named = named_path(path);
    if named != file {
        let other = resolve_in(&named, r, loaded.as_ref(), frontmatter);
        if other.requested.rank() > info.requested.rank() {
            info.requested = other.requested;
            info.mode = other.mode;
            info.source = other.source;
            info.rule = other.rule;
            info.note = other.note;
        }
    }
    info
}

/// The path as it was named: the parent directory resolved, the last component (maybe a symlink) not.
fn named_path(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().map(|c| c.join(path)).unwrap_or_else(|_| path.to_path_buf()) };
    let abs = crate::fsutil::lexical_clean(&abs);
    match (abs.parent(), abs.file_name()) {
        (Some(p), Some(n)) => canonical(p).join(n),
        _ => abs,
    }
}

/// Resolution against an already loaded policy (a folder scan loads it once per root).
pub fn resolve_in(file: &Path, root: Option<(&Path, bool)>, loaded: Option<&LoadedPolicy>, frontmatter: Option<Mode>) -> ModeInfo {
    let in_git = root.is_some_and(|(_, g)| g);
    let rel = root.and_then(|(r, _)| rel_of(r, file));
    let mut info = ModeInfo {
        mode: Mode::Direct,
        requested: Mode::Direct,
        source: Source::Default,
        rule: None,
        root: root.map(|(r, _)| r.display().to_string()),
        rel: rel.clone(),
        in_git,
        policy_error: loaded.and_then(|l| l.error.clone()),
        policy_kept: loaded.and_then(|l| l.kept).map(|k| k.as_str().to_owned()),
        policy_file: root.map(|(r, _)| r.join(POLICY_FILE).display().to_string()),
        frontmatter,
        note: loaded.and_then(|l| l.memory_error.clone()),
    };
    if let (Some(l), Some(rel)) = (loaded, rel.as_deref()) {
        if let Some((mode, key)) = l.policy.lookup(rel) {
            info.requested = mode;
            info.rule = Some(key.to_owned());
            info.source = if l.fallback { Source::Fallback } else { Source::Policy };
        }
        // The target of a protected symlink inherits the protection of the link.
        if let Some((_, mode, key)) = l.aliases.iter().find(|(t, _, _)| t == file) {
            if mode.rank() > info.requested.rank() {
                info.requested = *mode;
                info.rule = Some(key.clone());
                info.source = if l.fallback { Source::Fallback } else { Source::Policy };
            }
        }
    }
    if let Some(fm) = frontmatter {
        if fm.rank() > info.requested.rank() {
            info.requested = fm;
            info.source = Source::Frontmatter;
        } else if fm != info.requested {
            info.note = Some(format!("The front matter asks for {}, which is looser than the policy; only a stricter mode takes effect.", fm.as_str()));
        }
    }
    info.mode = info.requested;
    if info.requested == Mode::Audit && !in_git {
        info.mode = Mode::Direct;
        info.note = Some("Audit needs a git repository; this file is treated as direct.".into());
    }
    info
}

// ---- writing ----

#[derive(Debug)]
pub struct SetOutcome {
    pub policy_file: PathBuf,
    pub root: PathBuf,
    /// The new text of the policy file (what M5b records as approved).
    pub content: String,
}

fn mode_without_exact(existing: &str, rel: &str) -> Result<Mode, String> {
    // What the file would resolve to if it had no exact entry of its own.
    let policy = Policy::parse(existing)?;
    let rest = Policy { rules: policy.rules.iter().filter(|r| !(r.exact && r.pattern == rel)).cloned().collect(), also: vec![] };
    Ok(rest.lookup(rel).map_or(Mode::Direct, |(m, _)| m))
}

/// Pure text edit: sets the exact entry for `rel` (or removes it when the other rules already give
/// `mode`), keeping every other entry and comment. `existing` is the current file text (or empty).
pub fn edit_policy_text(existing: &str, rel: &str, mode: Mode) -> Result<String, String> {
    let mut doc = existing.parse::<toml_edit::DocumentMut>().map_err(|e| format!("not valid TOML: {}", e.message()))?;
    // Refuse to rewrite a file whose other entries are already invalid: the user fixes it first.
    let natural = mode_without_exact(existing, rel)?;
    let keys: Vec<String> = doc.iter().map(|(k, _)| k.to_owned()).filter(|k| clean_key(k).as_deref() == Ok(rel)).collect();
    if natural == mode {
        for k in &keys {
            doc.remove(k);
        }
    } else if let Some(k) = keys.first() {
        let item = doc.get_mut(k).ok_or("the entry disappeared")?;
        let mut v = toml_edit::Value::from(mode.as_str());
        if let Some(old) = item.as_value() {
            *v.decor_mut() = old.decor().clone();
        }
        *item = toml_edit::Item::Value(v);
        for extra in &keys[1..] {
            doc.remove(extra);
        }
    } else {
        doc.insert(rel, toml_edit::value(mode.as_str()));
    }
    let mut out = doc.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

/// The text of a new policy file: every default protected entry as `propose`.
pub fn default_policy_text() -> String {
    DEFAULT_PROTECTED.iter().map(|k| format!("\"{k}\" = \"propose\"\n")).collect()
}

/// Sets the mode of one file in `<root>/.amark/policy.toml`, creating the folder and file when
/// needed. `fallback_root` is used when the file is in no repository and no folder has `.amark/`
/// (the open folder); without it the file's own folder becomes the root.
pub fn set_mode(path: &Path, mode: Mode, fallback_root: Option<&Path>) -> Result<SetOutcome, String> {
    let file = canonical(path);
    let root = match find_root(&file) {
        Some((r, _)) => r,
        None => {
            let fb = fallback_root.map(canonical).filter(|r| file.starts_with(r));
            fb.or_else(|| file.parent().map(Path::to_path_buf)).ok_or("the file has no folder")?
        }
    };
    let rel = rel_of(&root, &file).ok_or("the file is outside the project root")?;
    let policy_file = root.join(POLICY_FILE);
    let (existing, created) = match std::fs::read_to_string(&policy_file) {
        Ok(s) => (s, false),
        // A policy file made from the UI starts with the protected defaults, so creating it never
        // leaves the instruction files and the policy itself with less protection than before.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (default_policy_text(), true),
        Err(e) => return Err(format!("cannot read {}: {e}", policy_file.display())),
    };
    let content = edit_policy_text(&existing, &rel, mode).map_err(|e| format!("{} is broken ({e}). Fix it first; nothing was changed.", policy_file.display()))?;
    if content != existing || created {
        std::fs::create_dir_all(root.join(".amark")).map_err(|e| format!("cannot create .amark: {e}"))?;
        crate::fsutil::write_atomic_text(&policy_file, &content).map_err(|e| e.to_string())?;
    }
    Ok(SetOutcome { policy_file, root, content })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pol(src: &str) -> Policy {
        Policy::parse(src).unwrap()
    }

    #[test]
    fn a_key_covers_every_spelling_a_case_insensitive_disk_takes_for_it() {
        let p = Policy::fallback();
        for rel in ["claude.md", "Claude.MD", "docs/claude.md", "agents.md", ".Claude/Settings.json", ".AMARK/Policy.toml"] {
            assert_eq!(p.lookup(rel).map(|m| m.0), Some(Mode::Propose), "{rel} is a protected file on the default macOS disk");
        }
        // NFD and an invisible character are the same name there too.
        assert_eq!(pol("\"Notes/caf\u{e9}.md\" = \"audit\"\n").lookup("notes/cafe\u{301}.md").map(|m| m.0), Some(Mode::Audit));
        assert_eq!(pol("\"docs/*.md\" = \"audit\"\n").lookup("DOCS/A.MD").map(|m| m.0), Some(Mode::Audit));
        // Two keys for one file under different spellings: the stricter one applies.
        assert_eq!(pol("\"notes.md\" = \"direct\"\n\"NOTES.md\" = \"comment\"\n").lookup("Notes.md").map(|m| m.0), Some(Mode::Comment));
        assert_eq!(pol("\"NOTES.md\" = \"comment\"\n\"notes.md\" = \"direct\"\n").lookup("notes.md").map(|m| m.0), Some(Mode::Comment));
        // The policy file under another spelling is never looser than propose.
        assert_eq!(pol("\".amark/POLICY.toml\" = \"direct\"\n").lookup(".Amark/policy.TOML").map(|m| m.0), Some(Mode::Propose));
    }

    #[test]
    fn exact_beats_glob_and_longest_glob_wins() {
        let p = pol("\"docs/**\" = \"audit\"\n\"docs/private/**\" = \"propose\"\n\"docs/private/open.md\" = \"direct\"\n\"**/*.md\" = \"comment\"\n");
        assert_eq!(p.lookup("docs/a.md"), Some((Mode::Audit, "docs/**")));
        assert_eq!(p.lookup("docs/private/x.md"), Some((Mode::Propose, "docs/private/**")));
        assert_eq!(p.lookup("docs/private/open.md"), Some((Mode::Direct, "docs/private/open.md")), "exact path beats every glob");
        assert_eq!(p.lookup("other/n.md"), Some((Mode::Comment, "**/*.md")));
        assert_eq!(p.lookup("other/n.txt"), None);
    }

    #[test]
    fn star_does_not_cross_directories_and_double_star_matches_root_level() {
        let p = pol("\"*.md\" = \"audit\"\n\"**/CLAUDE.md\" = \"propose\"\n");
        assert_eq!(p.lookup("a.md").map(|x| x.0), Some(Mode::Audit));
        assert_eq!(p.lookup("sub/a.md"), None);
        assert_eq!(p.lookup("CLAUDE.md").map(|x| x.0), Some(Mode::Propose));
        assert_eq!(p.lookup("a/b/CLAUDE.md").map(|x| x.0), Some(Mode::Propose));
    }

    #[test]
    fn keys_are_cleaned_and_bad_entries_are_reported() {
        assert_eq!(pol("\"./notes/a.md\" = \"audit\"").lookup("notes/a.md").map(|x| x.0), Some(Mode::Audit));
        for bad in ["a = 3", "a = \"loose\"", "\"/abs/x.md\" = \"audit\"", "\"../x.md\" = \"audit\"", "[t]\nx = \"audit\"", "x = ", "\"[\" = \"audit\""] {
            assert!(Policy::parse(bad).is_err(), "{bad}");
        }
        let e = Policy::parse("a = \"loose\"").unwrap_err();
        assert!(e.contains("loose"), "{e}");
    }

    #[test]
    fn a_broken_policy_protects_the_default_set_and_reports_the_error() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "this is = not toml [").unwrap();
        std::fs::write(root.join("CLAUDE.md"), "x").unwrap();
        std::fs::write(root.join("notes.md"), "x").unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/CLAUDE.md"), "x").unwrap();
        let c = resolve_mode(&root.join("CLAUDE.md"));
        assert_eq!((c.mode, c.source), (Mode::Propose, Source::Fallback));
        assert!(c.policy_error.is_some());
        assert_eq!(resolve_mode(&root.join("sub/CLAUDE.md")).mode, Mode::Propose);
        let n = resolve_mode(&root.join("notes.md"));
        assert_eq!((n.mode, n.source), (Mode::Direct, Source::Default));
        assert!(n.policy_error.is_some(), "every file of the project knows the policy is broken");
    }

    /// A policy folder with `spec.md` and `notes.md`, outside or inside a (made up) git root.
    fn project(policy: &str) -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), policy).unwrap();
        std::fs::write(root.join("spec.md"), "x").unwrap();
        std::fs::write(root.join("notes.md"), "x").unwrap();
        (d, root)
    }

    #[test]
    fn a_typo_does_not_lower_the_protection_that_applied_last() {
        let (_d, root) = project("\"spec.md\" = \"propose\"\n\"notes.md\" = \"comment\"\n");
        assert_eq!(resolve_mode(&root.join("spec.md")).mode, Mode::Propose);
        std::fs::write(root.join(POLICY_FILE), "\"spec.md\" = \"propose\"\n\"notes.md\" = \"commnet\"\n").unwrap();
        let s = resolve_mode(&root.join("spec.md"));
        assert_eq!((s.mode, s.source, s.policy_kept.as_deref()), (Mode::Propose, Source::Fallback, Some("last_valid")));
        assert!(s.policy_error.is_some());
        assert_eq!(resolve_mode(&root.join("notes.md")).mode, Mode::Comment);
        // The defaults stay protected as well.
        assert_eq!(resolve_mode(&root.join("CLAUDE.md")).mode, Mode::Propose);
        // A later valid file replaces what is remembered, and a break after that keeps *it*.
        std::fs::write(root.join(POLICY_FILE), "\"notes.md\" = \"propose\"\n").unwrap();
        assert_eq!(resolve_mode(&root.join("spec.md")).mode, Mode::Direct);
        std::fs::write(root.join(POLICY_FILE), "[[[").unwrap();
        assert_eq!(resolve_mode(&root.join("spec.md")).mode, Mode::Direct);
        assert_eq!(resolve_mode(&root.join("notes.md")).mode, Mode::Propose);
    }

    /// A9: a valid policy over 2 MiB is remembered like any other.
    #[test]
    fn a_large_valid_policy_is_remembered_too() {
        let mut big = String::from("\"spec.md\" = \"propose\"\n");
        while big.len() <= 3 * 1024 * 1024 {
            big.push_str("# padding padding padding padding padding padding padding padding padding\n");
        }
        let (_d, root) = project(&big);
        assert_eq!(resolve_mode(&root.join("spec.md")).mode, Mode::Propose);
        std::fs::write(root.join(POLICY_FILE), "[[[").unwrap();
        let s = resolve_mode(&root.join("spec.md"));
        assert_eq!((s.mode, s.policy_kept.as_deref()), (Mode::Propose, Some("last_valid")));
    }

    /// A9: when the last readable policy cannot be remembered, the UI is told.
    #[test]
    fn a_policy_that_cannot_be_remembered_says_so() {
        use std::os::unix::fs::PermissionsExt;
        let (d, root) = project("\"spec.md\" = \"propose\"\n");
        let data = d.path().join("ro");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o500)).unwrap();
        let memory = crate::guard::store::Store::at(&data);
        let l = load_policy_with(&root, &memory, &crate::guard::store::Store::at(&d.path().join("approvals")));
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(l.memory_error.as_deref().is_some_and(|e| e.contains("could not be remembered")), "{:?}", l.memory_error);
        let info = resolve_in(&root.join("spec.md"), Some((&root, false)), Some(&l), None);
        assert!(info.note.as_deref().is_some_and(|n| n.contains("could not be remembered")), "{:?}", info.note);
    }

    #[test]
    fn a_broken_policy_nothing_is_known_about_says_so() {
        let (_d, root) = project("\"spec.md\" = \"propse\"\n");
        let s = resolve_mode(&root.join("spec.md"));
        assert_eq!((s.mode, s.policy_kept), (Mode::Direct, None));
        assert!(s.policy_error.is_some());
        let fine = project("\"spec.md\" = \"propose\"\n").1;
        assert_eq!(resolve_mode(&fine.join("spec.md")).policy_kept, None, "only a broken file keeps something");
    }

    #[test]
    fn a_broken_policy_never_seen_before_keeps_what_git_head_has() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        let git = |args: &[&str]| std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"]).args(args).current_dir(&root).output().is_ok_and(|o| o.status.success());
        if !git(&["init", "-q"]) {
            return;
        }
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "\"spec.md\" = \"propose\"\n").unwrap();
        std::fs::write(root.join("spec.md"), "x").unwrap();
        assert!(git(&["add", "-A"]) && git(&["commit", "-qm", "policy"]));
        std::fs::write(root.join(POLICY_FILE), "\"spec.md\" = \n").unwrap();
        let s = resolve_mode(&root.join("spec.md"));
        assert_eq!((s.mode, s.policy_kept.as_deref()), (Mode::Propose, Some("approved")));
    }

    #[test]
    fn root_is_the_git_top_level_else_the_nearest_amark_folder() {
        let d = tempfile::tempdir().unwrap();
        let base = canonical(d.path());
        // a/ has .amark but no git, b/ is a git repository (with a .git *file*, like a worktree)
        std::fs::create_dir_all(base.join("a/.amark")).unwrap();
        std::fs::create_dir_all(base.join("a/deep/er")).unwrap();
        std::fs::create_dir_all(base.join("b/sub")).unwrap();
        std::fs::write(base.join("b/.git"), "gitdir: /elsewhere").unwrap();
        std::fs::write(base.join("a/deep/er/x.md"), "x").unwrap();
        std::fs::write(base.join("b/sub/y.md"), "y").unwrap();
        std::fs::write(base.join("loose.md"), "z").unwrap();
        assert_eq!(find_root(&base.join("a/deep/er/x.md")), Some((base.join("a"), false)));
        assert_eq!(find_root(&base.join("b/sub/y.md")), Some((base.join("b"), true)));
        assert_eq!(find_root(&base.join("b/sub")), Some((base.join("b"), true)), "a folder resolves too");
        assert_eq!(find_root(&base.join("loose.md")), None);
        let i = resolve_mode(&base.join("a/deep/er/x.md"));
        assert_eq!(i.rel.as_deref(), Some("deep/er/x.md"));
        assert!(!i.in_git);
        let none = resolve_mode(&base.join("loose.md"));
        assert_eq!((none.mode, none.root), (Mode::Direct, None));
    }

    #[test]
    fn a_git_root_wins_over_an_amark_folder_above_it() {
        let d = tempfile::tempdir().unwrap();
        let base = canonical(d.path());
        std::fs::create_dir_all(base.join(".amark")).unwrap();
        std::fs::create_dir_all(base.join("repo/.git")).unwrap();
        std::fs::write(base.join("repo/x.md"), "x").unwrap();
        assert_eq!(find_root(&base.join("repo/x.md")), Some((base.join("repo"), true)));
    }

    #[test]
    fn front_matter_can_only_make_a_file_stricter() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "\"a.md\" = \"audit\"\n\"b.md\" = \"propose\"\n").unwrap();
        let f = root.join("f.md");
        std::fs::write(&f, "x").unwrap();
        let up = resolve_with(&f, Some(Mode::Propose));
        assert_eq!((up.mode, up.source), (Mode::Propose, Source::Frontmatter));
        let a = resolve_with(&root.join("a.md"), Some(Mode::Direct));
        assert_eq!((a.mode, a.source), (Mode::Audit, Source::Policy), "looser front matter is ignored");
        assert!(a.note.is_some());
        let b = resolve_with(&root.join("b.md"), Some(Mode::Audit));
        assert_eq!(b.mode, Mode::Propose);
        let c = resolve_with(&root.join("b.md"), Some(Mode::Comment));
        assert_eq!(c.mode, Mode::Comment, "comment is stricter than propose");
        assert_eq!(c.rule.as_deref(), Some("b.md"));
        assert_eq!(resolve_with(&f, None).mode, Mode::Direct);
    }

    #[test]
    fn front_matter_is_read_from_disk() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("f.md"), "---\ntitle: T\namark:\n  agent: propose # why\n---\nbody\n").unwrap();
        assert_eq!(resolve_mode(&root.join("f.md")).mode, Mode::Propose);
    }

    #[test]
    fn audit_outside_git_is_direct() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "\"a.md\" = \"audit\"\n").unwrap();
        std::fs::write(root.join("a.md"), "x").unwrap();
        let i = resolve_mode(&root.join("a.md"));
        assert_eq!((i.mode, i.requested), (Mode::Direct, Mode::Audit));
        assert!(i.note.as_deref().unwrap().contains("git"));
        std::fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(resolve_mode(&root.join("a.md")).mode, Mode::Audit);
        // front matter audit outside git: also direct
        assert_eq!(resolve_with(&root.join("a.md"), Some(Mode::Audit)).mode, Mode::Audit);
    }

    #[test]
    fn front_matter_forms() {
        let fm = |s: &str| frontmatter_mode(s);
        assert_eq!(fm("---\namark:\n  agent: audit\n---\n"), Some(Mode::Audit));
        assert_eq!(fm("---\namark: { agent: \"comment\" }\n---\n"), Some(Mode::Comment));
        assert_eq!(fm("---\namark: {other: 1, agent: propose}\n---\n"), Some(Mode::Propose));
        assert_eq!(fm("---\r\namark:\r\n  agent: propose\r\n---\r\n"), Some(Mode::Propose));
        assert_eq!(fm("\u{feff}---\namark:\n  agent: 'audit'\n---\n"), Some(Mode::Audit));
        assert_eq!(fm("---\ntags:\n  agent: propose\n---\n"), None, "only under amark:");
        assert_eq!(fm("---\namark:\n  agent: loose\n---\n"), None);
        assert_eq!(fm("---\ntitle: x\n---\namark:\n  agent: propose\n"), None, "after the block");
        assert_eq!(fm("no front matter\n"), None);
        assert_eq!(fm("---\namark:\n  other: 1\ntitle: x\n  agent: propose\n---\n"), None, "a later top-level key ends the mapping");
    }

    #[test]
    fn editing_keeps_comments_and_other_entries() {
        let src = "# policy of this project\n\"CLAUDE.md\" = \"propose\"   # protected\n\"docs/**\" = \"audit\"\n";
        let out = edit_policy_text(src, "notes/a.md", Mode::Propose).unwrap();
        assert!(out.starts_with("# policy of this project\n"));
        assert!(out.contains("\"CLAUDE.md\" = \"propose\"   # protected"));
        assert!(out.contains("\"notes/a.md\" = \"propose\""));
        let again = edit_policy_text(&out, "notes/a.md", Mode::Comment).unwrap();
        assert!(again.contains("\"notes/a.md\" = \"comment\""));
        assert!(!again.contains("\"notes/a.md\" = \"propose\""));
        // keeps the trailing comment of an updated entry
        let upd = edit_policy_text(src, "CLAUDE.md", Mode::Comment).unwrap();
        assert!(upd.contains("\"CLAUDE.md\" = \"comment\"   # protected"), "{upd}");
    }

    #[test]
    fn setting_what_the_rules_already_give_removes_the_exact_entry() {
        let src = "\"docs/**\" = \"audit\"\n";
        // direct under an audit glob needs an explicit entry
        let explicit = edit_policy_text(src, "docs/x.md", Mode::Direct).unwrap();
        assert!(explicit.contains("\"docs/x.md\" = \"direct\""));
        // going back to audit drops it again
        assert_eq!(edit_policy_text(&explicit, "docs/x.md", Mode::Audit).unwrap(), src);
        // direct where nothing matches: no entry at all
        assert_eq!(edit_policy_text("\"a.md\" = \"audit\"\n", "a.md", Mode::Direct).unwrap(), "");
        // a file that has no policy yet
        assert_eq!(edit_policy_text("", "a.md", Mode::Direct).unwrap(), "");
    }

    #[test]
    fn set_mode_creates_the_folder_and_round_trips() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let f = root.join("sub/my note.md");
        std::fs::write(&f, "x").unwrap();
        let out = set_mode(&f, Mode::Audit, None).unwrap();
        assert_eq!(out.root, root);
        assert!(root.join(POLICY_FILE).is_file());
        assert_eq!(std::fs::read_to_string(root.join(POLICY_FILE)).unwrap(), format!("{}\"sub/my note.md\" = \"audit\"\n", default_policy_text()), "a new policy file starts with the protected defaults");
        assert_eq!(resolve_mode(&f).mode, Mode::Audit);
        set_mode(&f, Mode::Direct, None).unwrap();
        assert_eq!(resolve_mode(&f).mode, Mode::Direct);
        assert_eq!(std::fs::read_to_string(root.join(POLICY_FILE)).unwrap(), default_policy_text());
    }

    #[test]
    fn set_mode_refuses_to_touch_a_broken_policy() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "a = \"nonsense\"\n").unwrap();
        std::fs::write(root.join("x.md"), "x").unwrap();
        let e = set_mode(&root.join("x.md"), Mode::Audit, None).unwrap_err();
        assert!(e.contains("broken") && e.contains("nonsense"), "{e}");
        assert_eq!(std::fs::read_to_string(root.join(POLICY_FILE)).unwrap(), "a = \"nonsense\"\n");
    }

    #[test]
    fn set_mode_without_a_root_uses_the_open_folder_or_the_files_folder() {
        let d = tempfile::tempdir().unwrap();
        let base = canonical(d.path());
        std::fs::create_dir_all(base.join("proj/sub")).unwrap();
        std::fs::write(base.join("proj/sub/a.md"), "x").unwrap();
        let o = set_mode(&base.join("proj/sub/a.md"), Mode::Propose, Some(&base.join("proj"))).unwrap();
        assert_eq!(o.root, base.join("proj"));
        assert!(base.join("proj/.amark/policy.toml").is_file());
        // and the next lookup finds that root without a hint
        assert_eq!(resolve_mode(&base.join("proj/sub/a.md")).mode, Mode::Propose);
        std::fs::write(base.join("b.md"), "x").unwrap();
        let o2 = set_mode(&base.join("b.md"), Mode::Comment, Some(&base.join("proj"))).unwrap();
        assert_eq!(o2.root, base, "a hint that does not contain the file is ignored");
    }
    #[test]
    fn front_matter_has_one_limit_for_text_and_disk() {
        let pad = "x: y\n".repeat(FRONT_MATTER_LIMIT / 5); // pushes `amark:` past the limit
        let late = format!("---\n{pad}amark:\n  agent: propose\n---\nbody\n");
        assert_eq!(frontmatter_mode(&late), None, "past the limit it does not count, from text ...");
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("late.md"), &late).unwrap();
        assert_eq!(resolve_mode(&root.join("late.md")).mode, Mode::Direct, "... and from disk");
        let early = format!("---\namark:\n  agent: propose\n{pad}---\nbody\n");
        assert_eq!(frontmatter_mode(&early), Some(Mode::Propose));
        // multi-byte text around the cut does not panic
        let wide = format!("---\ntitle: {}\n---\n", "å".repeat(FRONT_MATTER_LIMIT));
        assert_eq!(frontmatter_mode(&wide), None);
        // no extension needed
        std::fs::write(root.join("NOTES"), "---\namark:\n  agent: comment\n---\n").unwrap();
        assert_eq!(resolve_mode(&root.join("NOTES")).mode, Mode::Comment);
    }

    #[test]
    fn the_policy_file_is_always_protected_whatever_it_says() {
        assert_eq!(pol("").lookup(POLICY_FILE).map(|x| x.0), Some(Mode::Propose));
        assert_eq!(pol("\".amark/policy.toml\" = \"direct\"\n").lookup(POLICY_FILE).map(|x| x.0), Some(Mode::Propose));
        assert_eq!(pol("\".amark/policy.toml\" = \"comment\"\n").lookup(POLICY_FILE).map(|x| x.0), Some(Mode::Comment));
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "\"a.md\" = \"audit\"\n").unwrap();
        assert_eq!(resolve_mode(&root.join(POLICY_FILE)).mode, Mode::Propose);
    }

    #[test]
    fn an_additional_approved_policy_can_only_make_things_stricter() {
        let working = pol("\"CLAUDE.md\" = \"direct\"\n\"a.md\" = \"audit\"\n");
        let approved = pol("\"CLAUDE.md\" = \"propose\"\n");
        let both = working.with_also(approved);
        assert_eq!(both.lookup("CLAUDE.md").map(|x| x.0), Some(Mode::Propose));
        assert_eq!(both.lookup("a.md").map(|x| x.0), Some(Mode::Audit));
    }

    #[test]
    fn a_new_policy_file_from_the_ui_starts_with_the_defaults() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("n.md"), "x").unwrap();
        std::fs::write(root.join("CLAUDE.md"), "x").unwrap();
        set_mode(&root.join("n.md"), Mode::Audit, None).unwrap();
        for k in DEFAULT_PROTECTED {
            assert!(Policy::parse(&std::fs::read_to_string(root.join(POLICY_FILE)).unwrap()).unwrap().entries().iter().any(|e| e.0 == *k && e.1 == Mode::Propose), "{k}");
        }
        assert_eq!(resolve_mode(&root.join("CLAUDE.md")).mode, Mode::Propose);
        assert_eq!(resolve_mode(&root.join(".claude/settings.local.json")).mode, Mode::Propose);
        assert_eq!(resolve_mode(&root.join("n.md")).mode, Mode::Audit);
    }

    #[cfg(unix)]
    #[test]
    fn a_protected_symlink_protects_its_target_and_the_target_its_links() {
        let d = tempfile::tempdir().unwrap();
        let root = canonical(d.path());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join(POLICY_FILE), "\"CLAUDE.md\" = \"propose\"\n\"**/CLAUDE.md\" = \"propose\"\n").unwrap();
        std::fs::write(root.join("instructions.md"), "x").unwrap();
        std::fs::write(root.join("sub/real.md"), "x").unwrap();
        std::os::unix::fs::symlink("instructions.md", root.join("CLAUDE.md")).unwrap();
        std::os::unix::fs::symlink("real.md", root.join("sub/CLAUDE.md")).unwrap();
        // by the link's name and by the target's name (exact rule), resolved or not
        assert_eq!(resolve_mode(&root.join("CLAUDE.md")).mode, Mode::Propose);
        assert_eq!(resolve_mode(&root.join("instructions.md")).mode, Mode::Propose, "the target of an exact-rule link");
        // a link matched by a glob is protected by name
        assert_eq!(resolve_mode(&root.join("sub/CLAUDE.md")).mode, Mode::Propose);
        assert_eq!(resolve_mode(&root.join("sub/real.md")).mode, Mode::Direct, "glob-matched link targets are not searched for (documented)");
    }
}
