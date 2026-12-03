//! Finding the external tools AMark shells out to: `claude`, `gemini`, `pandoc`, `typst`, `git`.
//!
//! A GUI app started from Finder has a minimal `PATH` (`/usr/bin:/bin:...`), so a plain lookup
//! misses everything the user installed. Order of the search for a tool:
//!
//! 1. the explicit override from Settings > Tools (pref `tool_paths.<name>`),
//! 2. the environment variable (`AMARK_<NAME>`, for claude also `AMARK_CLAUDE_BIN`),
//! 3. this process's own `PATH` (when launched from a terminal it already is the right one),
//! 4. the user's login-shell `PATH` (`$SHELL -l -c 'printf %s "$PATH"'`, run once, cached),
//! 5. well-known folders: Homebrew, `~/.local/bin`, `~/.cargo/bin`, `~/.bun/bin`, mise / asdf
//!    shims and installs, volta, nix, `/usr/bin`.
//!
//! Children we spawn (claude above all, which in turn runs node, git, rg...) get the merged
//! login-shell `PATH` in their environment, see `child_path`.

use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use crate::sync::RwLockExt;
use std::time::Duration;

pub const KNOWN: [&str; 6] = ["claude", "codex", "gemini", "pandoc", "typst", "git"];
pub const PREF_KEY: &str = "tool_paths";

// ---- overrides from the preferences ----

fn overrides() -> &'static RwLock<HashMap<String, String>> {
    static O: OnceLock<RwLock<HashMap<String, String>>> = OnceLock::new();
    O.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Reads `tool_paths` from the preferences object. Called at start and after every prefs change.
pub fn apply_prefs(prefs: &Value) {
    let mut map = HashMap::new();
    if let Some(o) = prefs.get(PREF_KEY).and_then(Value::as_object) {
        for (k, v) in o {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                map.insert(k.clone(), s.to_owned());
            }
        }
    }
    *overrides().write_safe() = map;
}

fn override_for(name: &str) -> Option<String> {
    overrides().read_safe().get(name).cloned()
}

// ---- directories ----

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// The login-shell PATH, resolved once. The first caller pays (at most `LOGIN_TIMEOUT`); `warm_up`
/// does it in the background at startup so nobody normally waits.
pub fn login_path() -> &'static [PathBuf] {
    static P: OnceLock<Vec<PathBuf>> = OnceLock::new();
    P.get_or_init(|| probe_login_path(Duration::from_secs(4)).unwrap_or_default())
}

pub fn warm_up() {
    std::thread::spawn(|| {
        login_path();
    });
}

const START: &str = "__AMARK_PATH_START__";
const END: &str = "__AMARK_PATH_END__";

/// Extracts the PATH from the shell's output (a login shell may print a banner before it).
pub fn extract_marked(out: &str) -> Option<&str> {
    let a = out.find(START)? + START.len();
    let b = out[a..].find(END)? + a;
    Some(&out[a..b])
}

fn probe_login_path(timeout: Duration) -> Option<Vec<PathBuf>> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let shell = std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| ["/bin/zsh", "/bin/bash", "/bin/sh"].iter().map(PathBuf::from).find(|p| p.is_file()))?;
    let mut child = Command::new(&shell)
        .args(["-l", "-c", &format!("printf '%s%s%s' '{START}' \"$PATH\" '{END}'")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stdout.read_to_string(&mut s);
        s
    });
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(15)),
            _ => {
                // SAFETY: killing the process group we created above.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let out = reader.join().ok()?;
    let p = extract_marked(&out)?;
    Some(std::env::split_paths(p).filter(|d| !d.as_os_str().is_empty()).collect())
}

fn is_dir_entry_dir(p: &Path) -> bool {
    p.is_dir()
}

