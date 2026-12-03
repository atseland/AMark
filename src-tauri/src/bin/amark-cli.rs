//! `amark`: the command line tool of AMark (installed as `amark`, bundled as `amark-cli` because
//! the app's own binary is called `amark` and both live in `Contents/MacOS`).
//!
//! It is a thin client: it reads the endpoint discovery file the running app writes
//! (`~/Library/Application Support/com.atseland.amark/endpoint.json`, mode 0600), talks HTTP to
//! 127.0.0.1 with the CLI token in that file, and prints the answer. `amark mcp` serves the same
//! commands as MCP tools over stdio so other agents (Claude Desktop, Codex...) can use AMark.
//!
//! Exit codes: 0 ok, 1 the operation failed, 2 usage error, 3 AMark is not running.
//!
//! No dependencies besides serde_json: HTTP is a few lines over `TcpStream`, MCP over stdio is
//! line-delimited JSON-RPC.

// Shared with the app (plain Rust, no Tauri types): the edit policy, the approval store, the hooks.
// The app uses more of these modules than the CLI does.
#[allow(dead_code)]
#[path = "../fsutil.rs"]
mod fsutil;
#[allow(dead_code)]
#[path = "../guard/mod.rs"]
mod guard;
#[allow(dead_code)]
#[path = "../marker_grammar/mod.rs"]
mod marker_grammar;
#[allow(dead_code)]
#[path = "../policy/core.rs"]
mod policy;
#[allow(dead_code, unused_imports)]
#[path = "../sources/model/mod.rs"]
mod sources;
#[allow(dead_code)]
#[path = "../history/mod.rs"]
mod history;

use guard::store::{Dest, Store, Submission};
use serde_json::{json, Map, Value};
use std::io::{BufRead, IsTerminal, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const BUNDLE_ID: &str = "com.atseland.amark";
const VERSION: &str = env!("CARGO_PKG_VERSION");

const EXIT_FAILED: i32 = 1;
const EXIT_USAGE: i32 = 2;
const EXIT_NOT_RUNNING: i32 = 3;
/// Not a failure: `-h` / `--help` was found by the option parser (before any `--`); the caller prints the help and exits 0.
const EXIT_HELP: i32 = -1;

#[derive(Debug)]
struct CliError {
    code: i32,
    msg: String,
}

fn fail(msg: impl Into<String>) -> CliError {
    CliError { code: EXIT_FAILED, msg: msg.into() }
}
fn usage(msg: impl Into<String>) -> CliError {
    CliError { code: EXIT_USAGE, msg: msg.into() }
}
fn not_running() -> CliError {
    CliError {
        code: EXIT_NOT_RUNNING,
        msg: "AMark is not running (or its command line access is unavailable). Start it with `amark open <file>` or from the Dock.".into(),
    }
}

// ---- endpoint + HTTP ----

struct Endpoint {
    addr: String,
    token: String,
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

fn endpoint_path() -> PathBuf {
    if let Some(p) = std::env::var_os("AMARK_ENDPOINT_FILE") {
        return PathBuf::from(p);
    }
    home().join("Library/Application Support").join(BUNDLE_ID).join("endpoint.json")
}

fn pid_alive(pid: u64) -> bool {
    // `kill -0`: exists (even when owned by someone else, EPERM counts as alive).
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: signal 0 only checks that the process exists.
    let r = unsafe { kill(pid as i32, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(1)
}

fn read_endpoint() -> Result<Endpoint, CliError> {
    let path = endpoint_path();
    let s = std::fs::read_to_string(&path).map_err(|_| not_running())?;
    let v: Value = serde_json::from_str(&s).map_err(|_| not_running())?;
    if let Some(pid) = v.get("pid").and_then(Value::as_u64) {
        if !pid_alive(pid) {
            return Err(not_running());
        }
    }
    let url = v.get("url").and_then(Value::as_str).ok_or_else(not_running)?;
    let token = v.get("token").and_then(Value::as_str).ok_or_else(not_running)?;
    let addr = url.strip_prefix("http://").unwrap_or(url).trim_end_matches('/').to_owned();
    Ok(Endpoint { addr, token: token.to_owned() })
}

fn http(ep: &Endpoint, method: &str, path: &str, body: Option<&Value>, timeout: Duration) -> Result<(u16, Value), CliError> {
    let sock = ep.addr.to_socket_addrs().ok().and_then(|mut a| a.next()).ok_or_else(not_running)?;
    let mut stream = TcpStream::connect_timeout(&sock, Duration::from_secs(2)).map_err(|_| not_running())?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let payload = body.map(Value::to_string).unwrap_or_default();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        ep.addr,
        ep.token,
        payload.len()
    );
    stream.write_all(req.as_bytes()).map_err(|e| fail(format!("could not talk to AMark: {e}")))?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| fail(format!("AMark did not answer in time: {e}")))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, rest) = text.split_once("\r\n\r\n").ok_or_else(|| fail("unexpected answer from AMark"))?;
    let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).ok_or_else(|| fail("unexpected answer from AMark"))?;
    let rest = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(rest) } else { rest.to_owned() };
    let v = serde_json::from_str(&rest).unwrap_or(Value::Null);
    Ok((status, v))
}

fn dechunk(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some((len, tail)) = rest.split_once("\r\n") {
        let n = usize::from_str_radix(len.trim(), 16).unwrap_or(0);
        if n == 0 || tail.len() < n {
            break;
        }
        out.push_str(&tail[..n]);
        rest = tail.get(n + 2..).unwrap_or("");
    }
    out
}

/// Calls a command of the app and returns its `result`.
fn call(cmd: &str, args: Value) -> Result<Value, CliError> {
    call_within(cmd, args, Duration::from_secs(60))
}

fn call_within(cmd: &str, args: Value, timeout: Duration) -> Result<Value, CliError> {
    let ep = read_endpoint()?;
    let (status, v) = http(&ep, "POST", &format!("/cli/v1/{cmd}"), Some(&args), timeout)?;
    match status {
        200 => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
        401 => Err(fail("AMark refused the token (restart AMark or run the command again).")),
        _ => Err(fail(v.get("error").and_then(Value::as_str).unwrap_or("the command failed").to_owned())),
    }
}

fn app_is_up() -> bool {
    read_endpoint().and_then(|ep| http(&ep, "GET", "/cli/v1/identity", None, Duration::from_secs(3))).is_ok_and(|(s, _)| s == 200)
}

/// Starts AMark (`open -b`) with the given files and waits until it answers.
fn launch_app(files: &[String]) -> Result<(), CliError> {
    if std::env::var_os("AMARK_NO_LAUNCH").is_some() {
        return Err(not_running());
    }
    // `AMARK_APP` (a path to an .app) overrides the lookup by bundle id: for tests and odd installs.
    // The app is started with this process's HOME and AMARK_* variables, so both sides agree on the
    // endpoint file's location.
    let envs: Vec<String> = std::env::vars()
        .filter(|(k, _)| k.starts_with("AMARK_") && k != "AMARK_APP" && k != "AMARK_NO_LAUNCH")
        .map(|(k, v)| format!("{k}={v}"))
        .chain(std::env::var("HOME").ok().map(|h| format!("HOME={h}")))
        .collect();
    let try_open = |target: &[&str]| {
        let mut cmd = std::process::Command::new("/usr/bin/open");
        for e in &envs {
            cmd.args(["--env", e]);
        }
        cmd.args(target).args(files).status().map(|s| s.success()).unwrap_or(false)
    };
    let ok = match std::env::var("AMARK_APP") {
        Ok(app) => try_open(&["-a", &app]),
        Err(_) => try_open(&["-b", BUNDLE_ID]) || try_open(&["-a", "AMark"]),
    };
    if !ok {
        return Err(CliError { code: EXIT_NOT_RUNNING, msg: "Could not start AMark (is it installed?).".into() });
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        if app_is_up() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(CliError { code: EXIT_NOT_RUNNING, msg: "AMark was started but did not become ready in 30 seconds.".into() })
}

// ---- argument parsing ----

fn abs(p: &str) -> String {
    let path = Path::new(p);
    if path.is_absolute() {
        return p.to_owned();
    }
    std::env::current_dir().map(|d| d.join(path).display().to_string()).unwrap_or_else(|_| p.to_owned())
}

/// `notes.md:42` -> line, `notes.md#install` -> heading. A path that exists as written wins.
fn parse_target(t: &str) -> Value {
    if Path::new(t).exists() {
        return json!({"path": abs(t)});
    }
    if let Some((p, h)) = t.split_once('#') {
        if !p.is_empty() && !h.is_empty() {
            return json!({"path": abs(p), "heading": h});
        }
    }
    if let Some((p, l)) = t.rsplit_once(':') {
        if let Ok(n) = l.parse::<u64>() {
            if !p.is_empty() && n > 0 {
                return json!({"path": abs(p), "line": n});
            }
        }
    }
    json!({"path": abs(t)})
}

#[derive(Default, Debug)]
struct Opts {
    positional: Vec<String>,
    flags: Map<String, Value>,
}

/// `value_flags` take a value (`--at X` or `--at=X`); `bool_flags` do not. Anything else starting
/// with `-` is a usage error.
fn parse_opts(args: &[String], value_flags: &[&str], bool_flags: &[&str]) -> Result<Opts, CliError> {
    let mut o = Opts::default();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            o.positional.extend(args[i + 1..].iter().cloned());
            break;
        }
        if let Some(rest) = a.strip_prefix("--") {
            let (name, inline) = match rest.split_once('=') {
                Some((n, v)) => (n, Some(v.to_owned())),
                None => (rest, None),
            };
            if name == "help" && inline.is_none() {
                return Err(CliError { code: EXIT_HELP, msg: String::new() });
            }
            if bool_flags.contains(&name) {
                o.flags.insert(name.to_owned(), Value::Bool(true));
            } else if value_flags.contains(&name) {
                let v = match inline {
                    Some(v) => v,
                    None => {
                        i += 1;
                        args.get(i).cloned().ok_or_else(|| usage(format!("--{name} needs a value")))?
                    }
                };
                o.flags.insert(name.to_owned(), Value::String(v));
            } else {
                return Err(usage(format!("unknown option --{name}")));
            }
        } else if a == "-h" {
            return Err(CliError { code: EXIT_HELP, msg: String::new() });
        } else if a.starts_with('-') && a.len() > 1 {
            return Err(usage(format!("unknown option {a}")));
        } else {
            o.positional.push(a.clone());
        }
        i += 1;
    }
    Ok(o)
}

