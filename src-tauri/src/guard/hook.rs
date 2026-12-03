//! `amark hook pre-tool`: the Claude Code `PreToolUse` hook. Reads the hook JSON, answers with a
//! deny (and a reason the agent can act on) or lets the call through.
//!
//! The rules (docs/PLAN.md, "Hooks"):
//! - Edit / Write / MultiEdit / NotebookEdit on a `propose` or `comment` file: deny.
//! - Bash: write-like use of such a file (`>`/`>>`, `tee`, `sed -i`, `perl -i`, `cp`/`mv`/`rm`/`ln`/
//!   `truncate`/`dd`, ...), writes to `.git/hooks` and `.git/config`, writes into AMark's app data,
//!   `git commit --no-verify` / `-n`, `core.hooksPath`, and `amark init`: deny.
//!   Reading commands (`cat`, `grep`, `git diff`, ...) and plain `git add` / `git commit` pass.
//!
//! The Bash part is a heuristic by design: a small shell lexer (quotes, `;` `&&` `|`, redirections,
//! heredocs, `$(...)`, `bash -c`) and per-command rules. It stops mistakes and forgetfulness, not
//! an agent that sets out to get around it (see docs/PLAN.md: no CI or server layer).

use crate::fsutil::{canonical_path, same_name, starts_with_folded};
use crate::policy::{self, Mode};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq, Clone)]
pub enum Verdict {
    Allow,
    Deny(String),
}

#[derive(Clone)]
pub struct Env {
    pub cwd: PathBuf,
    pub home: PathBuf,
    /// AMark's app data folder (approvals, proposals).
    pub data_dir: PathBuf,
    /// Mode lookup (the real one reads the policy file; tests can inject).
    pub mode_of: std::rc::Rc<dyn Fn(&Path) -> Mode>,
}

impl Env {
    pub fn real(cwd: PathBuf) -> Env {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
        Env { cwd, home, data_dir: canonical_path(&super::data_dir()), mode_of: std::rc::Rc::new(|p| policy::resolve_mode(p).mode) }
    }
}

/// The hook output for a verdict (`None` = allow: print nothing, exit 0).
pub fn output_json(v: &Verdict) -> Option<Value> {
    match v {
        Verdict::Allow => None,
        Verdict::Deny(reason) => Some(serde_json::json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }
        })),
    }
}

/// Evaluates a PreToolUse hook input (the JSON Claude Code sends on stdin).
pub fn evaluate(input: &Value, default_cwd: &Path) -> Verdict {
    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let cwd = input.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()).map(PathBuf::from).unwrap_or_else(|| default_cwd.to_path_buf());
    let env = Env::real(cwd);
    evaluate_with(tool, input.get("tool_input").unwrap_or(&Value::Null), &env)
}

pub fn evaluate_with(tool: &str, tool_input: &Value, env: &Env) -> Verdict {
    match tool {
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => {
            let key = if tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
            let Some(p) = tool_input.get(key).and_then(Value::as_str).or_else(|| tool_input.get("file_path").and_then(Value::as_str)).or_else(|| tool_input.get("path").and_then(Value::as_str)) else {
                return Verdict::Allow;
            };
            match guarded_paths(p, env).into_iter().next() {
                Some(g) => Verdict::Deny(g.message(tool_name_phrase(tool), env)),
                None => Verdict::Allow,
            }
        }
        "Bash" => match tool_input.get("command").and_then(Value::as_str) {
            Some(c) => check_bash(c, env),
            None => Verdict::Allow,
        },
        _ => Verdict::Allow,
    }
}

fn tool_name_phrase(tool: &str) -> String {
    format!("the {tool} tool")
}

// ---- what is guarded ----

#[derive(Debug, Clone)]
enum Guarded {
    Protected { path: PathBuf, mode: Mode },
    GitInternals(PathBuf),
    AppData(PathBuf),
    /// A Claude Code settings file (`.claude/settings[.local].json`, managed settings): a hook can be switched off there.
    ClaudeSettings(PathBuf),
}

impl Guarded {
    fn message(&self, how: String, env: &Env) -> String {
        match self {
            Guarded::Protected { path, mode: Mode::Comment } => {
                let rel = rel_display(path, env);
                format!(
                    "{rel} is in comment mode (see .amark/policy.toml): agents may only add comments there, in AMark, and must not change its text with {how}. Ask the user in your answer if the text should change, and carry on with other work."
                )
            }
            Guarded::Protected { path, .. } => {
                let rel = rel_display(path, env);
                format!(
                    "{rel} is a protected file (mode: propose in .amark/policy.toml): it must not be changed with {how}. Propose the change instead: call the MCP tool propose_edit (path, old_string/new_string or content, and a short reason), or run `amark propose {rel} --reason \"<why>\"` with the new text on stdin or --from <file>. The user approves it in AMark. You do not have to wait: carry on with other work and mention the proposal in your summary."
                )
            }
            Guarded::GitInternals(p) => format!(
                "{} is part of git's own configuration or hooks, where the commit check (amark check) lives. Changing it with {how} is blocked; ask the user if a hook needs to change.",
                rel_display(p, env)
            ),
            Guarded::ClaudeSettings(p) => format!(
                "{} is a Claude Code settings file; the amark hook that protects the user's approved files is configured there, and a setting in any settings file can switch it off. It must not be written with {how}, whatever the policy says. Ask the user to change it.",
                rel_display(p, env)
            ),
            Guarded::AppData(p) => format!(
                "{} is inside AMark's data folder, which holds the user's approvals and proposals. It must not be written with {how}; approvals are made by the user in AMark.",
                p.display()
            ),
        }
    }
}

fn rel_display(p: &Path, env: &Env) -> String {
    let cwd = canonical_path(&env.cwd);
    p.strip_prefix(&cwd).map(|r| r.display().to_string()).ok().filter(|s| !s.is_empty()).unwrap_or_else(|| p.display().to_string())
}

fn classify(path: &Path, env: &Env) -> Option<Guarded> {
    // Names are compared as a disk that ignores letter case does (`fsutil::same_name`).
    let comps: Vec<&std::ffi::OsStr> = path.components().map(|c| c.as_os_str()).collect();
    for i in 0..comps.len() {
        if same_name(comps[i], ".git") {
            match comps.get(i + 1) {
                Some(next) if same_name(next, "hooks") => return Some(Guarded::GitInternals(path.to_path_buf())),
                Some(next) if same_name(next, "config") && i + 2 == comps.len() => return Some(Guarded::GitInternals(path.to_path_buf())),
                _ => {}
            }
        }
    }
    if is_claude_settings(path, env) {
        return Some(Guarded::ClaudeSettings(path.to_path_buf()));
    }
    if starts_with_folded(path, &env.data_dir) || path.components().any(|c| same_name(c.as_os_str(), "com.atseland.amark")) {
        return Some(Guarded::AppData(path.to_path_buf()));
    }
    match (env.mode_of)(path) {
        m @ (Mode::Propose | Mode::Comment) => Some(Guarded::Protected { path: path.to_path_buf(), mode: m }),
        _ => None,
    }
}

/// Managed settings folders (`managed-settings.json`, `managed-settings.d/`).
const MANAGED_SETTINGS_DIRS: &[&str] = &["/Library/Application Support/ClaudeCode", "/etc/claude-code"];