/// Well-known install folders (existing ones only is not required: a missing one costs one stat).
pub fn well_known_dirs(home: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".cargo/bin"),
        home.join(".bun/bin"),
        home.join(".claude/local"),
        home.join(".volta/bin"),
        home.join(".npm-global/bin"),
        home.join(".nix-profile/bin"),
        home.join(".local/share/mise/shims"),
        home.join(".asdf/shims"),
        PathBuf::from("/opt/local/bin"),
    ];
    // mise installs: <installs>/<tool>/<version|latest>[/bin]
    let installs = home.join(".local/share/mise/installs");
    if let Ok(rd) = std::fs::read_dir(&installs) {
        for tool in rd.flatten() {
            let tp = tool.path();
            if !is_dir_entry_dir(&tp) {
                continue;
            }
            for sub in ["latest", "latest/bin"] {
                v.push(tp.join(sub));
            }
            // Archives unpack into one more folder (`latest/typst-aarch64-apple-darwin/typst`, `.../gh_2.1/bin`).
            if let Ok(inner) = std::fs::read_dir(tp.join("latest")) {
                for d in inner.flatten().map(|e| e.path()).filter(|p| p.is_dir()).take(4) {
                    v.push(d.join("bin"));
                    v.push(d);
                }
            }
            // newest few versions: directory names sorted descending
            if let Ok(vs) = std::fs::read_dir(&tp) {
                let mut names: Vec<PathBuf> = vs.flatten().map(|e| e.path()).filter(|p| p.file_name().is_some_and(|n| n != "latest")).collect();
                names.sort();
                for p in names.into_iter().rev().take(2) {
                    v.push(p.join("bin"));
                    v.push(p);
                }
            }
        }
    }
    // asdf installs: ~/.asdf/installs/<tool>/<version>/bin
    if let Ok(rd) = std::fs::read_dir(home.join(".asdf/installs")) {
        for tool in rd.flatten() {
            if let Ok(vs) = std::fs::read_dir(tool.path()) {
                for ver in vs.flatten().take(3) {
                    v.push(ver.path().join("bin"));
                }
            }
        }
    }
    v.push(PathBuf::from("/usr/bin"));
    v
}

fn process_path() -> Vec<PathBuf> {
    std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default()
}

fn dedup(v: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    v.into_iter().filter(|p| !p.as_os_str().is_empty() && seen.insert(p.clone())).collect()
}

/// Every directory searched after the override and the env var, in order.
pub fn search_dirs() -> Vec<PathBuf> {
    let mut v = process_path();
    v.extend(login_path().iter().cloned());
    v.extend(well_known_dirs(&home_dir()));
    dedup(v)
}

/// PATH for a spawned child: the tool's own folder first (a `node` shim next to it resolves), then
/// the login-shell PATH, this process's PATH and the well-known folders.
pub fn child_path(bin: Option<&Path>) -> OsString {
    let mut v: Vec<PathBuf> = Vec::new();
    if let Some(d) = bin.and_then(Path::parent) {
        v.push(d.to_path_buf());
    }
    v.extend(login_path().iter().cloned());
    v.extend(process_path());
    v.extend(well_known_dirs(&home_dir()));
    std::env::join_paths(dedup(v)).unwrap_or_default()
}

// ---- lookup ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Override,
    Env,
    Path,
    Login,
    Known,
}

#[derive(Debug, Clone)]
pub struct Candidate {
    pub path: PathBuf,
    pub source: Source,
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.metadata().map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

fn env_names(name: &str) -> Vec<String> {
    let up = name.to_uppercase();
    vec![format!("AMARK_{up}"), format!("AMARK_{up}_BIN")]
}

/// `/usr/bin/git` on a Mac without the command line tools is a stub that pops up an install
/// dialog when run. Only count it when `xcode-select -p` succeeds.
fn usr_bin_stub_is_real() -> bool {
    static OK: OnceLock<bool> = OnceLock::new();
    *OK.get_or_init(|| {
        std::process::Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    })
}

fn is_stub(p: &Path) -> bool {
    p == Path::new("/usr/bin/git") && !usr_bin_stub_is_real()
}

/// All places `name` could be, best first.
pub fn candidates(name: &str) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    if let Some(p) = override_for(name) {
        let p = PathBuf::from(p);
        if is_executable(&p) {
            out.push(Candidate { path: p, source: Source::Override });
        }
    }
    for var in env_names(name) {
        if let Some(p) = std::env::var_os(var).map(PathBuf::from) {
            if is_executable(&p) {
                out.push(Candidate { path: p, source: Source::Env });
            }
        }
    }
    let proc: HashSet<PathBuf> = process_path().into_iter().collect();
    let login: HashSet<PathBuf> = login_path().iter().cloned().collect();
    for d in search_dirs() {
        let p = d.join(name);
        if is_executable(&p) && !is_stub(&p) {
            let source = if proc.contains(&d) {
                Source::Path
            } else if login.contains(&d) {
                Source::Login
            } else {
                Source::Known
            };
            out.push(Candidate { path: p, source });
        }
    }
    out
}

/// The best candidate (not checked by running it).
pub fn find(name: &str) -> Option<PathBuf> {
    candidates(name).into_iter().next().map(|c| c.path)
}

/// `--version` of a binary, first line, 5 s timeout.
pub async fn version_of(path: &Path) -> Option<String> {
    let mut cmd = tokio::process::Command::new(path);
    cmd.arg("--version").env("PATH", child_path(Some(path))).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).lines().next().map(|l| l.trim().to_owned()).filter(|l| !l.is_empty())
}