fn flag<'a>(o: &'a Opts, name: &str) -> Option<&'a str> {
    o.flags.get(name).and_then(Value::as_str)
}

// ---- commands ----

/// The result of a command: JSON for `--json` / MCP, plus a human rendering.
struct Output {
    json: Value,
    plain: String,
    /// Exit code: 1 when the command ran but part of it failed (`open` with a bad target).
    code: i32,
}

fn one_path(o: &Opts, cmd: &str) -> Result<String, CliError> {
    match o.positional.as_slice() {
        [p] => Ok(abs(p)),
        [] => Err(usage(format!("amark {cmd}: missing <path>"))),
        _ => Err(usage(format!("amark {cmd}: expected one <path>"))),
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn render_documents(v: &Value) -> String {
    let mut out = String::new();
    for d in v.get("documents").and_then(Value::as_array).into_iter().flatten() {
        let dirty = if d.get("dirty").and_then(Value::as_bool).unwrap_or(false) { " (unsaved)" } else { "" };
        out.push_str(&format!("{:<8} {}{}\n", s(d, "state"), s(d, "path"), dirty));
    }
    if out.is_empty() {
        out.push_str("No documents.\n");
    }
    out
}

fn render_versions(v: &Value) -> String {
    let mut out = format!("{}\n", s(v, "document"));
    for x in v.get("versions").and_then(Value::as_array).into_iter().flatten() {
        out.push_str(&format!("  {:<12} {:<20} {}\n", s(x, "ref"), s(x, "created").get(..19).unwrap_or(s(x, "created")), s(x, "label")));
    }
    if v.get("versions").and_then(Value::as_array).is_some_and(Vec::is_empty) {
        out.push_str("  (no versions)\n");
    }
    out
}

fn render_changes(changes: &Value) -> String {
    let mut out = String::new();
    for c in changes.as_array().into_iter().flatten() {
        let origin = c.get("origin").and_then(Value::as_str).map(|o| format!(" [{o}]")).unwrap_or_default();
        // Audit mode: the commits that wrote the change (short hashes) and whether part of it is uncommitted.
        let mut by: Vec<String> = c.get("commits").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(|h| h.chars().take(7).collect()).collect();
        if c.get("uncommitted").and_then(Value::as_bool) == Some(true) {
            by.push("uncommitted".into());
        }
        let by = if by.is_empty() { String::new() } else { format!(" by {}", by.join(", ")) };
        out.push_str(&format!("{} {} line {}{}{}\n", s(c, "id"), s(c, "kind"), c.get("line").and_then(Value::as_u64).unwrap_or(0), origin, by));
        for l in s(c, "old_text").lines() {
            out.push_str(&format!("  - {l}\n"));
        }
        for l in s(c, "new_text").lines() {
            out.push_str(&format!("  + {l}\n"));
        }
    }
    out
}

fn render_review(v: &Value) -> String {
    let base = &v["baseline"];
    let n = v.get("changes").and_then(Value::as_array).map_or(0, Vec::len);
    let mut out = format!("{}\n", s(v, "document"));
    if let Some(m) = v.get("mode").and_then(Value::as_str).filter(|m| *m != "direct") {
        out.push_str(&format!("Mode: {m}\n"));
    }
    out.push_str(&format!("Baseline: {} {}\n", s(base, "kind"), s(base, "label")));
    if let Some(a) = v.get("audit") {
        let commits = a.get("commits").and_then(Value::as_array).cloned().unwrap_or_default();
        out.push_str(&format!("{} commit(s) since the last review:\n", commits.len()));
        for c in &commits {
            let co: Vec<&str> = c.get("coauthors").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
            let who = if co.is_empty() { s(c, "author").to_owned() } else { format!("{}, with {}", s(c, "author"), co.join(", ")) };
            out.push_str(&format!("  {:<8} {}  {}\n", s(c, "short"), who, s(c, "subject")));
        }
    }
    if let Some(c) = v.get("conflict").and_then(Value::as_str) {
        out.push_str(&format!("Conflict: {c}\n"));
    }
    if n == 0 {
        out.push_str("Nothing waiting for review.\n");
    } else {
        out.push_str(&format!("{n} change(s) waiting:\n{}", render_changes(&v["changes"])));
    }
    for c in v.get("comments").and_then(Value::as_array).into_iter().flatten() {
        out.push_str(&format!("comment {} by {} on line {}: {}\n", s(c, "id"), s(c, "author"), c.get("line").and_then(Value::as_u64).unwrap_or(0), s(c, "body")));
        for r in c.get("replies").and_then(Value::as_array).into_iter().flatten() {
            out.push_str(&format!("  reply by {}: {}\n", s(r, "author"), s(r, "body")));
        }
    }
    out
}

fn render_diff(v: &Value) -> String {
    let mut out = format!("{}\n--- {}\n+++ {}\n", s(v, "document"), s(&v["from"], "label"), s(&v["to"], "label"));
    if v.get("identical").and_then(Value::as_bool).unwrap_or(false) {
        out.push_str("No differences.\n");
    } else {
        out.push_str(&render_changes(&v["changes"]));
    }
    out
}

/// The command table: the one list of commands and their options. The parser, `--help` and
/// `amark readme` are all generated from it, and tests check that they agree.
struct Cmd {
    name: &'static str,
    /// Arguments and options, as shown after the name.
    usage: &'static str,
    about: &'static str,
    value_flags: &'static [&'static str],
    bool_flags: &'static [&'static str],
}

const COMMANDS: &[Cmd] = &[
    Cmd { name: "open", usage: "<path[:line|#heading]>... [--json]", about: "Open documents (starts AMark if needed).", value_flags: &[], bool_flags: &["json"] },
    Cmd { name: "review", usage: "<path> [--origin incoming|in-app|agent|mixed] [--json]", about: "Pending changes against the review baseline and the comments. Audit files (see .amark/policy.toml): git based, since the last reviewed commit, with the commits that wrote each change.", value_flags: &["origin"], bool_flags: &["json"] },
    Cmd { name: "versions", usage: "<path> [--json]", about: "Saved versions and git commits of a document, newest first.", value_flags: &[], bool_flags: &["json"] },
    Cmd { name: "show", usage: "<path> [--at <ref>] [--json]", about: "Text of a document at a ref. Default: current.", value_flags: &["at"], bool_flags: &["json"] },
    Cmd { name: "diff", usage: "<path> --from <ref> [--to <ref>] [--json]", about: "Changes between two refs (--to defaults to current).", value_flags: &["from", "to"], bool_flags: &["json"] },
    Cmd { name: "documents", usage: "[--top <n>] [--open] [--json]", about: "Open and recent documents with their state.", value_flags: &["top"], bool_flags: &["open", "json"] },
    Cmd { name: "cp", usage: "<src> <dst> [--force] [--json]", about: "Copy a Markdown file with its saved versions and review baseline (never its approval). Refuses to overwrite without --force. Into a protected path: only interactively, and the copy is not approved. Works with AMark closed.", value_flags: &[], bool_flags: &["force", "json"] },
    Cmd { name: "mv", usage: "<src> <dst> [--force] [--json]", about: "Move or rename a Markdown file with its versions, review baseline, approval, audit pointer and proposals; an open tab follows. Refuses to overwrite without --force. Moving a protected file, or into a protected path: only interactively. Works with AMark closed.", value_flags: &[], bool_flags: &["force", "json"] },
    Cmd { name: "propose", usage: "<file> --reason \"...\" [--from <file>] [--source <url>[,<url>]] [--author <name>] [--resubmit] [--json]", about: "Propose new text for a file (from --from or stdin) without touching it; the user accepts it in AMark. Works with AMark closed (queued).", value_flags: &["reason", "from", "author", "source"], bool_flags: &["resubmit", "json"] },
    Cmd { name: "decisions", usage: "[file] [--json]", about: "Proposals the user accepted or rejected, with their reasons.", value_flags: &[], bool_flags: &["json"] },
    Cmd { name: "sources", usage: "<file> [--check] [--json]", about: "The citations of a document (footnotes that quote a captured web page) with their status: verified, missing, unknown, changed or gone. Works with AMark closed; --check loads the cited pages again and needs the running app.", value_flags: &[], bool_flags: &["check", "json"] },
    Cmd { name: "init", usage: "", about: "Set a project up for agent edit protection (run by the user, in a terminal): .amark/policy.toml, Claude Code hook, git pre-commit.", value_flags: &[], bool_flags: &[] },
    Cmd { name: "check", usage: "[--staged] [--json]", about: "Fail (exit 1) when a protected file differs from its approved text.", value_flags: &[], bool_flags: &["staged", "json"] },
    Cmd { name: "hook", usage: "pre-tool", about: "Claude Code PreToolUse hook (reads the hook JSON on stdin).", value_flags: &[], bool_flags: &[] },
    Cmd { name: "readme", usage: "[--short]", about: "A short guide to these commands and the MCP tools, written for agents.", value_flags: &[], bool_flags: &["short"] },
    Cmd { name: "mcp", usage: "", about: "Serve these commands as MCP tools over stdio.", value_flags: &[], bool_flags: &[] },
];