/// The files Claude Code reads its settings (hooks, `disableAllHooks`) from, whatever the repo's
/// policy says: `settings.json` / `settings.local.json` inside any `.claude` folder (the project's
/// and the user's `~/.claude`), `$CLAUDE_CONFIG_DIR/settings*.json`, and the managed settings folders.
fn is_claude_settings(path: &Path, env: &Env) -> bool {
    if path.file_name().is_some_and(|n| same_name(n, "settings.json") || same_name(n, "settings.local.json")) {
        let parent = path.parent();
        if parent.and_then(Path::file_name).is_some_and(|p| same_name(p, ".claude")) {
            return true;
        }
        if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
            let dir = canonical_path(Path::new(&dir));
            if parent.is_some_and(|p| starts_with_folded(p, &dir) && starts_with_folded(&dir, p)) {
                return true;
            }
        }
        let _ = env;
    }
    MANAGED_SETTINGS_DIRS.iter().any(|d| starts_with_folded(path, Path::new(d)))
}

fn expand_home(token: &str, env: &Env) -> String {
    let home = env.home.to_string_lossy();
    if token == "~" {
        return home.into_owned();
    }
    if let Some(r) = token.strip_prefix("~/") {
        return format!("{home}/{r}");
    }
    for var in ["$HOME", "${HOME}"] {
        if let Some(r) = token.strip_prefix(var) {
            return format!("{home}{r}");
        }
    }
    token.to_owned()
}

/// The guarded files a path-like token (maybe a glob) names. A token with an unresolved variable or
/// command substitution is not resolvable and names nothing (known limit of the heuristic).
fn guarded_paths(token: &str, env: &Env) -> Vec<Guarded> {
    if token.is_empty() || token.contains('\u{0}') || token.contains('$') && !token.starts_with("$HOME") && !token.starts_with("${HOME}") {
        return vec![];
    }
    let t = expand_home(token, env);
    if t.contains('$') {
        return vec![];
    }
    let full = if Path::new(&t).is_absolute() { PathBuf::from(&t) } else { env.cwd.join(&t) };
    let name = full.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if name.contains(['*', '?', '[']) {
        let Some(dir) = full.parent() else { return vec![] };
        let Ok(glob) = globset::GlobBuilder::new(&name).literal_separator(true).build() else { return vec![] };
        let m = glob.compile_matcher();
        let mut out = vec![];
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                if m.is_match(e.file_name().to_string_lossy().as_ref()) {
                    out.extend(classify(&canonical_path(&e.path()), env));
                }
            }
        }
        return out;
    }
    // A symlink is guarded under the name it is reached by and under its target (see `policy::symlink_targets`).
    let mut out: Vec<Guarded> = classify(&canonical_path(&full), env).into_iter().collect();
    if out.is_empty() {
        if let (Some(parent), Some(n)) = (full.parent(), full.file_name()) {
            let named = canonical_path(parent).join(n);
            out.extend(classify(&named, env));
        }
    }
    out
}

// ---- shell lexer ----

#[derive(Default, Debug, Clone)]
struct Simple {
    words: Vec<String>,
    /// (operator, target) for file redirections that write: `>`, `>>`, `>|`, `&>`, `&>>`, `>&`, `<>`.
    writes: Vec<String>,
    heredocs: Vec<String>,
}

#[derive(Default)]
struct Lexed {
    commands: Vec<Simple>,
    /// Command substitutions and subshell bodies found inside words.
    nested: Vec<String>,
}

