//! Diagnostics: a small rotating log file in app data (`logs/amark.log`, 1 MiB, three old files
//! kept), a panic hook that records panics there, and the "Copy Diagnostics" report.
//!
//! What goes in: errors and warnings from AMark's own machinery (threads that stopped, recovered
//! locks, migrations, watcher failures) with file names at most. Never document text, prompts,
//! tokens or credentials: callers pass short messages, and [`redact`] also masks long
//! token-like strings and the home folder.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_BYTES: u64 = 1024 * 1024;
const KEEP: usize = 3;
const MAX_LINE: usize = 600;

struct Log {
    dir: PathBuf,
}

static LOG: OnceLock<Mutex<Log>> = OnceLock::new();

/// Starts writing to `<data_dir>/logs/`. Before this (and in tests) messages only go to stderr.
pub fn init(data_dir: &Path) {
    let dir = data_dir.join("logs");
    if std::fs::create_dir_all(&dir).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        let _ = LOG.set(Mutex::new(Log { dir }));
    }
    install_panic_hook();
    info(&format!("AMark {} started (pid {})", env!("CARGO_PKG_VERSION"), std::process::id()));
}

pub fn log_dir() -> Option<PathBuf> {
    LOG.get().map(|l| l.lock().unwrap_or_else(|e| e.into_inner()).dir.clone())
}

pub fn info(msg: &str) {
    write("INFO", msg);
}
pub fn warn(msg: &str) {
    write("WARN", msg);
}
pub fn error(msg: &str) {
    write("ERROR", msg);
}

/// Masks the home folder and anything that looks like a token or key.
pub fn redact(msg: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    // Tokens are hex / base64url runs; a path is not one (`/` and spaces break the run).
    let re = RE.get_or_init(|| regex::Regex::new(r"(?i)(bearer\s+)?[A-Za-z0-9_\-+=]{32,}").expect("static regex"));
    let mut out = msg.to_owned();
    if let Some(home) = std::env::var_os("HOME").map(|h| h.to_string_lossy().into_owned()).filter(|h| h.len() > 1) {
        out = out.replace(&home, "~");
    }
    re.replace_all(&out, "<redacted>").into_owned()
}

fn write(level: &str, msg: &str) {
    let mut line = redact(msg).replace(['\n', '\r'], " ");
    if line.len() > MAX_LINE {
        let mut cut = MAX_LINE;
        while !line.is_char_boundary(cut) {
            cut -= 1;
        }
        line.truncate(cut);
        line.push('…');
    }
    let thread = std::thread::current().name().unwrap_or("-").to_owned();
    let entry = format!("{} {level} [{thread}] {line}\n", crate::db::now());
    if cfg!(debug_assertions) || LOG.get().is_none() {
        eprint!("[amark] {entry}");
    }
    let Some(log) = LOG.get() else { return };
    let g = log.lock().unwrap_or_else(|e| e.into_inner());
    let file = g.dir.join("amark.log");
    if std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0) + entry.len() as u64 > MAX_BYTES {
        rotate(&g.dir);
    }
    if let Ok(mut f) = open_private(&file) {
        let _ = f.write_all(entry.as_bytes());
    }
}

fn open_private(p: &Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(p)
}

fn rotate(dir: &Path) {
    let name = |i: usize| if i == 0 { dir.join("amark.log") } else { dir.join(format!("amark.log.{i}")) };
    let _ = std::fs::remove_file(name(KEEP));
    for i in (0..KEEP).rev() {
        let _ = std::fs::rename(name(i), name(i + 1));
    }
}

fn install_panic_hook() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let default = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let what = info
                .payload()
                .downcast_ref::<&str>()
                .map(|s| (*s).to_owned())
                .or_else(|| info.payload().downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "(no message)".into());
            let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
            error(&format!("panic at {at}: {what}"));
            default(info);
        }));
    });
}

/// The last `max_lines` lines of the current (and, if needed, the previous) log file.
pub fn tail(max_lines: usize) -> Vec<String> {
    let Some(dir) = log_dir() else { return Vec::new() };
    let mut lines: Vec<String> = Vec::new();
    for name in ["amark.log", "amark.log.1"] {
        let text = std::fs::read_to_string(dir.join(name)).unwrap_or_default();
        let mut l: Vec<String> = text.lines().map(str::to_owned).collect();
        l.append(&mut lines);
        lines = l;
        if lines.len() >= max_lines {
            break;
        }
    }
    let skip = lines.len().saturating_sub(max_lines);
    lines.split_off(skip)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_and_home() {
        let home = std::env::var("HOME").unwrap_or_default();
        let msg = format!("Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD at {home}/x.md");
        let r = redact(&msg);
        assert!(!r.contains("abcdefghijklmnopqrstuvwxyz"), "{r}");
        if home.len() > 1 {
            assert!(r.contains("~/x.md"), "{r}");
        }
        assert_eq!(redact("short words stay"), "short words stay");
        let p = "/Users/someone/Library/Application Support/com.atseland.amark/logs";
        assert_eq!(redact(p), p, "a long path is not a token");
    }

    #[test]
    fn rotation_keeps_three_files() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..5 {
            std::fs::write(d.path().join("amark.log"), format!("gen {i}")).unwrap();
            rotate(d.path());
        }
        let mut names: Vec<String> = std::fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["amark.log.1", "amark.log.2", "amark.log.3"]);
        assert_eq!(std::fs::read_to_string(d.path().join("amark.log.1")).unwrap(), "gen 4");
    }
}