fn command(name: &str) -> Option<&'static Cmd> {
    COMMANDS.iter().find(|c| c.name == name)
}

/// The option names each command accepts: `(value flags, bool flags)`. `run_command` and `real_main`
/// parse with the same table, so `--help` / `--json` mean the same thing in both and neither is
/// recognised after a `--` (a path may be called `--json`).
fn flag_spec(name: &str) -> Option<(&'static [&'static str], &'static [&'static str])> {
    command(name).map(|c| (c.value_flags, c.bool_flags))
}

fn parse_opts_for(name: &str, args: &[String]) -> Result<Opts, CliError> {
    let (value_flags, bool_flags) = flag_spec(name).unwrap_or((&[], &[]));
    parse_opts(args, value_flags, bool_flags)
}

fn run_command(name: &str, args: &[String]) -> Result<Output, CliError> {
    if command(name).is_none() {
        return Err(usage(format!("unknown command '{name}'. Run `amark --help`.")));
    }
    match name {
        "documents" => {
            let o = parse_opts_for("documents", args)?;
            let mut a = json!({});
            if let Some(t) = flag(&o, "top") {
                a["top"] = json!(t.parse::<u64>().map_err(|_| usage("--top needs a number"))?);
            }
            a["open_only"] = json!(o.flags.contains_key("open"));
            let v = call("documents", a)?;
            let plain = render_documents(&v);
            Ok(Output { json: v, plain, code: 0 })
        }
        "review" => {
            let o = parse_opts_for("review", args)?;
            let path = one_path(&o, "review")?;
            let mut a = json!({"path": path});
            if let Some(origin) = flag(&o, "origin") {
                if !["incoming", "in-app", "agent", "mixed"].contains(&origin) {
                    return Err(usage("--origin must be one of incoming, in-app, agent, mixed"));
                }
                a["origin"] = json!(origin);
            }
            let v = call("review", a)?;
            let plain = render_review(&v);
            Ok(Output { json: v, plain, code: 0 })
        }
        "versions" => {
            let o = parse_opts_for("versions", args)?;
            let v = call("versions", json!({"path": one_path(&o, "versions")?}))?;
            let plain = render_versions(&v);
            Ok(Output { json: v, plain, code: 0 })
        }
        "show" => {
            let o = parse_opts_for("show", args)?;
            let at = flag(&o, "at").unwrap_or("current");
            let v = call("show", json!({"path": one_path(&o, "show")?, "at": at}))?;
            let plain = s(&v, "text").to_owned();
            Ok(Output { json: v, plain, code: 0 })
        }
        "diff" => {
            let o = parse_opts_for("diff", args)?;
            let from = flag(&o, "from").ok_or_else(|| usage("amark diff: --from <ref> is required"))?;
            let v = call("diff", json!({"path": one_path(&o, "diff")?, "from": from, "to": flag(&o, "to").unwrap_or("current")}))?;
            let plain = render_diff(&v);
            Ok(Output { json: v, plain, code: 0 })
        }
        "open" => {
            let o = parse_opts_for("open", args)?;
            if o.positional.is_empty() {
                return Err(usage("amark open: give at least one path (path, path:line or path#heading)"));
            }
            let targets: Vec<Value> = o.positional.iter().map(|t| parse_target(t)).collect();
            if !app_is_up() {
                let files: Vec<String> = targets.iter().filter_map(|t| t["path"].as_str().map(str::to_owned)).collect();
                launch_app(&files)?;
            }
            let v = call("open", json!({"targets": targets}))?;
            let n = v.get("opened").and_then(Value::as_array).map_or(0, Vec::len);
            let mut plain = format!("Opened {n} item(s) in AMark.\n");
            let failed = v.get("failed").and_then(Value::as_array).cloned().unwrap_or_default();
            for f in &failed {
                plain.push_str(&format!("Problem with {}: {}\n", s(f, "path"), s(f, "error")));
            }
            Ok(Output { plain, json: v, code: i32::from(!failed.is_empty()) })
        }
        "cp" => cmd_transfer(history::Op::Copy, args),
        "mv" => cmd_transfer(history::Op::Move, args),
        "readme" => {
            let o = parse_opts_for("readme", args)?;
            if !o.positional.is_empty() {
                return Err(usage("amark readme takes no arguments"));
            }
            let text = readme(o.flags.contains_key("short"));
            Ok(Output { json: json!({"schema": "amark.readme/1", "text": text}), plain: text, code: 0 })
        }
        "sources" => {
            let o = parse_opts_for("sources", args)?;
            let path = abs(&one_path(&o, "sources")?);
            let markdown = std::fs::read_to_string(&path).map_err(|e| fail(format!("cannot read {path}: {e}")))?;
            let store = sources::Store::default_store();
            let checks = match o.flags.contains_key("check") {
                true => Some(check_citations(&sources::citations::parse(&markdown))?),
                false => None,
            };
            let v = sources_json(&store, &path, &markdown, checks.as_deref());
            Ok(Output { plain: render_sources(&v), json: v, code: 0 })
        }
        "propose" => {
            let o = parse_opts_for("propose", args)?;
            let file = one_path(&o, "propose")?;
            let reason = flag(&o, "reason").ok_or_else(|| usage("amark propose: --reason \"...\" is required (why the change should be made)"))?;
            let content = match flag(&o, "from") {
                Some(f) => std::fs::read_to_string(f).map_err(|e| fail(format!("cannot read {f}: {e}")))?,
                None if std::io::stdin().is_terminal() => return Err(usage("amark propose: give the new text with --from <file> or on stdin")),
                None => {
                    let mut s = String::new();
                    std::io::stdin().read_to_string(&mut s).map_err(|e| fail(format!("cannot read stdin: {e}")))?;
                    s
                }
            };
            let mut a = json!({"path": file, "content": content, "reason": reason, "resubmit": o.flags.contains_key("resubmit")});
            if let Some(au) = flag(&o, "author") {
                a["author"] = json!(au);
            }
            if let Some(src) = flag(&o, "source") {
                a["sources"] = json!(src.split(',').map(str::trim).filter(|x| !x.is_empty()).collect::<Vec<_>>());
            }
            let r = propose(a.as_object().cloned().unwrap_or_default(), &Store::default_store(), "amark CLI")?;
            Ok(Output { plain: format!("{}\n", r["message"].as_str().unwrap_or("")), json: r, code: 0 })
        }
        "decisions" => {
            let o = parse_opts_for("decisions", args)?;
            let path = match o.positional.as_slice() {
                [] => None,
                [p] => Some(abs(p)),
                _ => return Err(usage("amark decisions: expected at most one <file>")),
            };
            let v = decisions_json(&Store::default_store(), path.as_deref());
            Ok(Output { plain: render_decisions(&v), json: v, code: 0 })
        }
        other => Err(usage(format!("unknown command '{other}'. Run `amark --help`."))),
    }
}

// ---- proposals and decisions (work with AMark closed) ----

fn author_or(a: &Map<String, Value>, default: &str) -> String {
    a.get("author").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).unwrap_or(default).to_owned()
}

/// Makes a proposal: through the running app (it shows up in the margin at once), else into the
/// queue folder in AMark's data, which the app imports at its next start. Either way the same
/// store rules apply (reason required, an exact repeat of a rejected text refused...).
fn propose(a: Map<String, Value>, store: &Store, default_author: &str) -> Result<Value, CliError> {
    propose_with(a, store, default_author, app_is_up)
}

fn propose_with(mut a: Map<String, Value>, store: &Store, default_author: &str, app_up: impl Fn() -> bool) -> Result<Value, CliError> {
    let author = author_or(&a, default_author);
    a.insert("author".into(), json!(author));
    let sub = Submission::from_args(&a, &author).map_err(usage)?;
    // Refuse early with the store's own message (also covers the offline case).
    if app_up() {
        let r = call("propose", Value::Object(a))?;
        return Ok(r);
    }
    let out = store.submit(&sub, Dest::Queue).map_err(fail)?;
    let p = out.proposal();
    let message = format!(
        "AMark is not running, so proposal {} for {} was queued; it appears in AMark (review margin, Proposals) the next time it starts. The file is untouched. You do not have to wait: carry on and mention proposal {} in your summary.",
        p.id, p.path, p.id
    );
    Ok(json!({"schema": "amark.proposal/1", "created": true, "queued": true, "proposal": p, "message": message}))
}

