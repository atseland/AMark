//! Downloads from the browser panel: safe, never-overwriting file names in `~/Downloads`, the
//! macOS quarantine mark, and whether a download needs the user first. The native side
//! (`delegates.rs`) asks these; nothing here opens or runs a downloaded file.

use crate::mcp::policy::{nav_decision, Autonomy, NavDecision};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::Url;

/// Longest file name (bytes) a download gets, leaving room for the ` (n)` suffix.
const MAX_NAME_BYTES: usize = 200;
/// Downloads that may run or wait at the same time.
pub const MAX_ACTIVE: usize = 20;

/// Turns the server's suggested name into a plain, visible file name without any path in it.
pub fn sanitize_filename(suggested: &str) -> String {
    let base = suggested.rsplit(['/', '\\']).next().unwrap_or("");
    let mut s: String = base
        .chars()
        .filter(|c| !c.is_control() && !is_invisible_format(*c))
        .map(|c| if c == ':' { '_' } else { c })
        .collect();
    // No hidden files, no "." / "..", no trailing dots or spaces.
    s = s.trim().trim_start_matches('.').trim_end_matches(['.', ' ']).trim().to_owned();
    if s.is_empty() {
        return "download".into();
    }
    if s.len() <= MAX_NAME_BYTES {
        return s;
    }
    let (stem, ext) = split_ext(&s);
    let ext = if ext.len() > 20 { "" } else { ext };
    let mut keep = MAX_NAME_BYTES - ext.len();
    keep = keep.min(stem.len());
    while !stem.is_char_boundary(keep) {
        keep -= 1;
    }
    format!("{}{ext}", &stem[..keep])
}

/// Characters that change how a name reads without being visible (bidi overrides, zero width).
fn is_invisible_format(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
}

/// `("report", ".tar.gz")`, `("a", ".txt")`, `("README", "")`.
fn split_ext(name: &str) -> (&str, &str) {
    let Some(dot) = name.rfind('.').filter(|i| *i > 0) else { return (name, "") };
    let (stem, ext) = name.split_at(dot);
    if let Some(inner) = stem.rfind('.').filter(|i| *i > 0) {
        if stem[inner..].eq_ignore_ascii_case(".tar") {
            return name.split_at(inner);
        }
    }
    (stem, ext)
}

/// A path in `dir` for `name` that no file has and no running download has reserved:
/// `name`, `name (1)`, `name (2)`, ... Symlinks count as taken, even dangling ones.
pub fn unique_path(dir: &Path, name: &str, reserved: &HashSet<PathBuf>) -> Option<PathBuf> {
    let (stem, ext) = split_ext(name);
    (0..10_000)
        .map(|n| if n == 0 { dir.join(name) } else { dir.join(format!("{stem} ({n}){ext}")) })
        .find(|p| p.symlink_metadata().is_err() && !reserved.contains(p))
}

/// What the browser knows about a download that is about to start.
#[derive(Debug)]
pub struct Origin<'a> {
    /// The tab was driven by the agent and the user has not touched it since.
    pub agent_driven: bool,
    /// The URL of the agent navigation that was allowed last on this tab.
    pub approved_nav: Option<&'a str>,
    /// The URL first requested, and the one that answered (after redirects).
    pub requested: Option<&'a Url>,
    pub responded: Option<&'a Url>,
}

/// A download the agent caused counts as a navigation for the autonomy policy: it starts by itself
/// only where the agent could have navigated by itself, or when it is exactly the address the user
/// just allowed the agent to open. Downloads the user starts are theirs.
pub fn decide(o: &Origin<'_>, autonomy: Autonomy, visited: &HashSet<String>) -> NavDecision {
    if !o.agent_driven || autonomy == Autonomy::Trusted {
        return NavDecision::Allow;
    }
    let urls: Vec<&Url> = [o.requested, o.responded].into_iter().flatten().collect();
    if urls.is_empty() {
        return NavDecision::Ask("the download has no address".into());
    }
    for u in urls {
        if o.approved_nav == Some(u.as_str()) {
            continue;
        }
        if let NavDecision::Ask(why) = nav_decision(autonomy, visited, u) {
            return NavDecision::Ask(why);
        }
    }
    NavDecision::Allow
}

/// Who sent a download, as the panel names it: the host (with its port, if not the usual one). A
/// `blob:` file was made by the page of the host inside its address; other schemes are named.
pub fn source_name(u: &Url) -> String {
    let web = |u: &Url| {
        u.host_str().map(|h| match u.port() {
            Some(p) => format!("{h}:{p}"),
            None => h.to_owned(),
        })
    };
    let inside = (u.scheme() == "blob").then(|| Url::parse(u.path()).ok()).flatten();
    web(inside.as_ref().unwrap_or(u)).unwrap_or_else(|| format!("{}:", u.scheme()))
}