/// First candidate that actually runs: an inactive version-manager shim is found but fails, and
/// the search then continues with the next place.
pub async fn find_working(name: &str) -> Option<(Candidate, String)> {
    for c in candidates(name) {
        if let Some(v) = version_of(&c.path).await {
            return Some((c, v));
        }
    }
    None
}

// ---- status for Settings ----

#[derive(Debug, Serialize, Clone)]
pub struct ToolInfo {
    pub name: String,
    pub path: Option<String>,
    pub source: Option<Source>,
    pub version: Option<String>,
    /// The override currently stored in the preferences (may point nowhere).
    #[serde(rename = "override")]
    pub override_path: Option<String>,
    /// Why the override is not used, when it is not.
    pub override_problem: Option<String>,
}

pub async fn status_of(name: &str) -> ToolInfo {
    let ov = override_for(name);
    let problem = ov.as_ref().and_then(|p| {
        let pb = PathBuf::from(p);
        if !pb.exists() {
            Some("File not found.".to_owned())
        } else if !is_executable(&pb) {
            Some("Not an executable file.".to_owned())
        } else {
            None
        }
    });
    let found = find_working(name).await;
    ToolInfo {
        name: name.to_owned(),
        path: found.as_ref().map(|(c, _)| c.path.display().to_string()),
        source: found.as_ref().map(|(c, _)| c.source),
        version: found.map(|(_, v)| v),
        override_path: ov,
        override_problem: problem,
    }
}

#[tauri::command]
pub async fn tools_status() -> Vec<ToolInfo> {
    let mut out = Vec::new();
    for n in KNOWN {
        out.push(status_of(n).await);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn exe(dir: &Path, name: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, "#!/bin/sh\necho tool 1.0\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[test]
    fn extracts_path_between_markers() {
        assert_eq!(extract_marked(&format!("motd\n{START}/a:/b{END}trailing")), Some("/a:/b"));
        assert_eq!(extract_marked("nothing"), None);
        assert_eq!(extract_marked(&format!("{START}/a")), None);
    }

    #[test]
    fn login_probe_with_a_fake_shell_output() {
        // The real probe runs $SHELL; here only that it returns something sensible for this machine.
        let p = probe_login_path(Duration::from_secs(10));
        assert!(p.is_some_and(|v| !v.is_empty()));
    }

    #[test]
    fn override_beats_env_and_dirs() {
        let d = tempfile::tempdir().unwrap();
        let mine = exe(d.path(), "zzfake-tool-a");
        apply_prefs(&serde_json::json!({"tool_paths": {"zzfake-tool-a": mine.display().to_string()}}));
        let c = candidates("zzfake-tool-a").into_iter().next().unwrap();
        assert_eq!(c.source, Source::Override);
        assert_eq!(c.path, mine);
        // A bad override is ignored (and reported by `status_of`), not an error.
        apply_prefs(&serde_json::json!({"tool_paths": {"zzfake-tool-a": "/nonexistent/x"}}));
        assert!(find("zzfake-tool-a").is_none());
        apply_prefs(&serde_json::json!({}));
    }

    #[test]
    fn env_var_names_cover_the_legacy_ones() {
        assert_eq!(env_names("claude"), vec!["AMARK_CLAUDE", "AMARK_CLAUDE_BIN"]);
        assert_eq!(env_names("pandoc")[0], "AMARK_PANDOC");
    }

    #[test]
    fn well_known_dirs_include_the_usual_suspects() {
        let h = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(h.path().join(".local/share/mise/installs/foo/1.2.3/bin")).unwrap();
        let v = well_known_dirs(h.path());
        for want in [
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            h.path().join(".local/bin"),
            h.path().join(".cargo/bin"),
            h.path().join(".bun/bin"),
            h.path().join(".local/share/mise/shims"),
            h.path().join(".local/share/mise/installs/foo/latest"),
            h.path().join(".local/share/mise/installs/foo/1.2.3/bin"),
            PathBuf::from("/usr/bin"),
        ] {
            assert!(v.contains(&want), "missing {}", want.display());
        }
    }

    #[test]
    fn child_path_puts_the_tool_folder_first_without_duplicates() {
        let p = child_path(Some(Path::new("/some/where/bin/claude")));
        let dirs: Vec<PathBuf> = std::env::split_paths(&p).collect();
        assert_eq!(dirs[0], PathBuf::from("/some/where/bin"));
        let set: HashSet<_> = dirs.iter().collect();
        assert_eq!(set.len(), dirs.len());
    }
}