/// For `amark mcp`, whose caller has no chat in which the user could grant a site: of the pages a
/// proposal cited, only the site is told (their titles and full addresses are what a capture holds).
fn hide_captured_pages(v: &mut Value) {
    let site = |url: &str| match url.split_once("://") {
        Some((scheme, rest)) => format!("{scheme}://{}", rest.split(['/', '?', '#']).next().unwrap_or("")),
        None => String::new(),
    };
    for d in v.get_mut("decisions").and_then(Value::as_array_mut).into_iter().flatten() {
        let mut cited = Vec::new();
        for c in d.get_mut("citations").and_then(Value::as_array_mut).into_iter().flatten().filter_map(Value::as_object_mut) {
            let url = c.get("url").and_then(Value::as_str).unwrap_or("").to_owned();
            c.insert("url".into(), json!(site(&url)));
            c.insert("title".into(), json!(""));
            cited.push(url);
        }
        for url in d.get_mut("sources").and_then(Value::as_array_mut).into_iter().flatten() {
            if let Some(u) = url.as_str().filter(|u| cited.iter().any(|c| c == u)) {
                *url = json!(site(u));
            }
        }
    }
}

fn decisions_json(store: &Store, path: Option<&str>) -> Value {
    let list = store.decisions(path.map(Path::new));
    let items: Vec<Value> = list
        .iter()
        .map(|p| json!({"id": p.id, "path": p.path, "status": p.status, "author": p.author, "reason": p.reason, "sources": p.sources, "citations": p.citations, "created": p.created, "decided": p.decided, "decision_reason": p.decision_reason}))
        .collect();
    json!({"schema": "amark.decisions/1", "decisions": items})
}

fn render_decisions(v: &Value) -> String {
    let mut out = String::new();
    for d in v["decisions"].as_array().into_iter().flatten() {
        out.push_str(&format!("{} {} {} by {}\n", s(d, "decided").get(..10).unwrap_or(""), s(d, "status").to_uppercase(), s(d, "path"), s(d, "author")));
        out.push_str(&format!("    proposed: {}\n", s(d, "reason")));
        if let Some(r) = d.get("decision_reason").and_then(Value::as_str) {
            out.push_str(&format!("    user's reason: {r}\n"));
        }
        for src in d["sources"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            out.push_str(&format!("    source: {src}\n"));
        }
    }
    if out.is_empty() {
        out.push_str("No decisions yet.\n");
    }
    out
}

// ---- sources (listing works with AMark closed) ----

/// Has the running app load the cited pages again: one result per citation.
fn check_citations(cited: &[sources::citations::Citation]) -> Result<Vec<Value>, CliError> {
    if !app_is_up() {
        return Err(not_running());
    }
    if cited.is_empty() {
        return Ok(vec![]);
    }
    let wanted: Vec<Value> = cited.iter().map(|c| json!({"source_id": c.source_id, "quote": c.quote})).collect();
    // Pages are loaded one at a time, each with its own time limit in the app.
    let v = call_within("check_sources", json!({"citations": wanted}), Duration::from_secs(30 * 60))?;
    Ok(v["results"].as_array().cloned().unwrap_or_default())
}

/// `amark.sources/1`. `checks`: the results of `--check`, in the order of the citations.
fn sources_json(store: &sources::Store, path: &str, markdown: &str, checks: Option<&[Value]>) -> Value {
    let list: Vec<Value> = sources::citations::parse(markdown)
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let (status, last) = sources::check::citation_status(store, &c.source_id, &c.quote);
            let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
            v["status"] = json!(status.word());
            v["captured_at"] = json!(store.get(&c.source_id).map(|s| s.captured_at));
            v["last_check"] = serde_json::to_value(last).unwrap_or(Value::Null);
            if let Some(r) = checks.and_then(|r| r.get(i)) {
                v["check"] = r.clone();
            }
            v
        })
        .collect();
    json!({"schema": "amark.sources/1", "document": path, "citations": list})
}

fn render_sources(v: &Value) -> String {
    let list = v["citations"].as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        return format!("{}: no citations of captured sources.\n", s(v, "document"));
    }
    let mut out = format!("{}: {} citation(s)\n", s(v, "document"), list.len());
    for c in &list {
        out.push_str(&format!("\n{}  [^{}]  {}\n", s(c, "status").to_uppercase(), s(c, "label"), s(c, "title")));
        out.push_str(&format!("    \u{201C}{}\u{201D}\n    {}\n", s(c, "quote"), s(c, "url")));
        match c["captured_at"].as_str() {
            Some(at) => out.push_str(&format!("    {} captured {at}\n", s(c, "source_id"))),
            None => out.push_str(&format!("    {} is not captured on this machine\n", s(c, "source_id"))),
        }
        let detail = |d: &Value| d["detail"].as_str().map(|t| format!(" ({t})")).unwrap_or_default();
        if let Some(now) = c.get("check") {
            let new = now["new_source_id"].as_str().filter(|n| *n != s(c, "source_id")).map(|n| format!(", now captured as {n}")).unwrap_or_default();
            out.push_str(&format!("    checked now: {}{}{new}\n", s(now, "status"), detail(now)));
        } else if let Some(r) = c.get("last_check").filter(|r| !r.is_null()) {
            out.push_str(&format!("    last check {}: {}{}\n", s(r, "checked_at"), s(r, "status"), detail(r)));
        }
    }
    out
}

// ---- init, check, hook ----

fn cmd_init() -> i32 {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        eprintln!("amark init: this command changes what agents are allowed to do, so it only runs interactively, in a terminal, by you. Run `amark init` yourself in the project folder.");
        return EXIT_FAILED;
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    println!("amark init will set up agent edit protection for {}:", cwd.display());
    println!("  - create or tighten .amark/policy.toml (CLAUDE.md, AGENTS.md, the policy file and .claude/settings.json: propose)");
    println!("  - add a PreToolUse hook (`amark hook pre-tool`) to .claude/settings.json");
    println!("  - install .git/hooks/pre-commit running `amark check --staged` (never overwrites an existing hook)");
    println!("  - put a short policy block into CLAUDE.md / AGENTS.md (between <!-- amark:policy --> markers)");
    println!("  - record the files it writes as approved. Files it does not change keep their approval state; a file with unapproved changes is skipped (approve or revert it in AMark first).");
    println!("  - warn if a Claude Code settings file (disableAllHooks) switches hooks off. It never loosens a rule that already exists.");
    print!("Continue? [y/N] ");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() || !matches!(line.trim().to_lowercase().as_str(), "y" | "yes") {
        println!("Nothing was changed.");
        return 0;
    }
    match guard::init::run(&cwd, &Store::default_store()) {
        Ok(r) => {
            println!("\nProject: {}", r.root.display());
            for l in &r.done {
                println!("  done: {l}");
            }
            for n in &r.notes {
                println!("  note: {n}");
            }
            0
        }
        Err(e) => {
            eprintln!("amark init: {e}");
            EXIT_FAILED
        }
    }
}

fn cmd_check(args: &[String]) -> i32 {
    let o = match parse_opts_for("check", args) {
        Ok(o) => o,
        Err(e) if e.code == EXIT_HELP => {
            print!("{}", help());
            return 0;
        }
        Err(e) => {
            eprintln!("amark: {}", e.msg);
            return e.code;
        }
    };
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    // Run by an agent AMark started: that chat's own copy of the records (`store::VIEW_ENV`).
    match guard::check::check(&cwd, o.flags.contains_key("staged"), &Store::for_check()) {
        Ok(r) if r.violations.is_empty() => {
            if o.flags.contains_key("json") {
                println!("{}", json!({"schema": "amark.check/1", "ok": true, "checked": r.checked, "violations": []}));
            }
            0
        }
        Ok(r) => {
            if o.flags.contains_key("json") {
                let v: Vec<Value> = r.violations.iter().map(|v| json!({"path": v.path, "mode": v.mode.as_str(), "what": v.what})).collect();
                println!("{}", json!({"schema": "amark.check/1", "ok": false, "checked": r.checked, "violations": v}));
            }
            eprint!("{}", guard::check::render_violations(&r));
            EXIT_FAILED
        }
        Err(e) => {
            eprintln!("amark check: {e}");
            EXIT_FAILED
        }
    }
}

/// Claude Code PreToolUse hook: JSON in on stdin, a deny decision (JSON on stdout, exit 0) or nothing.
fn cmd_hook(args: &[String]) -> i32 {
    if args.first().map(String::as_str) != Some("pre-tool") {
        eprintln!("amark hook: the only hook is `amark hook pre-tool`");
        return EXIT_USAGE;
    }
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let verdict = match serde_json::from_str::<Value>(&raw) {
        Ok(v) if v.is_object() => {
            // Another event (a misconfigured settings.json): nothing to decide.
            if v.get("hook_event_name").and_then(Value::as_str).is_some_and(|e| e != "PreToolUse") {
                return 0;
            }
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            guard::hook::evaluate(&v, &cwd)
        }
        // Fail closed: if the input cannot be read, the call is not allowed.
        _ => guard::hook::Verdict::Deny("amark hook pre-tool could not read the hook input, so the call was blocked to be safe. Ask the user to check `amark hook pre-tool` (run `amark --version`).".into()),
    };
    if let Some(j) = guard::hook::output_json(&verdict) {
        println!("{j}");
    }
    0
}