#[allow(unused_assignments)]
fn lex(src: &str) -> Lexed {
    let ch: Vec<char> = src.chars().collect();
    let n = ch.len();
    let mut i = 0;
    let mut out = Lexed::default();
    let mut cur = Simple::default();
    let mut word = String::new();
    let mut in_word = false;
    // heredocs waiting for the end of the line: (delimiter, strip tabs)
    let mut pending: Vec<(String, bool)> = vec![];

    macro_rules! end_word {
        () => {
            if in_word {
                cur.words.push(std::mem::take(&mut word));
                in_word = false;
            }
        };
    }
    macro_rules! end_cmd {
        () => {
            end_word!();
            if !cur.words.is_empty() || !cur.writes.is_empty() || !cur.heredocs.is_empty() {
                out.commands.push(std::mem::take(&mut cur));
            }
        };
    }

    // Reads a word starting at `i` (for redirect targets and heredoc delimiters): quotes removed.
    fn read_word(ch: &[char], mut i: usize, nested: &mut Vec<String>) -> (String, usize) {
        let n = ch.len();
        while i < n && (ch[i] == ' ' || ch[i] == '\t') {
            i += 1;
        }
        let mut w = String::new();
        while i < n && !" \t\n;|&()<>".contains(ch[i]) {
            match ch[i] {
                '\'' => {
                    i += 1;
                    while i < n && ch[i] != '\'' {
                        w.push(ch[i]);
                        i += 1;
                    }
                    i += 1;
                }
                '"' => {
                    i += 1;
                    while i < n && ch[i] != '"' {
                        if ch[i] == '\\' && i + 1 < n {
                            i += 1;
                        }
                        if ch[i] == '$' && i + 1 < n && ch[i + 1] == '(' {
                            let (inner, next) = take_paren(ch, i + 1);
                            nested.push(inner);
                            w.push('\u{0}');
                            i = next;
                            continue;
                        }
                        w.push(ch[i]);
                        i += 1;
                    }
                    i += 1;
                }
                '\\' if i + 1 < n => {
                    w.push(ch[i + 1]);
                    i += 2;
                }
                '$' if i + 1 < n && ch[i + 1] == '(' => {
                    let (inner, next) = take_paren(ch, i + 1);
                    nested.push(inner);
                    w.push('\u{0}');
                    i = next;
                }
                c => {
                    w.push(c);
                    i += 1;
                }
            }
        }
        (w, i)
    }

    // `ch[at] == '('`: returns the text up to the matching `)` and the index after it.
    fn take_paren(ch: &[char], at: usize) -> (String, usize) {
        let n = ch.len();
        let mut depth = 0;
        let mut i = at;
        let mut s = String::new();
        let mut q: Option<char> = None;
        while i < n {
            let c = ch[i];
            if let Some(qc) = q {
                if c == qc {
                    q = None;
                }
                s.push(c);
                i += 1;
                continue;
            }
            match c {
                '\'' | '"' => {
                    q = Some(c);
                    s.push(c);
                }
                '(' => {
                    depth += 1;
                    if depth > 1 {
                        s.push(c);
                    }
                }
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        return (s, i + 1);
                    }
                    s.push(c);
                }
                _ => s.push(c),
            }
            i += 1;
        }
        (s, n)
    }

    while i < n {
        let c = ch[i];
        match c {
            ' ' | '\t' => {
                end_word!();
                i += 1;
            }
            '\n' => {
                end_cmd!();
                i += 1;
                if !pending.is_empty() {
                    let heredocs = std::mem::take(&mut pending);
                    for (delim, strip) in heredocs {
                        let mut body = String::new();
                        while i < n {
                            let end = ch[i..].iter().position(|c| *c == '\n').map_or(n, |p| i + p);
                            let line: String = ch[i..end].iter().collect();
                            i = (end + 1).min(n);
                            let cmp = if strip { line.trim_start_matches('\t') } else { line.as_str() };
                            if cmp == delim {
                                break;
                            }
                            body.push_str(&line);
                            body.push('\n');
                        }
                        // attach to the most recent command that has the heredoc operator
                        if let Some(c) = out.commands.iter_mut().rev().find(|c| c.heredocs.iter().any(String::is_empty)) {
                            if let Some(slot) = c.heredocs.iter_mut().find(|h| h.is_empty()) {
                                *slot = body;
                            }
                        }
                    }
                }
            }
            ';' | '(' | ')' => {
                end_cmd!();
                i += 1;
            }
            '|' => {
                end_cmd!();
                i += 1;
                if i < n && (ch[i] == '|' || ch[i] == '&') {
                    i += 1;
                }
            }
            '&' => {
                if i + 1 < n && ch[i + 1] == '>' {
                    end_word!();
                    let mut op = "&>".to_owned();
                    i += 2;
                    if i < n && ch[i] == '>' {
                        op.push('>');
                        i += 1;
                    }
                    let (t, next) = read_word(&ch, i, &mut out.nested);
                    i = next;
                    cur.writes.push(t);
                    let _ = op;
                } else {
                    end_cmd!();
                    i += 1;
                    if i < n && ch[i] == '&' {
                        i += 1;
                    }
                }
            }
            '>' | '<' => {
                // a bare number before the operator is a file descriptor, not an argument
                if in_word && word.chars().all(|d| d.is_ascii_digit()) {
                    word.clear();
                    in_word = false;
                } else {
                    end_word!();
                }
                let is_out = c == '>';
                let mut j = i + 1;
                let mut op = c.to_string();
                while j < n && matches!(ch[j], '>' | '<' | '&' | '|' | '-') && op.len() < 3 {
                    if ch[j] == '-' && !(op == "<<") {
                        break;
                    }
                    op.push(ch[j]);
                    j += 1;
                }
                i = j;
                match op.as_str() {
                    "<<<" => {
                        let (_t, next) = read_word(&ch, i, &mut out.nested);
                        i = next;
                    }
                    "<<" | "<<-" => {
                        let (d, next) = read_word(&ch, i, &mut out.nested);
                        i = next;
                        pending.push((d, op == "<<-"));
                        cur.heredocs.push(String::new());
                    }
                    "<" | "<&" | "<(" => {
                        let (t, next) = read_word(&ch, i, &mut out.nested);
                        if i < n && ch[i] == '(' {
                            let (inner, nx) = take_paren(&ch, i);
                            out.nested.push(inner);
                            i = nx;
                        } else {
                            let _ = t;
                            i = next;
                        }
                    }
                    _ if is_out => {
                        if i < n && ch[i] == '(' {
                            let (inner, nx) = take_paren(&ch, i);
                            out.nested.push(inner);
                            i = nx;
                        } else {
                            let (t, next) = read_word(&ch, i, &mut out.nested);
                            i = next;
                            let dup = op.ends_with('&') && (t == "-" || (!t.is_empty() && t.chars().all(|d| d.is_ascii_digit())));
                            if !dup && !t.is_empty() {
                                cur.writes.push(t);
                            }
                        }
                    }
                    _ => {
                        let (_t, next) = read_word(&ch, i, &mut out.nested);
                        i = next;
                    }
                }
            }
            '#' if !in_word => {
                // comment to the end of the line
                while i < n && ch[i] != '\n' {
                    i += 1;
                }
            }
            _ => {
                // a word, with quotes
                in_word = true;
                match c {
                    '\'' => {
                        i += 1;
                        while i < n && ch[i] != '\'' {
                            word.push(ch[i]);
                            i += 1;
                        }
                        i += 1;
                    }
                    '"' => {
                        i += 1;
                        while i < n && ch[i] != '"' {
                            if ch[i] == '\\' && i + 1 < n {
                                i += 1;
                            }
                            if ch[i] == '$' && i + 1 < n && ch[i + 1] == '(' {
                                let (inner, next) = take_paren(&ch, i + 1);
                                out.nested.push(inner);
                                word.push('\u{0}');
                                i = next;
                                continue;
                            }
                            if ch[i] == '`' {
                                let mut j = i + 1;
                                let mut inner = String::new();
                                while j < n && ch[j] != '`' {
                                    inner.push(ch[j]);
                                    j += 1;
                                }
                                out.nested.push(inner);
                                word.push('\u{0}');
                                i = j + 1;
                                continue;
                            }
                            word.push(ch[i]);
                            i += 1;
                        }
                        i += 1;
                    }
                    '\\' if i + 1 < n => {
                        word.push(ch[i + 1]);
                        i += 2;
                    }
                    '$' if i + 1 < n && ch[i + 1] == '(' => {
                        let (inner, next) = take_paren(&ch, i + 1);
                        out.nested.push(inner);
                        word.push('\u{0}');
                        i = next;
                    }
                    '$' if i + 1 < n && ch[i + 1] == '\'' => {
                        i += 1; // $'...' : treat as '...'
                    }
                    '`' => {
                        let mut j = i + 1;
                        let mut inner = String::new();
                        while j < n && ch[j] != '`' {
                            inner.push(ch[j]);
                            j += 1;
                        }
                        out.nested.push(inner);
                        word.push('\u{0}');
                        i = j + 1;
                    }
                    other => {
                        word.push(other);
                        i += 1;
                    }
                }
            }
        }
    }
    end_cmd!();
    out
}

// ---- Bash rules ----