/// Marks a downloaded file as coming from the internet, so macOS Gatekeeper checks it before it
/// can run. WebKit does not do this for apps that are not sandboxed.
#[cfg(target_os = "macos")]
pub fn quarantine(path: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    // flags;timestamp;agent name;event id
    let value = format!("0081;{now:x};AMark;");
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
    // SAFETY: both strings are NUL terminated and `value` outlives the call.
    let r = unsafe {
        libc::setxattr(c_path.as_ptr(), c"com.apple.quarantine".as_ptr(), value.as_ptr().cast(), value.len(), 0, libc::XATTR_NOFOLLOW)
    };
    if r == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "macos"))]
pub fn quarantine(_: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn a_download_names_its_sender() {
        assert_eq!(source_name(&u("http://127.0.0.1:49695/report.csv")), "127.0.0.1:49695");
        assert_eq!(source_name(&u("https://example.org/a")), "example.org");
        assert_eq!(source_name(&u("blob:https://example.org/6b1f")), "example.org");
        assert_eq!(source_name(&u("data:text/csv,a")), "data:");
        assert_eq!(source_name(&u("file:///tmp/a")), "file:");
    }

    #[test]
    fn names_are_plain_visible_files() {
        assert_eq!(sanitize_filename("report.pdf"), "report.pdf");
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("a\\b\\c.txt"), "c.txt");
        assert_eq!(sanitize_filename(".zshrc"), "zshrc");
        assert_eq!(sanitize_filename(".."), "download");
        assert_eq!(sanitize_filename("   "), "download");
        assert_eq!(sanitize_filename("x\u{202E}fdp.exe"), "xfdp.exe");
        assert_eq!(sanitize_filename("a:b\n\0c.txt "), "a_bc.txt");
        assert_eq!(sanitize_filename("trailing..."), "trailing");
        let long = format!("{}.tar.gz", "é".repeat(300));
        let s = sanitize_filename(&long);
        assert!(s.len() <= MAX_NAME_BYTES && s.ends_with(".tar.gz"), "{s}");
    }

    #[test]
    fn existing_and_reserved_names_get_a_number() {
        let d = tempfile::tempdir().unwrap();
        let none = HashSet::new();
        assert_eq!(unique_path(d.path(), "a.txt", &none).unwrap(), d.path().join("a.txt"));
        std::fs::write(d.path().join("a.txt"), "keep").unwrap();
        assert_eq!(unique_path(d.path(), "a.txt", &none).unwrap(), d.path().join("a (1).txt"));
        let reserved = HashSet::from([d.path().join("a (1).txt")]);
        assert_eq!(unique_path(d.path(), "a.txt", &reserved).unwrap(), d.path().join("a (2).txt"));
        std::os::unix::fs::symlink("/nowhere/at/all", d.path().join("b")).unwrap();
        assert_eq!(unique_path(d.path(), "b", &none).unwrap(), d.path().join("b (1)"), "a dangling link is not overwritten");
        std::fs::write(d.path().join("c.tar.gz"), "").unwrap();
        assert_eq!(unique_path(d.path(), "c.tar.gz", &none).unwrap(), d.path().join("c (1).tar.gz"));
    }

    #[test]
    fn user_downloads_pass_agent_downloads_follow_the_navigation_policy() {
        let visited = HashSet::from(["https://ok.test".to_owned()]);
        let ask = Autonomy::AskNewSites;
        let other = u("https://other.test/f.zip");
        let ok = u("https://ok.test/f.zip");
        let long = u(&format!("https://ok.test/f.zip?d={}", "x".repeat(100)));
        let blob = u("blob:https://ok.test/1234");
        let run = |agent: bool, approved: Option<&str>, req: &Url, resp: &Url, a: Autonomy| {
            decide(&Origin { agent_driven: agent, approved_nav: approved, requested: Some(req), responded: Some(resp) }, a, &visited)
        };
        assert_eq!(run(false, None, &other, &other, ask), NavDecision::Allow, "the user's own download");
        assert_eq!(run(true, None, &ok, &ok, ask), NavDecision::Allow);
        assert!(matches!(run(true, None, &other, &other, ask), NavDecision::Ask(_)));
        assert!(matches!(run(true, None, &ok, &other, ask), NavDecision::Ask(_)), "redirect to a new site");
        assert!(matches!(run(true, None, &long, &long, ask), NavDecision::Ask(_)));
        assert!(matches!(run(true, None, &blob, &blob, ask), NavDecision::Ask(_)));
        assert_eq!(run(true, Some(long.as_str()), &long, &long, ask), NavDecision::Allow, "the address the user just allowed");
        assert!(matches!(run(true, Some(long.as_str()), &long, &other, ask), NavDecision::Ask(_)));
        assert_eq!(run(true, None, &other, &other, Autonomy::Trusted), NavDecision::Allow);
        let nothing = Origin { agent_driven: true, approved_nav: None, requested: None, responded: None };
        assert!(matches!(decide(&nothing, ask, &visited), NavDecision::Ask(_)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn quarantine_mark_is_set() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x.sh");
        std::fs::write(&p, "echo").unwrap();
        quarantine(&p).unwrap();
        let out = std::process::Command::new("xattr").arg("-p").arg("com.apple.quarantine").arg(&p).output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("AMark"));
    }
}