// ---- cp / mv ----

/// Is the app there to be told about a move? An app that runs but does not answer is an error:
/// moving a file under an editor that may still save it would lose text.
fn app_state() -> Result<bool, CliError> {
    let Ok(ep) = read_endpoint() else { return Ok(false) };
    match http(&ep, "GET", "/cli/v1/identity", None, Duration::from_secs(5)) {
        Ok((200, _)) => Ok(true),
        Ok(_) => Err(fail("AMark is running but refused the request; nothing was changed. Restart AMark and run the command again.")),
        Err(e) if e.code == EXIT_NOT_RUNNING => Ok(false),
        Err(e) => Err(fail(format!("AMark seems to be running but does not answer ({}); nothing was changed.", e.msg))),
    }
}

fn interactive() -> bool {
    std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
}

fn ask(lines: &[String], command: &str) -> bool {
    for l in lines {
        eprintln!("{l}");
    }
    eprint!("Continue with {command}? [y/N] ");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).is_ok() && matches!(line.trim().to_lowercase().as_str(), "y" | "yes")
}

/// What `cp` / `mv` talk to: the running app (if any) and the user.
struct TransferIo<'a> {
    app_up: bool,
    app: &'a dyn Fn(&str, Value) -> Result<Value, CliError>,
    interactive: bool,
    confirm: &'a dyn Fn(&[String], &str) -> bool,
}

fn cmd_transfer(op: history::Op, args: &[String]) -> Result<Output, CliError> {
    let name = if op == history::Op::Move { "mv" } else { "cp" };
    let o = parse_opts_for(name, args)?;
    let [src, dst] = o.positional.as_slice() else {
        return Err(usage(format!("amark {name}: expected <src> <dst>")));
    };
    let (src, dst) = (PathBuf::from(abs(src)), PathBuf::from(abs(dst)));
    let io = TransferIo { app_up: app_state()?, app: &call, interactive: interactive(), confirm: &ask };
    transfer(op, &src, &dst, o.flags.contains_key("force"), &history::Home::default_home(), &io)
}

fn transfer(op: history::Op, src: &Path, dst: &Path, force: bool, home: &history::Home, io: &TransferIo) -> Result<Output, CliError> {
    let cmd = op.command();
    // "Into this folder": the app needs the final name to save the right tabs.
    let dst = match src.file_name() {
        Some(n) if dst.is_dir() => dst.join(n),
        _ => dst.to_path_buf(),
    };
    let tab_args = |from: &Path, to: &Path| json!({"operation": op.word(), "from": fsutil::canonical_path(from), "to": fsutil::canonical_path(to)});
    // The app saves what is typed in the two files before anything is looked at.
    let prepare = || -> Result<(), CliError> {
        if io.app_up {
            (io.app)("prepare_transfer", tab_args(src, &dst))?;
        }
        Ok(())
    };
    prepare()?;
    let plan = history::plan(op, src, &dst, force, home).map_err(fail)?;
    if let Some(lines) = &plan.confirm {
        if !io.interactive {
            return Err(fail(format!(
                "{cmd}: this involves protected files (see .amark/policy.toml), so only the user may run it, interactively in a terminal. Nothing was changed.\n{}\nAgents: propose the change instead (amark propose <file> --reason \"...\").",
                lines.join("\n")
            )));
        }
        if !(io.confirm)(lines, cmd) {
            return Err(fail("Nothing was changed."));
        }
        // Something may have been typed while the question was open; `execute` refuses if so.
        prepare()?;
    }
    let mut report = history::execute(&plan, home).map_err(fail)?;
    if io.app_up {
        let mut a = tab_args(&plan.src, &plan.dst);
        a["from"] = json!(plan.src);
        a["to"] = json!(plan.dst);
        if let Err(e) = (io.app)("transferred", a) {
            report.notes.push(format!("AMark could not update its open tabs ({}); close and reopen them.", e.msg));
        }
    }
    Ok(Output { plain: history::render(&plan, &report), json: history::report_json(&plan, &report), code: 0 })
}

// ---- help and readme ----

const REFS: &str = "  current         the text in the editor
  baseline        the review baseline
  <n> or v<n>     a saved version (see `amark versions`)
  git:<rev>       a commit, branch or tag of the file's repository (git:HEAD~1); follows renames
";

const EXIT_CODES: &str = "  0 success   1 the operation failed   2 usage error   3 AMark is not running
";

/// Wraps `text` at about 90 columns, every line indented by `indent` spaces.
fn wrap(text: &str, indent: usize) -> String {
    let pad = " ".repeat(indent);
    let mut out = String::new();
    let mut line = String::new();
    for w in text.split_whitespace() {
        if !line.is_empty() && indent + line.len() + 1 + w.len() > 90 {
            out.push_str(&format!("{pad}{line}\n"));
            line.clear();
        }
        if !line.is_empty() {
            line.push(' ');
        }
        line.push_str(w);
    }
    if !line.is_empty() {
        out.push_str(&format!("{pad}{line}\n"));
    }
    out
}

fn signature(c: &Cmd) -> String {
    if c.usage.is_empty() {
        c.name.to_owned()
    } else {
        format!("{} {}", c.name, c.usage)
    }
}

fn help() -> String {
    let mut out = String::from("amark: command line access to AMark, the Markdown editor with review.\n\nUSAGE\n  amark <command> [options]\n\nCOMMANDS\n");
    for c in COMMANDS {
        out.push_str(&format!("  {}\n{}", signature(c), wrap(c.about, 6)));
    }
    out.push_str(&format!("\nREFS\n{REFS}\nOPTIONS\n  --json          print JSON (schemas amark.review/1, amark.diff/1, amark.versions/1, ...)\n  -h, --help      this help\n  -V, --version   print the version\n\nEXIT CODES\n{EXIT_CODES}"));
    out.push_str("\nCONNECT OTHER AGENTS\n  claude mcp add amark -- amark mcp\n  Claude Desktop / others: {\"mcpServers\": {\"amark\": {\"command\": \"amark\", \"args\": [\"mcp\"]}}}\n");
    out
}

/// The first sentence of a tool description.
fn first_sentence(s: &str) -> &str {
    let end = s.match_indices(". ").find(|(i, _)| !s[..*i].ends_with("e.g")).map(|(i, _)| i + 1);
    end.map_or(s, |i| &s[..i])
}

/// `amark readme`: the guide for agents. Commands come from `COMMANDS`, tools from `tool_defs`.
fn readme(short: bool) -> String {
    let mut out = String::from("# amark: working with AMark documents (for agents)\n\n");
    out.push_str(&wrap("AMark is a Markdown editor with review: the user sees what changed in a document since a baseline and accepts or rejects it. `amark` reads that state, opens documents and proposes changes. Reading and opening need the app (exit code 3: not running); cp, mv, propose, decisions, sources (without --check), check, init, hook and readme work with it closed.", 0));
    out.push_str("\n## Commands\n\n");
    for c in COMMANDS {
        out.push_str(&format!("amark {}\n", signature(c)));
        if !short {
            out.push_str(&wrap(c.about, 4));
        }
    }
    if short {
        return out;
    }
    out.push_str(&format!("\nRefs:\n{REFS}\nExit codes:\n{EXIT_CODES}"));
    out.push_str("\n## Edit policy: what you may change\n\n");
    out.push_str(&wrap("`.amark/policy.toml` (and front matter `amark: { agent: <mode> }`, which can only be stricter) gives each file a mode:", 0));
    out.push_str("  direct    write it; the user reviews afterwards\n  audit     write and commit; the user reviews the commits afterwards\n  propose   do not write it: propose (amark propose, or the MCP tool propose_edit)\n  comment   only add comments and replies\n\n");
    out.push_str(&wrap("- Propose with a short reason; add sources for anything read on the web. Do not wait for the answer: carry on and mention the proposal id in your summary.", 0));
    out.push_str(&wrap("- A statement taken from a web page can be cited as a footnote that quotes a captured copy of the page (inside AMark: capture_source, add_citation). Leave those footnotes and their amark-cite comments as they are when you edit; `amark sources <file>` shows whether each quote holds.", 0));
    out.push_str(&wrap("- Check `amark decisions` before proposing something again; a rejected text is refused unless resubmitted with a new reason.", 0));
    out.push_str(&wrap("- `amark check --staged` runs in the git pre-commit hook. If it or the Claude Code hook stops you, that is on purpose: do not work around it (no --no-verify, no other way to write the file).", 0));
    out.push_str(&wrap("- Only the user approves, in AMark. No command here approves anything. `amark init`, and `amark cp` / `amark mv` on protected files, are for the user to run in a terminal.", 0));
    out.push_str(&wrap("- Use `amark mv` / `amark cp` rather than mv / cp for Markdown files, so saved versions and the review baseline follow the file.", 0));
    out.push_str("\n## MCP tools (`amark mcp`, over stdio)\n\n");
    for t in tool_defs().as_array().into_iter().flatten() {
        out.push_str(&format!("{}\n{}", s(t, "name"), wrap(first_sentence(s(t, "description")), 4)));
    }
    out.push('\n');
    out.push_str(&wrap("An agent running in AMark's own chat panel has more tools (reading and editing documents, comments, review, versions, git, export, the browser); its tool list describes them.", 0));
    out
}