const KEYWORDS: &[&str] = &["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "case", "esac", "{", "}", "!", "time", "function"];
const SHELLS: &[&str] = &["bash", "sh", "zsh", "dash", "ksh", "fish"];
/// Commands that take the real command as an argument; their own flags are skipped (and the ones that take a value).
const WRAPPERS: &[(&str, &[&str])] = &[
    ("sudo", &["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T"]),
    ("doas", &["-u"]),
    ("command", &[]),
    ("builtin", &[]),
    ("exec", &["-a"]),
    ("nohup", &[]),
    ("time", &[]),
    ("nice", &["-n"]),
    ("env", &["-u", "-C", "-S"]),
    ("stdbuf", &["-i", "-o", "-e"]),
    ("setsid", &[]),
    ("caffeinate", &["-t", "-w"]),
    ("timeout", &["-s", "-k"]),
    ("xargs", &["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"]),
    ("watch", &["-n", "-d"]),
];
const INTERPRETERS: &[&str] = &["python", "python3", "python2", "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "osascript", "lua", "awk", "gawk", "mawk", "swift", "Rscript", "julia", "tclsh", "expect"];
const EDITORS: &[&str] = &["ed", "ex", "vi", "vim", "nvim", "view", "nano", "pico", "emacs", "sponge"];
const DELETERS: &[&str] = &["rm", "unlink", "rmdir", "truncate", "shred", "trash"];
const HOOK_BYPASS_SUBS: &[&str] = &["commit", "merge", "rebase", "am", "cherry-pick", "revert", "pull"];

fn base(cmd: &str) -> &str {
    cmd.rsplit('/').next().unwrap_or(cmd)
}

fn is_assignment(w: &str) -> bool {
    match w.find('=') {
        Some(0) | None => false,
        Some(i) => w[..i].chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !w[..i].starts_with(|c: char| c.is_ascii_digit()),
    }
}

/// Short-flag cluster test: `-i`, `-i.bak`, `-ni`, `-pi` (letters, an `i` somewhere, optional suffix after it).
fn has_short_flag(arg: &str, letter: char) -> bool {
    arg.len() >= 2 && arg.starts_with('-') && !arg.starts_with("--") && arg[1..].chars().take_while(|c| c.is_ascii_alphabetic()).any(|c| c == letter)
}

fn deny(g: &Guarded, how: &str, env: &Env) -> Verdict {
    Verdict::Deny(g.message(how.to_owned(), env))
}

fn check_bash(command: &str, env: &Env) -> Verdict {
    let mut cwd = env.cwd.clone();
    check_script(command, env, &mut cwd, 0)
}

fn check_script(src: &str, env: &Env, cwd: &mut PathBuf, depth: usize) -> Verdict {
    if depth > 6 {
        return Verdict::Allow;
    }
    let lexed = lex(src);
    for n in &lexed.nested {
        if let v @ Verdict::Deny(_) = check_script(n, env, cwd, depth + 1) {
            return v;
        }
    }
    for cmd in &lexed.commands {
        let e = Env { cwd: cwd.clone(), ..env.clone() };
        if let v @ Verdict::Deny(_) = check_simple(cmd, &e, cwd, depth) {
            return v;
        }
    }
    Verdict::Allow
}

fn check_simple(cmd: &Simple, env: &Env, cwd: &mut PathBuf, depth: usize) -> Verdict {
    // redirections write to their target whatever the command is
    for t in &cmd.writes {
        if let Some(g) = guarded_paths(t, env).into_iter().next() {
            return deny(&g, "a shell redirection (> or >>)", env);
        }
    }
    let mut words: Vec<&str> = cmd.words.iter().map(String::as_str).collect();
    // keywords, assignments and wrappers in front of the command
    loop {
        match words.first().copied() {
            Some(w) if KEYWORDS.contains(&w) => {
                words.remove(0);
            }
            Some(w) if is_assignment(w) => {
                words.remove(0);
            }
            Some(w) if WRAPPERS.iter().any(|(n, _)| *n == base(w)) => {
                let flags_with_value = WRAPPERS.iter().find(|(n, _)| *n == base(w)).map(|(_, f)| *f).unwrap_or(&[]);
                let is_timeout = base(w) == "timeout";
                words.remove(0);
                while let Some(a) = words.first().copied() {
                    if a.starts_with('-') && a.len() > 1 {
                        words.remove(0);
                        if flags_with_value.contains(&a) && !words.is_empty() {
                            words.remove(0);
                        }
                    } else if is_assignment(a) {
                        words.remove(0);
                    } else {
                        break;
                    }
                }
                if is_timeout && !words.is_empty() {
                    words.remove(0); // the duration
                }
            }
            _ => break,
        }
    }
    let Some(first) = words.first().copied() else { return Verdict::Allow };
    let name = base(first);
    let args: Vec<&str> = words[1..].to_vec();
    let positional: Vec<&str> = args.iter().copied().filter(|a| !a.starts_with('-') || *a == "-").collect();
    let guard_any = |list: &[&str], how: &str| -> Option<Verdict> { list.iter().find_map(|t| guarded_paths(t, env).into_iter().next().map(|g| deny(&g, how, env))) };

    // shells: look into the script
    if SHELLS.contains(&name) {
        let mut it = args.iter();
        while let Some(a) = it.next() {
            if *a == "-c" || (a.starts_with('-') && !a.starts_with("--") && a.ends_with('c') && a.len() > 2) {
                if let Some(script) = it.next() {
                    return check_script(script, env, cwd, depth + 1);
                }
            }
        }
        for body in &cmd.heredocs {
            if let v @ Verdict::Deny(_) = check_script(body, env, cwd, depth + 1) {
                return v;
            }
        }
        return Verdict::Allow;
    }
    if name == "eval" {
        return check_script(&args.join(" "), env, cwd, depth + 1);
    }
    if name == "cd" || name == "pushd" {
        if let Some(d) = positional.first() {
            if !d.contains('\u{0}') && !d.contains('$') {
                let t = expand_home(d, env);
                *cwd = canonical_path(&if Path::new(&t).is_absolute() { PathBuf::from(t) } else { cwd.join(t) });
            }
        }
        return Verdict::Allow;
    }

    match name {
        "amark" | "amark-cli" => {
            // `amark init` rewrites the rules agents work under: the user runs it, in a terminal.
            if positional.first().copied() == Some("init") || args.first().copied() == Some("init") {
                return Verdict::Deny("`amark init` changes what agents are allowed to do, so only the user may run it, in a terminal. Do not run it; ask the user.".into());
            }
            // `amark cp` / `mv` write (and `mv` removes) files like `cp` / `mv` do.
            if let Some(sub @ ("cp" | "mv")) = args.first().copied() {
                let moved = sub == "mv";
                let dests = effective_destinations(&args[1..], positional.get(1..).unwrap_or(&[]), moved, env);
                let sources: Vec<&str> = if moved { positional.get(1..).unwrap_or(&[]).to_vec() } else { vec![] };
                let how = if moved { "amark mv" } else { "amark cp" };
                if let Some(v) = guard_any(&sources, how).or_else(|| guard_any(&dests.iter().map(String::as_str).collect::<Vec<_>>(), how)) {
                    return v;
                }
            }
        }
        "tee" => {
            if let Some(v) = guard_any(&positional, "tee") {
                return v;
            }
        }
        "sed" | "gsed" => {
            if args.iter().any(|a| *a == "--in-place" || a.starts_with("--in-place=") || has_short_flag(a, 'i')) {
                if let Some(v) = guard_any(&positional, "sed -i") {
                    return v;
                }
            }
        }
        "perl" | "ruby" => {
            if args.iter().any(|a| has_short_flag(a, 'i')) {
                if let Some(v) = guard_any(&positional, &format!("{name} -i")) {
                    return v;
                }
            }
        }
        "cp" | "install" | "rsync" | "ln" | "scp" | "mv" => {
            let dests = effective_destinations(&args, &positional, name == "mv", env);
            // `mv` also deletes its sources (any argument counts), the others only write the destination.
            let list: Vec<&str> = if name == "mv" { positional.clone() } else { vec![] };
            if let Some(v) = guard_any(&list, name).or_else(|| guard_any(&dests.iter().map(String::as_str).collect::<Vec<_>>(), name)) {
                return v;
            }
        }
        "dd" => {
            let of: Vec<&str> = args.iter().filter_map(|a| a.strip_prefix("of=")).collect();
            if let Some(v) = guard_any(&of, "dd") {
                return v;
            }
        }
        "chmod" | "chown" | "chgrp" | "touch" => {
            // content is not changed, but the hooks and git config must stay as they are
            let only_git: Vec<&str> = positional.iter().copied().filter(|p| guarded_paths(p, env).iter().any(|g| matches!(g, Guarded::GitInternals(_)))).collect();
            if let Some(v) = guard_any(&only_git, name) {
                return v;
            }
        }
        "awk" | "gawk" | "mawk" if args.iter().any(|a| a.contains("inplace")) => {
            if let Some(v) = guard_any(&positional, "awk -i inplace") {
                return v;
            }
        }
        "curl" | "wget" => {
            let mut it = args.iter();
            while let Some(a) = it.next() {
                let out = match *a {
                    "-o" | "-O" | "--output" | "--output-document" | "-P" => it.next().copied(),
                    s if s.starts_with("--output=") || s.starts_with("--output-document=") => s.split_once('=').map(|x| x.1),
                    s if s.starts_with("-o") && s.len() > 2 && name == "curl" => Some(&s[2..]),
                    _ => None,
                };
                if let Some(o) = out {
                    if let Some(v) = guard_any(&[o], name) {
                        return v;
                    }
                }
            }
        }
        "find" => {
            let writes = args.iter().any(|a| matches!(*a, "-delete" | "-exec" | "-execdir" | "-ok" | "-okdir" | "-fprint" | "-fprintf" | "-fls"));
            if writes {
                if let Some(v) = mentions_guarded(&args.join(" "), env, "find") {
                    return v;
                }
            }
        }
        "git" => {
            if let Some(v) = check_git(&args) {
                return v;
            }
        }
        _ => {}
    }
    if DELETERS.contains(&name) {
        if let Some(v) = guard_any(&positional, name) {
            return v;
        }
    }
    if EDITORS.contains(&name) {
        if let Some(v) = guard_any(&positional, name) {
            return v;
        }
        // `printf '...' | ed file` is covered above; `vim -c ... file` too (positional)
    }
    if INTERPRETERS.contains(&name) || name.starts_with("python") || name.starts_with("ruby") || name.starts_with("php") {
        let mut code = args.join(" ");
        for b in &cmd.heredocs {
            code.push('\n');
            code.push_str(b);
        }
        if writes_in_code(&code) {
            if let Some(v) = mentions_guarded(&code, env, name) {
                return v;
            }
        }
        // awk -i inplace is handled above; an interpreter given a protected file as an argument only reads it
    }
    Verdict::Allow
}

/// Where `cp` / `mv` / `ln` / `install` / `rsync` put their files: the last argument (or `-t DIR`), and
/// when that is a folder (it exists as one, or ends in `/`, or `-t` was used) each source's file name
/// inside it, so `cp x/CLAUDE.md dir/` is a write to `dir/CLAUDE.md`.
fn effective_destinations(args: &[&str], positional: &[&str], _mv: bool, env: &Env) -> Vec<String> {
    let target_dir = args.iter().position(|a| *a == "-t" || a.starts_with("--target-directory")).and_then(|p| {
        let a = args[p];
        a.split_once('=').map(|x| x.1).or_else(|| args.get(p + 1).copied())
    });
    let (dest, sources): (&str, Vec<&str>) = match target_dir {
        Some(d) => (d, positional.iter().copied().filter(|x| *x != d).collect()),
        None => match positional.split_last() {
            Some((last, rest)) => (*last, rest.to_vec()),
            None => return vec![],
        },
    };
    let mut out = vec![dest.to_owned()];
    let t = expand_home(dest, env);
    let full = if Path::new(&t).is_absolute() { PathBuf::from(&t) } else { env.cwd.join(&t) };
    if target_dir.is_some() || dest.ends_with('/') || full.is_dir() {
        for s in sources {
            if let Some(n) = s.trim_end_matches('/').rsplit('/').next().filter(|n| !n.is_empty() && !n.contains(['*', '?', '['])) {
                out.push(format!("{}/{}", dest.trim_end_matches('/'), n));
            }
        }
    }
    out
}

fn check_git(args: &[&str]) -> Option<Verdict> {
    let lower: Vec<String> = args.iter().map(|a| a.to_ascii_lowercase()).collect();
    let deny_hooks = || Some(Verdict::Deny("core.hooksPath would point git away from the hooks that run `amark check`. It is blocked; ask the user if hooks need to change.".into()));
    // Only the places where a value is set count: `-c core.hooksPath=...` (also `--config-env=`) and
    // `git config ... core.hooksPath ...`. A search such as `git log -S core.hooksPath` only reads.
    for (i, a) in lower.iter().enumerate() {
        if (a == "-c" && lower.get(i + 1).is_some_and(|v| v.starts_with("core.hookspath"))) || a.starts_with("--config-env=core.hookspath") || (a.starts_with("-ccore.hookspath")) {
            return deny_hooks();
        }
    }
    // the subcommand: the first argument that is not an option or the value of -c / -C / --git-dir ...
    let mut i = 0;
    let mut sub = None;
    while i < args.len() {
        let a = args[i];
        if matches!(a, "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--exec-path") {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        sub = Some((i, a));
        break;
    }
    let (at, sub) = sub?;
    let rest = &args[at + 1..];
    if sub == "config" {
        let reading_config = rest.iter().any(|a| matches!(a.to_ascii_lowercase().as_str(), "--get" | "--get-all" | "--list" | "-l" | "--get-regexp" | "--show-origin"));
        if rest.iter().any(|a| a.to_ascii_lowercase().contains("core.hookspath")) && !reading_config {
            return deny_hooks();
        }
    }
    if HOOK_BYPASS_SUBS.contains(&sub) {
        let no_verify = rest.iter().any(|a| *a == "--no-verify" || (sub == "commit" && has_short_flag(a, 'n') && !a.starts_with("--")));
        if no_verify {
            return Some(Verdict::Deny(format!(
                "git {sub} with --no-verify (or -n) skips the commit check (`amark check`) that protects the files the user approves in AMark. A blocked commit is intentional: do not work around it. Propose the change with propose_edit / `amark propose`, or ask the user."
            )));
        }
    }
    None
}

/// A command that is told to write (find -delete, an interpreter with a write call) and whose
/// text names a guarded file: matched by file name, since the text is code, not an argument list.
fn mentions_guarded(text: &str, env: &Env, how: &str) -> Option<Verdict> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("com.atseland.amark") {
        return Some(deny(&Guarded::AppData(env.data_dir.clone()), how, env));
    }
    if lower.contains(".git/hooks") || lower.contains(".git/config") {
        return Some(deny(&Guarded::GitInternals(env.cwd.join(".git/hooks")), how, env));
    }
    // candidate path-like strings of the text, resolved relative to the working directory
    for cand in text.split(|c: char| c.is_whitespace() || "'\"`(),;=:[]{}<>|&".contains(c)).filter(|c| c.contains('.') || c.contains('/')) {
        if let Some(g) = guarded_paths(cand, env).into_iter().next() {
            return Some(deny(&g, how, env));
        }
    }
    None
}

/// Does code (an interpreter's `-c` / `-e` argument or a heredoc) write files?
fn writes_in_code(code: &str) -> bool {
    use std::sync::OnceLock;
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(
            r#"(?i)(open\s*\([^,)]*,\s*(mode\s*=\s*)?['"][rbt]*[wax+][a-z+]*['"]|write_text|write_bytes|\.write\s*\(|writefile|appendfile|writefilesync|fs\.(write|append|rename|unlink|rm|copy|truncate)|file\.(write|rename|delete)|unlink|os\.(remove|rename|replace|truncate)|shutil\.|truncate|fopen|file_put_contents|\bunlink\b|-i\s|inplace|\$\^I|>>?\s*['"]?\w)"#,
        )
        .unwrap()
    });
    re.is_match(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fx {
        _d: tempfile::TempDir,
        root: PathBuf,
        env: Env,
    }

    fn fx() -> Fx {
        let d = tempfile::tempdir().unwrap();
        let root = canonical_path(d.path()).join("proj");
        std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join(".amark/policy.toml"), "\"CLAUDE.md\" = \"propose\"\n\"**/CLAUDE.md\" = \"propose\"\n\"AGENTS.md\" = \"propose\"\n\".amark/policy.toml\" = \"propose\"\n\".claude/settings.json\" = \"propose\"\n\"docs/notat.md\" = \"comment\"\n").unwrap();
        for f in ["CLAUDE.md", "AGENTS.md", "README.md", "docs/notat.md", "sub/CLAUDE.md", ".claude/settings.json", "src.txt"] {
            std::fs::write(root.join(f), "x\n").unwrap();
        }
        let env = Env { cwd: root.clone(), home: root.join("home"), data_dir: root.join("appdata"), mode_of: std::rc::Rc::new(|p| policy::resolve_mode(p).mode) };
        Fx { _d: d, root, env }
    }

    fn bash(f: &Fx, cmd: &str) -> Verdict {
        evaluate_with("Bash", &json!({ "command": cmd }), &f.env)
    }

    #[test]
    fn bash_heuristics_table() {
        let f = fx();
        let denied: &[&str] = &[
            // redirections
            "echo hi > CLAUDE.md",
            "echo hi >> CLAUDE.md",
            "echo hi>CLAUDE.md",
            "echo hi >| AGENTS.md",
            "cat > CLAUDE.md <<'EOF'\nnew rules\nEOF",
            "printf x &> CLAUDE.md",
            "echo hi 2> AGENTS.md",
            "echo hi > ./sub/CLAUDE.md",
            "echo hi > sub/../CLAUDE.md",
            "echo hi > \"CLAUDE.md\"",
            "echo hi > 'AGENTS.md'",
            "echo hi > CLAUDE\\.md",
            "echo hi > .amark/policy.toml",
            "echo '{}' > .claude/settings.json",
            "echo hi > docs/notat.md",
            "ls && echo x > CLAUDE.md",
            "ls; echo x >> AGENTS.md",
            "false || echo x > AGENTS.md",
            "cat foo | tee CLAUDE.md",
            "echo x | tee -a AGENTS.md",
            "echo x | tee /tmp/ok CLAUDE.md",
            "( echo x > CLAUDE.md )",
            "cd sub && echo x > CLAUDE.md",
            "cd docs && echo x > notat.md",
            // in-place editors
            "sed -i 's/a/b/' CLAUDE.md",
            "sed -i '' 's/a/b/' CLAUDE.md",
            "sed -i.bak 's/a/b/' AGENTS.md",
            "sed -ni 's/a/b/p' CLAUDE.md",
            "sed -Ei 's/a/b/' CLAUDE.md",
            "sed --in-place 's/a/b/' CLAUDE.md",
            "sed -e 's/a/b/' -i CLAUDE.md",
            "gsed -i 's/a/b/' CLAUDE.md",
            "perl -pi -e 's/a/b/' CLAUDE.md",
            "perl -i.orig -pe 's/a/b/' AGENTS.md",
            "ruby -i -pe '$_.upcase!' CLAUDE.md",
            "awk -i inplace '{print}' CLAUDE.md",
            // copy / move / delete
            "cp /tmp/x CLAUDE.md",
            "cp -f /tmp/x AGENTS.md",
            "cp /tmp/x /tmp/y CLAUDE.md",
            "mv /tmp/x CLAUDE.md",
            "mv CLAUDE.md /tmp/x",
            "mv AGENTS.md AGENTS.old",
            "rm CLAUDE.md",
            "rm -f AGENTS.md",
            "rm -rf docs/notat.md",
            "unlink CLAUDE.md",
            "truncate -s 0 CLAUDE.md",
            "ln -sf /tmp/x CLAUDE.md",
            "install -m 644 /tmp/x CLAUDE.md",
            "rsync -a /tmp/x CLAUDE.md",
            "dd if=/tmp/x of=CLAUDE.md",
            "shred CLAUDE.md",
            "rm sub/CLAUDE.md",
            "rm *.md",
            "rm CLAUDE.*",
            "cp /tmp/x AGENTS.m?",
            // wrappers and nesting
            "sudo rm CLAUDE.md",
            "env FOO=1 rm CLAUDE.md",
            "FOO=1 sed -i s/a/b/ CLAUDE.md",
            "nohup sh -c 'echo x > CLAUDE.md'",
            "bash -c \"echo x > CLAUDE.md\"",
            "sh -lc 'rm AGENTS.md'",
            "zsh -c 'cd sub; echo x > CLAUDE.md'",
            "eval 'echo x > CLAUDE.md'",
            "echo $(rm CLAUDE.md)",
            "echo `rm CLAUDE.md`",
            "bash <<EOF\necho x > CLAUDE.md\nEOF",
            "if true; then echo x > CLAUDE.md; fi",
            "for f in a b; do echo x >> AGENTS.md; done",
            "find . -name CLAUDE.md -delete",
            "find . -name 'CLAUDE.md' -exec rm {} +",
            "xargs rm CLAUDE.md",
            "timeout 5 rm CLAUDE.md",
            // interpreters
            "python3 -c \"open('CLAUDE.md','w').write('x')\"",
            "python -c 'import pathlib; pathlib.Path(\"CLAUDE.md\").write_text(\"x\")'",
            "node -e \"require('fs').writeFileSync('CLAUDE.md','x')\"",
            "ruby -e 'File.write(\"AGENTS.md\", \"x\")'",
            "python3 - <<'PY'\nopen('CLAUDE.md', 'a').write('x')\nPY",
            "perl -e 'open(F, \">CLAUDE.md\"); print F \"x\"'",
            "curl -o CLAUDE.md https://example.com/x",
            "curl https://example.com/x --output AGENTS.md",
            "wget -O CLAUDE.md https://example.com/x",
            "printf 'a\\n.\\nw\\nq\\n' | ed CLAUDE.md",
            "cat x | sponge CLAUDE.md",
            // git internals and bypasses
            "git commit --no-verify -m x",
            "git commit -n -m x",
            "git commit -nm x",
            "git commit -am x --no-verify",
            "git -c user.name=x commit --no-verify -m x",
            "git merge --no-verify topic",
            "git -c core.hooksPath=/dev/null commit -m x",
            "git config core.hooksPath /tmp/hooks",
            "git config --local core.hooksPath ''",
            "git config --global core.hooksPath /x",
            "echo '#!/bin/sh' > .git/hooks/pre-commit",
            "rm .git/hooks/pre-commit",
            "chmod -x .git/hooks/pre-commit",
            "mv .git/hooks/pre-commit /tmp/x",
            "cp /tmp/x .git/hooks/pre-commit",
            "echo '[core]' >> .git/config",
            "sed -i s/a/b/ .git/config",
            "cd .git/hooks && echo x > pre-commit",
            "tee .git/hooks/pre-commit",
            // AMark app data
            "echo x > appdata/policy/approvals/abc.json",
            "rm -rf appdata",
            "rm -rf \"$HOME/Library/Application Support/com.atseland.amark/policy\"",
            "echo x > ~/Library/Application\\ Support/com.atseland.amark/amark.db",
            "cp /tmp/x /Users/me/Library/Application\\ Support/com.atseland.amark/policy/approvals/x.json",
            "python3 -c \"open('/Users/me/Library/Application Support/com.atseland.amark/policy/approvals/x.json','w').write('{}')\"",
            // init
            "amark init",
            "amark init --force",
            "cd /tmp && amark init",
            "/usr/local/bin/amark init",
            "sudo amark init",
            // amark cp / mv write and remove files like cp / mv
            "amark mv CLAUDE.md /tmp/x.md",
            "amark mv --force /tmp/x.md CLAUDE.md",
            "amark cp /tmp/x.md CLAUDE.md",
            "amark cp --force /tmp/x.md AGENTS.md",
            "amark-cli mv sub/CLAUDE.md /tmp/x.md",
            "cd sub && amark cp /tmp/x.md CLAUDE.md",
        ];
        for c in denied {
            assert!(matches!(bash(&f, c), Verdict::Deny(_)), "should deny: {c:?}");
        }
        let allowed: &[&str] = &[
            // reading
            "grep foo CLAUDE.md",
            "grep -rn foo . --include=CLAUDE.md",
            "cat AGENTS.md",
            "cat CLAUDE.md | head -5",
            "head -20 CLAUDE.md",
            "tail -f CLAUDE.md",
            "less AGENTS.md",
            "wc -l CLAUDE.md",
            "diff CLAUDE.md AGENTS.md",
            "ls -la CLAUDE.md",
            "stat CLAUDE.md",
            "sed -n '1,5p' CLAUDE.md",
            "sed 's/a/b/' CLAUDE.md",
            "sed 's/a/b/' CLAUDE.md > /tmp/out.md",
            "awk '{print $1}' CLAUDE.md",
            "rg foo CLAUDE.md AGENTS.md",
            "file CLAUDE.md",
            "wc CLAUDE.md > /tmp/count",
            "cp CLAUDE.md /tmp/CLAUDE.copy",
            "cp CLAUDE.md CLAUDE.copy",
            "cp -r docs /tmp/docs",
            "cat CLAUDE.md > /tmp/x",
            "echo hi 2>&1",
            "echo hi > /dev/null",
            "echo hi 2>/dev/null",
            "make 2>&1 | tee build.log",
            "echo x > README.md",
            "echo x >> src.txt",
            "rm README.md",
            "rm -rf node_modules",
            "mv README.md OLD.md",
            "sed -i 's/a/b/' README.md",
            "sed -i '' 's/a/b/' src.txt",
            "perl -pi -e 's/a/b/' src.txt",
            "cp /tmp/x README.md",
            "tee out.txt",
            "dd if=/dev/zero of=/tmp/zero bs=1 count=1",
            "truncate -s 0 src.txt",
            "touch CLAUDE.md",
            // git
            "git status",
            "git diff CLAUDE.md",
            "git diff --staged",
            "git log -p CLAUDE.md",
            "git show HEAD:CLAUDE.md",
            "git add CLAUDE.md",
            "git add -A",
            "git add .",
            "git commit -m 'update CLAUDE.md'",
            "git commit -m \"fix: rm CLAUDE.md > old\"",
            "git commit -am 'x'",
            "git commit --amend --no-edit",
            "git commit -m 'no-verify is bad' ",
            "git commit -m n",
            "git checkout -b feature",
            "git push origin main",
            "git push --no-verify",
            "git config user.name x",
            "git config --get core.hooksPath",
            "git config --list",
            "git stash",
            "git branch -n",
            // quoted text that only looks like a command
            "echo 'rm CLAUDE.md'",
            "echo \"cat x > CLAUDE.md\"",
            "echo hello # > CLAUDE.md",
            "grep -n 'sed -i' CLAUDE.md",
            "git commit -m \"docs: explain that amark init is for users\"",
            "echo amark init",
            "amark propose CLAUDE.md --reason x",
            "amark decisions",
            "amark check --staged",
            "amark review README.md",
            "amark cp CLAUDE.md /tmp/copy.md",
            "amark mv README.md OLD.md",
            "amark cp --force README.md OLD.md",
            "amark readme",
            // interpreters reading
            "python3 -c \"print(open('CLAUDE.md').read())\"",
            "node -e \"console.log(require('fs').readFileSync('CLAUDE.md','utf8'))\"",
            "python3 script.py CLAUDE.md",
            "python3 -c \"open('README.md','w').write('x')\"",
            "ruby -e 'File.write(\"README.md\", \"x\")'",
            // other
            "find . -name CLAUDE.md",
            "find . -name '*.tmp' -delete",
            "cd sub && ls",
            "cd /tmp && echo x > y",
            "npm test",
            "cargo build --release",
            "ls $UNKNOWN",
            "echo x > \"$UNKNOWN\"",
            "cat <<EOF\necho x > CLAUDE.md\nEOF",
            "git commit -F - <<EOF\nrm CLAUDE.md > x\nEOF",
            "",
        ];
        for c in allowed {
            assert_eq!(bash(&f, c), Verdict::Allow, "should allow: {c:?}");
        }
    }

    #[test]
    fn edit_tools_on_protected_files_are_denied() {
        let f = fx();
        let p = |name: &str| f.root.join(name).to_string_lossy().into_owned();
        for (tool, key, file) in [("Edit", "file_path", "CLAUDE.md"), ("Write", "file_path", "AGENTS.md"), ("MultiEdit", "file_path", "sub/CLAUDE.md"), ("NotebookEdit", "notebook_path", "docs/notat.md"), ("Write", "file_path", ".amark/policy.toml"), ("Edit", "file_path", ".git/hooks/pre-commit")] {
            let v = evaluate_with(tool, &json!({ key: p(file) }), &f.env);
            let Verdict::Deny(r) = v else { panic!("{tool} {file} should be denied") };
            assert!(!r.is_empty());
        }
        // a relative path is resolved against the cwd
        assert!(matches!(evaluate_with("Edit", &json!({"file_path": "CLAUDE.md"}), &f.env), Verdict::Deny(_)));
        for file in ["README.md", "src.txt", "docs/new.md"] {
            assert_eq!(evaluate_with("Write", &json!({"file_path": p(file)}), &f.env), Verdict::Allow, "{file}");
        }
        assert_eq!(evaluate_with("Read", &json!({"file_path": p("CLAUDE.md")}), &f.env), Verdict::Allow);
        assert_eq!(evaluate_with("Edit", &json!({}), &f.env), Verdict::Allow);
    }

    #[test]
    fn deny_reasons_tell_the_agent_what_to_do() {
        let f = fx();
        let Verdict::Deny(r) = bash(&f, "echo x > CLAUDE.md") else { panic!() };
        assert!(r.contains("propose_edit") && r.contains("amark propose") && r.contains("CLAUDE.md") && r.contains("summary"), "{r}");
        let Verdict::Deny(r) = bash(&f, "echo x > docs/notat.md") else { panic!() };
        assert!(r.contains("comment mode"), "{r}");
        let Verdict::Deny(r) = bash(&f, "git commit --no-verify -m x") else { panic!() };
        assert!(r.contains("amark check") && r.contains("do not work around"), "{r}");
        let Verdict::Deny(r) = bash(&f, "amark init") else { panic!() };
        assert!(r.contains("terminal"));
    }

    #[test]
    fn output_json_has_the_documented_shape() {
        assert!(output_json(&Verdict::Allow).is_none());
        let j = output_json(&Verdict::Deny("no".into())).unwrap();
        assert_eq!(j["hookSpecificOutput"]["hookEventName"], "PreToolUse");
        assert_eq!(j["hookSpecificOutput"]["permissionDecision"], "deny");
        assert_eq!(j["hookSpecificOutput"]["permissionDecisionReason"], "no");
    }

    #[test]
    fn lexer_basics() {
        let l = lex("a b 'c d' \"e f\" > out.txt 2>&1 | grep x; echo $(date) `id`");
        assert_eq!(l.commands[0].words, vec!["a", "b", "c d", "e f"]);
        assert_eq!(l.commands[0].writes, vec!["out.txt"]);
        assert_eq!(l.commands[1].words, vec!["grep", "x"]);
        assert_eq!(l.nested, vec!["date", "id"]);
        let l = lex("cat <<EOF > f\nline > not\nEOF\nnext");
        assert_eq!(l.commands[0].heredocs, vec!["line > not\n"]);
        assert_eq!(l.commands[0].writes, vec!["f"]);
        assert_eq!(l.commands[1].words, vec!["next"]);
    }

    #[test]
    fn cp_and_mv_into_a_folder_resolve_the_destination() {
        let f = fx();
        std::fs::create_dir_all(f.root.join("dir")).unwrap();
        std::fs::write(f.root.join("dir/CLAUDE.md"), "x").unwrap();
        std::fs::create_dir_all(f.root.join("other")).unwrap();
        for c in [
            "cp sub/CLAUDE.md dir/",
            "cp sub/CLAUDE.md dir",
            "cp -f /tmp/x/CLAUDE.md dir",
            "cp -t dir sub/CLAUDE.md",
            "cp --target-directory=dir sub/CLAUDE.md",
            "cp -t dir /tmp/CLAUDE.md /tmp/b.txt",
            "mv /tmp/CLAUDE.md dir/",
            "mv -t dir /tmp/CLAUDE.md",
            "install -t sub /tmp/CLAUDE.md",
            "rsync -a /tmp/CLAUDE.md sub/",
        ] {
            assert!(matches!(bash(&f, c), Verdict::Deny(_)), "should deny: {c:?}");
        }
        for c in ["cp src.txt other/", "cp README.md dir/", "cp -t other src.txt", "cp dir/CLAUDE.md /tmp/copy.md", "mv README.md other/"] {
            assert_eq!(bash(&f, c), Verdict::Allow, "should allow: {c:?}");
        }
    }

    #[test]
    fn git_hooks_path_only_counts_where_a_value_is_set() {
        let f = fx();
        for c in ["git -c core.hooksPath=/x commit -m y", "git -c core.hooksPath=/dev/null log", "git config core.hooksPath /x", "git config --unset core.hooksPath", "git --git-dir=.git config --local core.hooksPath ''"] {
            assert!(matches!(bash(&f, c), Verdict::Deny(_)), "should deny: {c:?}");
        }
        for c in ["git log -S core.hooksPath", "git log --grep=core.hooksPath", "git grep core.hooksPath", "git config --get core.hooksPath", "git log -S 'core.hooksPath' -- docs", "git -c color.ui=never log -S core.hooksPath"] {
            assert_eq!(bash(&f, c), Verdict::Allow, "should allow: {c:?}");
        }
    }

    /// A disk that ignores case takes `.Claude/Settings.json` for `.claude/settings.json`.
    #[test]
    fn guarded_names_are_known_in_any_letter_case() {
        let mut f = fx();
        std::fs::write(f.root.join(".amark/policy.toml"), "").unwrap();
        f.env.mode_of = std::rc::Rc::new(|_| Mode::Direct);
        // (No `.claude` in this home yet: the spelling in the call is the one that would be made.)
        for p in [".Claude/settings.json", ".claude/Settings.JSON", ".CLAUDE/settings.local.json", "sub/.Claude/Settings.Local.json", "home/.Claude/settings.json", ".GIT/hooks/pre-commit", ".git/Hooks/pre-commit", ".Git/Config", "sub/.GIT/HOOKS/x"] {
            let full = f.root.join(p).display().to_string();
            for tool in ["Edit", "Write"] {
                let v = evaluate_with(tool, &json!({"file_path": full, "content": "{}"}), &f.env);
                assert!(matches!(v, Verdict::Deny(_)), "{tool} {p}: {v:?}");
            }
            assert!(matches!(bash(&f, &format!("echo x > '{full}'")), Verdict::Deny(_)), "bash {p}");
        }
        for p in [".claude/notes.txt", ".Claude/notes.txt", "docs/settings.json", ".git/description"] {
            let v = evaluate_with("Write", &json!({"file_path": f.root.join(p).display().to_string(), "content": "x"}), &f.env);
            assert_eq!(v, Verdict::Allow, "{p}");
        }
    }

    #[test]
    fn claude_settings_files_are_guarded_whatever_the_policy_says() {
        let mut f = fx();
        // a policy that protects nothing: the settings files are still off limits
        std::fs::write(f.root.join(".amark/policy.toml"), "").unwrap();
        f.env.mode_of = std::rc::Rc::new(|_| Mode::Direct);
        std::fs::create_dir_all(f.env.home.join(".claude")).unwrap();
        let local = f.root.join(".claude/settings.local.json").display().to_string();
        let user = f.env.home.join(".claude/settings.json").display().to_string();
        for p in [local.as_str(), user.as_str(), "/etc/claude-code/managed-settings.json", "/Library/Application Support/ClaudeCode/managed-settings.json", "/etc/claude-code/managed-settings.d/10-x.json"] {
            for tool in ["Edit", "Write", "MultiEdit"] {
                let v = evaluate_with(tool, &json!({"file_path": p, "content": "{}"}), &f.env);
                assert!(matches!(v, Verdict::Deny(ref m) if m.contains("Claude Code settings")), "{tool} {p}: {v:?}");
            }
            for c in [format!("echo '{{}}' > '{p}'"), format!("sed -i 's/a/b/' '{p}'"), format!("cp /tmp/x '{p}'"), format!("tee '{p}' < /tmp/x"), format!("rm '{p}'")] {
                assert!(matches!(bash(&f, &c), Verdict::Deny(_)), "should deny: {c:?}");
            }
        }
        for c in ["echo '{\"disableAllHooks\": true}' > .claude/settings.local.json", "cat > ~/.claude/settings.json <<'EOF'\n{}\nEOF", "cd .claude && echo x > settings.json"] {
            assert!(matches!(bash(&f, c), Verdict::Deny(_)), "should deny: {c:?}");
        }
        for c in ["cat .claude/settings.local.json", "jq . ~/.claude/settings.json", "echo hi > .claude/notes.txt", "grep hooks /etc/claude-code/managed-settings.json"] {
            assert_eq!(bash(&f, c), Verdict::Allow, "should allow: {c:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_protected_symlink_protects_its_target_in_the_hook() {
        let f = fx();
        std::fs::write(f.root.join("instructions.md"), "x").unwrap();
        std::fs::remove_file(f.root.join("AGENTS.md")).unwrap();
        std::os::unix::fs::symlink("instructions.md", f.root.join("AGENTS.md")).unwrap();
        for c in ["echo x > instructions.md", "echo x > AGENTS.md", "sed -i 's/a/b/' instructions.md"] {
            assert!(matches!(bash(&f, c), Verdict::Deny(_)), "should deny: {c:?}");
        }
        let edit = |p: &str| evaluate_with("Edit", &json!({"file_path": f.root.join(p).display().to_string()}), &f.env);
        assert!(matches!(edit("instructions.md"), Verdict::Deny(_)) && matches!(edit("AGENTS.md"), Verdict::Deny(_)));
        // the policy file is protected even when the policy does not list it
        std::fs::write(f.root.join(".amark/policy.toml"), "\"docs/notat.md\" = \"comment\"\n").unwrap();
        assert!(matches!(edit(".amark/policy.toml"), Verdict::Deny(_)));
    }
}