// ---- MCP over stdio ----

fn tool_defs() -> Value {
    let path = json!({"type": "string", "description": "Absolute path (or relative to the current directory) of a Markdown document."});
    let ref_help = "current | baseline | <version number> | git:<rev> (for example git:HEAD~1)";
    json!([
        {"name": "documents", "description": "List the documents open in AMark and the recent ones, with state (active, open, recent, missing) and unsaved changes.",
         "inputSchema": {"type": "object", "properties": {"top": {"type": "integer", "description": "At most this many documents."}, "open_only": {"type": "boolean"}}, "additionalProperties": false},
         "annotations": {"readOnlyHint": true}},
        {"name": "review", "description": "Pending review of a document: the changes made since the review baseline (with origin: incoming = written by another program, in-app = typed by the user, agent, mixed) and the comment threads. Schema amark.review/1. For a file in audit mode the baseline is the last reviewed commit, `audit.commits` lists the commits since, and each change names the commits that wrote it. An empty changes list means nothing is waiting.",
         "inputSchema": {"type": "object", "properties": {"path": path, "origin": {"type": "string", "enum": ["incoming", "in-app", "agent", "mixed"], "description": "Only changes of this origin."}}, "required": ["path"], "additionalProperties": false},
         "annotations": {"readOnlyHint": true}},
        {"name": "versions", "description": "Addressable versions of a document, newest first: saved versions (ref v<n>) and git commits that touched the file (ref git:<hash>).",
         "inputSchema": {"type": "object", "properties": {"path": path}, "required": ["path"], "additionalProperties": false},
         "annotations": {"readOnlyHint": true}},
        {"name": "show", "description": format!("The text of a document at a ref: {ref_help}."),
         "inputSchema": {"type": "object", "properties": {"path": path, "at": {"type": "string", "description": ref_help}}, "required": ["path"], "additionalProperties": false},
         "annotations": {"readOnlyHint": true}},
        {"name": "diff", "description": format!("Changes between two refs of a document ({ref_help}). Schema amark.diff/1."),
         "inputSchema": {"type": "object", "properties": {"path": path, "from": {"type": "string", "description": ref_help}, "to": {"type": "string", "description": "Default: current."}}, "required": ["path", "from"], "additionalProperties": false},
         "annotations": {"readOnlyHint": true}},
        {"name": "propose_edit", "description": "Propose a change to a file without touching it: the user accepts or rejects it in AMark (review margin, Proposals). Use it for protected files (CLAUDE.md, AGENTS.md, .amark/policy.toml, .claude/settings.json, anything the policy marks `propose`) and when you want the user's say before a change. Give the whole new text as `content`, or an edit (old_string + new_string, or start_line + end_line + new_text), and a short `reason`; add `sources` (URLs) when the change builds on something you read on the web. Works when AMark is closed too: the proposal is queued and imported at the next start. You do not have to wait: carry on and mention the proposal id in your summary. A text the user already rejected is refused with their reason unless you set resubmit with a new reason.",
         "inputSchema": {"type": "object", "properties": {
            "path": path, "reason": {"type": "string", "description": "Why the change should be made (required)."},
            "content": {"type": "string", "description": "The whole new text of the file."},
            "old_string": {"type": "string"}, "new_string": {"type": "string"}, "replace_all": {"type": "boolean"},
            "start_line": {"type": "integer"}, "end_line": {"type": "integer"}, "new_text": {"type": "string"},
            "sources": {"type": "array", "items": {"type": "string"}, "description": "http(s) URLs the change is based on."},
            "resubmit": {"type": "boolean", "description": "Propose text the user rejected before, with a new reason."}},
          "required": ["path", "reason"], "additionalProperties": false},
         "annotations": {"readOnlyHint": false}},
        {"name": "list_decisions", "description": "The user's decisions on proposals (accepted and rejected), newest first, with the reason the user gave when rejecting. Read it before proposing something that may have been proposed before. Works when AMark is closed.",
         "inputSchema": {"type": "object", "properties": {"path": path}, "additionalProperties": false},
         "annotations": {"readOnlyHint": true}},
        {"name": "open", "description": "Open documents in AMark (starts it if needed). Targets: path, path:line or path#heading.",
         "inputSchema": {"type": "object", "properties": {"targets": {"type": "array", "items": {"type": "string"}}}, "required": ["targets"], "additionalProperties": false},
         "annotations": {"readOnlyHint": false}}
    ])
}

/// `clientInfo.name` of the MCP client that started this server: the author of its proposals.
static MCP_CLIENT: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn mcp_call(name: &str, a: &Map<String, Value>) -> Result<String, CliError> {
    let st = |k: &str| a.get(k).and_then(Value::as_str);
    let need = |k: &str| st(k).map(abs).ok_or_else(|| usage(format!("missing argument '{k}'")));
    let pretty = |v: &Value| serde_json::to_string_pretty(v).unwrap_or_default();
    match name {
        "documents" => Ok(pretty(&call("documents", json!({"top": a.get("top"), "open_only": a.get("open_only").and_then(Value::as_bool).unwrap_or(false)}))?)),
        "review" => {
            let mut args = json!({"path": need("path")?});
            if let Some(o) = st("origin") {
                args["origin"] = json!(o);
            }
            Ok(pretty(&call("review", args)?))
        }
        "versions" => Ok(pretty(&call("versions", json!({"path": need("path")?}))?)),
        "show" => {
            let v = call("show", json!({"path": need("path")?, "at": st("at").unwrap_or("current")}))?;
            Ok(s(&v, "text").to_owned())
        }
        "diff" => {
            let from = st("from").ok_or_else(|| usage("missing argument 'from'"))?;
            Ok(pretty(&call("diff", json!({"path": need("path")?, "from": from, "to": st("to").unwrap_or("current")}))?))
        }
        "propose_edit" => {
            let mut args = a.clone();
            args.insert("path".into(), json!(need("path")?));
            let client = MCP_CLIENT.get().map(String::as_str).unwrap_or("MCP client");
            let r = propose(args, &Store::default_store(), client)?;
            Ok(r["message"].as_str().map(str::to_owned).unwrap_or_else(|| pretty(&r)))
        }
        "list_decisions" => {
            let mut v = decisions_json(&Store::default_store(), st("path").map(abs).as_deref());
            hide_captured_pages(&mut v);
            Ok(pretty(&v))
        }
        "open" => {
            let targets: Vec<Value> = a.get("targets").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(parse_target).collect();
            if targets.is_empty() {
                return Err(usage("targets must list at least one path"));
            }
            if !app_is_up() {
                let files: Vec<String> = targets.iter().filter_map(|t| t["path"].as_str().map(str::to_owned)).collect();
                launch_app(&files)?;
            }
            Ok(pretty(&call("open", json!({"targets": targets}))?))
        }
        other => Err(usage(format!("unknown tool '{other}'"))),
    }
}

fn mcp_handle(msg: &Value) -> Option<Value> {
    let method = msg.get("method").and_then(Value::as_str)?;
    let id = msg.get("id").cloned()?; // notifications get no answer
    let ok = |result: Value| json!({"jsonrpc": "2.0", "id": id, "result": result});
    let err = |code: i64, m: &str| json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": m}});
    Some(match method {
        "initialize" => {
            const SUPPORTED: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
            let asked = msg["params"]["protocolVersion"].as_str().unwrap_or("");
            let ver = SUPPORTED.iter().find(|v| **v == asked).copied().unwrap_or(SUPPORTED[0]);
            if let Some(n) = msg["params"]["clientInfo"]["name"].as_str().filter(|n| !n.trim().is_empty()) {
                let _ = MCP_CLIENT.set(n.chars().take(80).collect());
            }
            ok(json!({
                "protocolVersion": ver,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "amark", "version": VERSION},
                "instructions": "AMark is a Markdown editor with a review model. Use `review` to see what changed in a document since its review baseline, `diff` and `show` to compare versions or git commits, `open` to show the user a document."
            }))
        }
        "ping" => ok(json!({})),
        "tools/list" => ok(json!({"tools": tool_defs()})),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let args = msg["params"]["arguments"].as_object().cloned().unwrap_or_default();
            if !tool_defs().as_array().is_some_and(|t| t.iter().any(|d| d["name"] == name)) {
                return Some(err(-32602, &format!("unknown tool '{name}'")));
            }
            match mcp_call(name, &args) {
                Ok(t) => ok(json!({"content": [{"type": "text", "text": t}], "isError": false})),
                Err(e) => ok(json!({"content": [{"type": "text", "text": e.msg}], "isError": true})),
            }
        }
        _ => err(-32601, &format!("method not found: {method}")),
    })
}

fn serve_mcp() -> i32 {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => mcp_handle(&msg),
            Err(_) => Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "parse error"}})),
        };
        if let Some(r) = reply {
            if writeln!(out, "{r}").and_then(|()| out.flush()).is_err() {
                break;
            }
        }
    }
    0
}

// ---- main ----

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = real_main(&args);
    std::process::exit(code);
}

fn real_main(args: &[String]) -> i32 {
    let Some(cmd) = args.first().map(String::as_str) else {
        eprint!("{}", help());
        return EXIT_USAGE;
    };
    match cmd {
        "-h" | "--help" | "help" => {
            print!("{}", help());
            0
        }
        "-V" | "--version" | "version" => {
            println!("amark {VERSION}");
            0
        }
        "mcp" => serve_mcp(),
        "init" => cmd_init(),
        "check" => cmd_check(&args[1..]),
        "hook" => cmd_hook(&args[1..]),
        name => {
            let rest = &args[1..];
            // The same parser (and the same `--` rule) as the command itself: `--help` and `--json`
            // are recognised only before a `--`, and a value flag's value is never mistaken for them.
            let json_out = match flag_spec(name).map(|(v, b)| parse_opts(rest, v, b)) {
                Some(Ok(o)) => o.flags.contains_key("json"),
                Some(Err(e)) if e.code == EXIT_HELP => {
                    print!("{}", help());
                    return 0;
                }
                _ => false, // an error here is reported by run_command below
            };
            match run_command(name, rest) {
                Ok(o) => {
                    if json_out {
                        println!("{}", serde_json::to_string_pretty(&o.json).unwrap_or_default());
                    } else {
                        print!("{}", o.plain);
                    }
                    o.code
                }
                Err(e) if e.code == EXIT_HELP => {
                    print!("{}", help());
                    0
                }
                Err(e) => {
                    eprintln!("amark: {}", e.msg);
                    if e.code == EXIT_USAGE {
                        eprintln!("Run `amark --help` for usage.");
                    }
                    e.code
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn targets_parse_line_heading_and_plain_paths() {
        assert_eq!(parse_target("/nonexistent/a.md:42"), json!({"path": "/nonexistent/a.md", "line": 42}));
        assert_eq!(parse_target("/nonexistent/a.md#install"), json!({"path": "/nonexistent/a.md", "heading": "install"}));
        assert_eq!(parse_target("/nonexistent/a.md"), json!({"path": "/nonexistent/a.md"}));
        assert_eq!(parse_target("/nonexistent/a.md:0"), json!({"path": "/nonexistent/a.md:0"}));
        let d = tempfile::tempdir().unwrap();
        let odd = d.path().join("a:7");
        std::fs::write(&odd, "x").unwrap();
        assert_eq!(parse_target(odd.to_str().unwrap()), json!({"path": odd.to_str().unwrap()}), "an existing file wins");
    }

    #[test]
    fn options_parse_values_flags_and_errors() {
        let o = parse_opts(&v(&["a.md", "--at", "git:HEAD~1", "--json"]), &["at"], &["json"]).unwrap();
        assert_eq!(o.positional, vec!["a.md"]);
        assert_eq!(flag(&o, "at"), Some("git:HEAD~1"));
        assert!(o.flags.contains_key("json"));
        let o = parse_opts(&v(&["--at=x", "a.md"]), &["at"], &[]).unwrap();
        assert_eq!(flag(&o, "at"), Some("x"));
        assert_eq!(parse_opts(&v(&["--nope"]), &[], &[]).unwrap_err().code, EXIT_USAGE);
        assert_eq!(parse_opts(&v(&["--at"]), &["at"], &[]).unwrap_err().code, EXIT_USAGE);
        assert_eq!(parse_opts(&v(&["-x"]), &[], &[]).unwrap_err().code, EXIT_USAGE);
    }

    #[test]
    fn double_dash_ends_option_parsing_including_help_and_json() {
        // After `--` everything is a path, even `--help`, `-h` and `--json`.
        let o = parse_opts_for("open", &v(&["--", "--json", "--help", "-h"])).unwrap();
        assert_eq!(o.positional, vec!["--json", "--help", "-h"]);
        assert!(!o.flags.contains_key("json"));
        let o = parse_opts_for("open", &v(&["a.md", "--", "--json"])).unwrap();
        assert_eq!(o.positional, vec!["a.md", "--json"]);
        // Before `--` they are options.
        assert_eq!(parse_opts_for("open", &v(&["--help"])).unwrap_err().code, EXIT_HELP);
        assert_eq!(parse_opts_for("show", &v(&["a.md", "-h"])).unwrap_err().code, EXIT_HELP);
        assert!(parse_opts_for("review", &v(&["a.md", "--json"])).unwrap().flags.contains_key("json"));
        // A value flag's value is its value, whatever it looks like.
        let o = parse_opts_for("show", &v(&["a.md", "--at", "--json"])).unwrap();
        assert_eq!(flag(&o, "at"), Some("--json"));
        assert!(!o.flags.contains_key("json"));
    }

    #[test]
    fn main_flow_help_and_json_follow_the_parser() {
        let json_of = |cmd: &str, a: &[&str]| flag_spec(cmd).map(|(vf, bf)| parse_opts(&v(a), vf, bf)).and_then(Result::ok).is_some_and(|o| o.flags.contains_key("json"));
        assert!(json_of("review", &["x.md", "--json"]));
        assert!(!json_of("open", &["--", "--json"]), "a file called --json is a path, not a request for JSON output");
        assert!(!json_of("show", &["x.md", "--at", "--json"]));
        assert_eq!(real_main(&v(&["open", "--help"])), 0);
        assert_eq!(real_main(&v(&["open", "-h"])), 0);
    }

    #[test]
    fn usage_errors_have_exit_code_two() {
        assert_eq!(run_command("review", &[]).err().unwrap().code, EXIT_USAGE);
        assert_eq!(run_command("diff", &v(&["a.md"])).err().unwrap().code, EXIT_USAGE);
        assert_eq!(run_command("review", &v(&["a.md", "--origin", "bogus"])).err().unwrap().code, EXIT_USAGE);
        assert_eq!(run_command("frobnicate", &[]).err().unwrap().code, EXIT_USAGE);
        assert_eq!(run_command("open", &[]).err().unwrap().code, EXIT_USAGE);
    }

    #[test]
    fn chunked_bodies_decode() {
        assert_eq!(dechunk("5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"), "hello world");
    }

    fn proj() -> (tempfile::TempDir, PathBuf, Store) {
        let d = tempfile::tempdir().unwrap();
        let root = fsutil::canonical_path(d.path()).join("p");
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(".amark/policy.toml"), "\"CLAUDE.md\" = \"propose\"\n").unwrap();
        std::fs::write(root.join("CLAUDE.md"), "# Rules\n\nBe kind.\n").unwrap();
        let store = Store::at(&d.path().join("data"));
        (d, root, store)
    }

    fn args(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn proposals_made_while_the_app_is_closed_are_queued_and_decisions_read_offline() {
        let (_d, root, store) = proj();
        let file = root.join("CLAUDE.md");
        let r = propose_with(args(json!({"path": file, "content": "# Rules\n\nBe careful.\n", "reason": "tone", "sources": ["https://example.org/x"]})), &store, "amark CLI", || false).unwrap();
        assert_eq!(r["queued"], true);
        assert_eq!(r["proposal"]["author"], "amark CLI");
        assert!(r["message"].as_str().unwrap().contains("not running") && r["message"].as_str().unwrap().contains("mention proposal"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Rules\n\nBe kind.\n", "the file is untouched");
        // the queue is what the app imports
        assert!(store.proposals().is_empty());
        let report = store.import_queue();
        assert_eq!(report.imported.len(), 1);
        let id = store.proposals()[0].id.clone();
        // an author given on the command line wins; a missing reason is refused
        let e = propose_with(args(json!({"path": file, "content": "x\n", "reason": "  "})), &store, "a", || false).unwrap_err();
        assert!(e.msg.contains("reason is required"));
        store.set_status(&id, "rejected", Some("too soft")).unwrap();
        let e = propose_with(args(json!({"path": file, "content": "# Rules\n\nBe careful.\n", "reason": "again"})), &store, "a", || false).unwrap_err();
        assert!(e.msg.contains("too soft"), "{}", e.msg);
        let v = decisions_json(&store, None);
        let text = render_decisions(&v);
        assert!(text.contains("REJECTED") && text.contains("too soft") && text.contains("https://example.org/x"), "{text}");
        assert_eq!(v["decisions"].as_array().unwrap().len(), 1);
        assert!(render_decisions(&decisions_json(&store, Some("/nonexistent/other.md"))).contains("No decisions"));
    }

    #[test]
    fn mcp_decisions_say_only_the_site_of_a_cited_capture() {
        let mut v = json!({"decisions": [{"sources": ["https://bank.test/account?id=7", "https://typed.test/x"],
            "citations": [{"source_id": "src_0000000000000000", "quote": "the proposer's words", "url": "https://bank.test/account?id=7", "title": "Account 1234"}]}]});
        hide_captured_pages(&mut v);
        let shown = v.to_string();
        assert!(!shown.contains("Account 1234") && !shown.contains("id=7"), "{shown}");
        assert_eq!(v["decisions"][0]["citations"][0]["url"], "https://bank.test");
        assert_eq!(v["decisions"][0]["citations"][0]["quote"], "the proposer's words");
        assert_eq!(v["decisions"][0]["sources"], json!(["https://bank.test", "https://typed.test/x"]));
    }

    #[test]
    fn mcp_propose_and_decisions_tools_exist() {
        let defs = tool_defs();
        let names: Vec<&str> = defs.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"propose_edit") && names.contains(&"list_decisions"));
        // a missing argument is a tool error, not a crash
        let r = mcp_handle(&json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "propose_edit", "arguments": {}}})).unwrap();
        assert_eq!(r["result"]["isError"], true);
    }

    #[test]
    fn sources_are_listed_with_their_statuses_while_amark_is_closed() {
        let d = tempfile::tempdir().unwrap();
        let store = sources::Store::at(d.path());
        let page = store
            .add(sources::NewCapture { url: "https://example.org/notes".into(), final_url: "https://example.org/notes".into(), title: "Release notes".into(), site: "https://example.org".into(), captured_by: sources::CapturedBy::Agent, text: "Version 1.0 shipped in March 2019.".into(), screenshot: None, viewport: None })
            .unwrap();
        let cite = |label: &str, id: &str, q: &str| format!("[^{label}]: [Notes](https://example.org/notes), accessed 2026-12-02: \u{201C}{q}\u{201D} <!-- amark-cite {{\"source\":\"{id}\"}} -->\n");
        let md = format!("Text.\n\n{}{}{}", cite("amark-00000001", &page.id, "shipped in March 2019."), cite("amark-00000002", &page.id, "shipped in April 2019."), cite("amark-00000003", "src_0000000000000000", "anything at all here"));
        let v = sources_json(&store, "/x/doc.md", &md, None);
        assert_eq!(v["schema"], "amark.sources/1");
        let states: Vec<&str> = v["citations"].as_array().unwrap().iter().map(|c| c["status"].as_str().unwrap()).collect();
        assert_eq!(states, ["verified", "missing", "unknown"]);
        let text = render_sources(&v);
        assert!(text.contains("VERIFIED  [^amark-00000001]  Notes") && text.contains("MISSING") && text.contains("not captured on this machine") && !text.contains("checked now"), "{text}");
        let checks = vec![json!({"status": "gone", "detail": "HTTP 404", "new_source_id": null}); 3];
        assert!(render_sources(&sources_json(&store, "/x/doc.md", &md, Some(&checks))).contains("checked now: gone (HTTP 404)"));
        assert!(render_sources(&sources_json(&store, "/x/doc.md", "no footnotes", None)).contains("no citations"));
        assert_eq!(run_command("sources", &[]).err().unwrap().code, EXIT_USAGE);
        assert!(readme(false).contains("amark sources <file> [--check] [--json]"));
    }

    #[test]
    fn the_new_commands_parse() {
        assert!(parse_opts_for("propose", &v(&["a.md", "--reason", "r", "--from", "x", "--resubmit"])).unwrap().flags.contains_key("resubmit"));
        assert!(parse_opts_for("check", &v(&["--staged"])).unwrap().flags.contains_key("staged"));
        assert_eq!(run_command("propose", &v(&["a.md"])).err().unwrap().code, EXIT_USAGE);
    }

    #[test]
    fn mcp_initialize_list_and_errors() {
        let r = mcp_handle(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})).unwrap();
        assert_eq!(r["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(r["result"]["serverInfo"]["name"], "amark");
        let r = mcp_handle(&json!({"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "1999"}})).unwrap();
        assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
        assert!(mcp_handle(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).is_none());
        let r = mcp_handle(&json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"})).unwrap();
        let names: Vec<&str> = r["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, vec!["documents", "review", "versions", "show", "diff", "propose_edit", "list_decisions", "open"]);
        let r = mcp_handle(&json!({"jsonrpc": "2.0", "id": 4, "method": "nope"})).unwrap();
        assert_eq!(r["error"]["code"], -32601);
        let r = mcp_handle(&json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "zzz"}})).unwrap();
        assert_eq!(r["error"]["code"], -32602);
    }

    #[test]
    fn every_command_of_the_table_is_dispatched_and_documented() {
        let (full, short, h) = (readme(false), readme(true), help());
        for c in COMMANDS {
            for text in [&full, &short] {
                assert!(text.contains(&format!("amark {}", signature(c))), "readme lacks {}", c.name);
            }
            assert!(h.contains(&format!("  {}", signature(c))), "help lacks {}", c.name);
            // the usage line and the accepted options agree, both ways
            for f in c.value_flags.iter().chain(c.bool_flags) {
                assert!(c.usage.contains(&format!("--{f}")), "{}: --{f} is accepted but not in the usage line", c.name);
            }
            for word in c.usage.split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '-')) {
                if let Some(f) = word.strip_prefix("--") {
                    assert!(c.value_flags.contains(&f) || c.bool_flags.contains(&f), "{}: --{f} is documented but not accepted", c.name);
                }
            }
            // `init`, `check`, `hook` and `mcp` are dispatched in `real_main`, the rest here
            if !["init", "check", "hook", "mcp"].contains(&c.name) {
                assert_eq!(run_command(c.name, &v(&["--help"])).err().map(|e| e.code), Some(EXIT_HELP), "{} is in the table but not dispatched", c.name);
            }
        }
        // prose may only name commands that exist: everything quoted as `amark <word> ...
        for text in [&full, &h] {
            for rest in text.split("`amark ").skip(1) {
                let word: String = rest.chars().take_while(char::is_ascii_lowercase).collect();
                assert!(command(&word).is_some(), "'amark {word}' is not a command");
            }
        }
    }

    #[test]
    fn the_readme_covers_the_mcp_tools_and_the_policy_commands() {
        let full = readme(false);
        for t in tool_defs().as_array().unwrap() {
            let name = t["name"].as_str().unwrap();
            assert!(full.contains(&format!("\n{name}\n")), "readme lacks the MCP tool {name}");
        }
        for word in ["propose", "decisions", "check", "init", "hook pre-tool", "comment", "audit", "--no-verify"] {
            assert!(full.contains(word), "{word}");
        }
        assert!(readme(true).len() < full.len() / 2);
        assert_eq!(first_sentence("Use it e.g. here. Then stop."), "Use it e.g. here.");
        let r = run_command("readme", &[]).unwrap();
        assert_eq!(r.plain, full);
        assert_eq!(run_command("readme", &v(&["x"])).err().unwrap().code, EXIT_USAGE);
    }

    #[test]
    fn cp_and_mv_need_two_paths() {
        for name in ["cp", "mv"] {
            assert_eq!(run_command(name, &v(&["a.md"])).err().unwrap().code, EXIT_USAGE);
            assert_eq!(run_command(name, &v(&["a.md", "b.md", "c.md"])).err().unwrap().code, EXIT_USAGE);
            assert!(parse_opts_for(name, &v(&["a.md", "b.md", "--force"])).unwrap().flags.contains_key("force"));
        }
    }

    #[test]
    fn a_transfer_saves_in_the_app_first_follows_after_and_asks_before_touching_protected_files() {
        use std::cell::RefCell;
        let (d, root, store) = proj();
        store.ensure_first_sight(&root.join("CLAUDE.md"));
        let home = history::Home { store, db: d.path().join("none.db") };
        std::fs::write(root.join("a.md"), "a\n").unwrap();
        let log: RefCell<Vec<String>> = RefCell::new(vec![]);
        let app = |cmd: &str, a: Value| -> Result<Value, CliError> {
            log.borrow_mut().push(format!("{cmd} {} {}", a["operation"].as_str().unwrap(), a["from"].as_str().unwrap().ends_with(".md")));
            Ok(Value::Null)
        };
        let yes = |_: &[String], _: &str| true;
        let no = |_: &[String], _: &str| false;
        let io = TransferIo { app_up: true, app: &app, interactive: false, confirm: &yes };
        let o = transfer(history::Op::Move, &root.join("a.md"), &root.join("b.md"), false, &home, &io).unwrap();
        assert!(o.plain.starts_with("Moved "), "{}", o.plain);
        assert_eq!(o.json["schema"], "amark.transfer/1");
        assert_eq!(*log.borrow(), ["prepare_transfer move true", "transferred move true"]);

        // protected: not without a terminal, not without a yes; nothing happens either way
        log.borrow_mut().clear();
        let e = transfer(history::Op::Move, &root.join("CLAUDE.md"), &root.join("x.md"), false, &home, &io).err().unwrap();
        assert!(e.msg.contains("interactively") && e.msg.contains("amark propose"), "{}", e.msg);
        let io = TransferIo { app_up: false, app: &app, interactive: true, confirm: &no };
        let e = transfer(history::Op::Move, &root.join("CLAUDE.md"), &root.join("x.md"), false, &home, &io).err().unwrap();
        assert_eq!(e.msg, "Nothing was changed.");
        assert!(root.join("CLAUDE.md").exists() && !root.join("x.md").exists());
        let io = TransferIo { app_up: false, app: &app, interactive: true, confirm: &yes };
        transfer(history::Op::Move, &root.join("CLAUDE.md"), &root.join("x.md"), false, &home, &io).unwrap();
        assert!(!root.join("CLAUDE.md").exists() && root.join("x.md").exists());

        // the app refusing to save stops everything
        let refuses = |_: &str, _: Value| -> Result<Value, CliError> { Err(fail("unsaved text")) };
        let io = TransferIo { app_up: true, app: &refuses, interactive: false, confirm: &yes };
        assert_eq!(transfer(history::Op::Move, &root.join("b.md"), &root.join("c.md"), false, &home, &io).err().unwrap().msg, "unsaved text");
        assert!(root.join("b.md").exists());
    }
}
