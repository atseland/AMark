//! The read boundary of an ACP agent's process (macOS). The protocol lets an agent ask the client
//! for files (`fs/*`), but nothing makes it: Gemini CLI reads and searches the disk itself, and so
//! does every shell command. So the whole process tree runs in a Seatbelt sandbox that allows
//! everything except AMark's own data. The kernel judges the file reached, not its spelling.

use std::path::{Path, PathBuf};

/// The system's sandbox launcher.
pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

fn quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// `s` as a literal inside a Seatbelt regular expression (`#"..."`).
fn regex_literal(s: &str) -> String {
    s.chars().flat_map(|c| if c.is_ascii_alphanumeric() || "/_- ".contains(c) { vec![c] } else { vec!['\\', c] }).collect()
}

/// What the agent's process tree may not do, whatever it is told.
#[derive(Debug, Clone, Default)]
pub struct Limits {
    /// Files or folders it can neither read nor write (`private_data::places`).
    pub private: Vec<PathBuf>,
    /// Folders inside `private` it may read after all, and still not write: the chat's own copy
    /// of the records a pre-commit `amark check` needs (`guard::store::VIEW_ENV`).
    pub readable: Vec<PathBuf>,
    /// Files or folders it may read and not write: the rules AMark starts it with.
    pub unwritable: Vec<PathBuf>,
}

/// Each path as given and as the system resolves it, as `(subpath "...")` filters.
fn subpaths(places: &[PathBuf]) -> Vec<String> {
    let mut paths: Vec<String> = Vec::new();
    for p in places.iter().cloned().chain(places.iter().map(|p| crate::fsutil::canonical_path(p))) {
        let p = p.display().to_string();
        if p.starts_with('/') && !paths.contains(&p) {
            paths.push(p);
        }
    }
    paths.iter().map(|p| format!("(subpath {})", quoted(p))).collect()
}

/// A profile that denies reading and writing `limits.private` and the token folders
/// (`amark-<pid>`) of every app run in `temp`, with the exceptions `limits` names. Seatbelt lets
/// the last rule that matches decide, so the exceptions come after the denial.
pub fn profile(limits: &Limits, temp: &Path) -> String {
    let mut rules = subpaths(&limits.private);
    for t in [temp.to_path_buf(), crate::fsutil::canonical_path(temp)] {
        let t = regex_literal(t.display().to_string().trim_end_matches('/'));
        let rule = format!("(regex #\"^{t}/amark-[0-9]+(/|$)\")");
        if !rules.contains(&rule) {
            rules.push(rule);
        }
    }
    let mut out = format!("(version 1)\n(allow default)\n(deny file-read* file-write*\n  {})\n", rules.join("\n  "));
    let readable = subpaths(&limits.readable);
    if !readable.is_empty() {
        out.push_str(&format!("(allow file-read*\n  {})\n", readable.join("\n  ")));
    }
    let unwritable = subpaths(&limits.unwritable);
    if !unwritable.is_empty() {
        out.push_str(&format!("(deny file-write*\n  {})\n", unwritable.join("\n  ")));
    }
    out
}

/// The command of an agent process in `cwd` held to `limits`. Add the arguments.
pub fn command(bin: &Path, cwd: &Path, limits: &Limits) -> tokio::process::Command {
    let mut cmd = crate::agent::provider::child::command(Path::new(SANDBOX_EXEC), cwd);
    // `command` put the launcher's folder first; it is the agent's that has to be.
    cmd.env("PATH", crate::tools::child_path(Some(bin)));
    cmd.arg("-p").arg(profile(limits, &std::env::temp_dir())).arg(bin);
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sandboxed_process_cannot_reach_private_places_by_any_spelling() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let private = root.join("Private \"data\" (x)");
        let temp = root.join("tmp");
        for dir in [&private, &temp.join("amark-123"), &temp.join("amark-notes"), &root.join("work")] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("f.txt"), "text").unwrap();
        }
        std::os::unix::fs::symlink(private.join("f.txt"), root.join("work/link.txt")).unwrap();
        let rules = root.join("rules");
        // The chat's own copy of the approval records, another chat's, the shared store, and
        // another agent's own folder with its sign-in (review fixes M8, R2 and R3).
        let (view, other_view, codex) = (private.join("policy/views/aa/approvals"), private.join("policy/views/bb/approvals"), root.join("home/.codex"));
        for dir in [&view, &other_view, &private.join("policy/approvals"), &private.join("policy/removals"), &private.join("policy/last-valid"), &private.join("policy/proposals"), &rules, &codex] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("f.txt"), "text").unwrap();
        }
        std::fs::write(root.join("home/.claude.json"), "text").unwrap();
        std::os::unix::fs::symlink(codex.join("f.txt"), root.join("work/auth-link.json")).unwrap();
        std::fs::hard_link(private.join("f.txt"), root.join("work/made-before.txt")).unwrap();
        let limits = Limits { private: vec![private.clone(), codex.clone(), root.join("home/.claude.json")], readable: vec![private.join("policy/views/aa")], unwritable: vec![rules.clone()] };
        let profile = profile(&limits, &temp);
        let run = |program: &str, path: &Path| {
            std::process::Command::new(SANDBOX_EXEC).args(["-p", &profile, program]).arg(path).output().unwrap()
        };
        for path in [
            private.join("f.txt"),
            root.join("work/link.txt"),
            temp.join("amark-123/f.txt"),
            codex.join("f.txt"),
            root.join("work/auth-link.json"),
            root.join("home/.claude.json"),
            private.join("policy/approvals/f.txt"),
            private.join("policy/removals/f.txt"),
            private.join("policy/last-valid/f.txt"),
            other_view.join("f.txt"),
        ] {
            let out = run("/bin/cat", &path);
            assert!(!out.status.success() && out.stdout.is_empty(), "{path:?} was read");
        }
        for path in [temp.join("amark-notes/f.txt"), root.join("work/f.txt")] {
            let out = run("/bin/cat", &path);
            assert!(out.status.success(), "{path:?}: {}", String::from_utf8_lossy(&out.stderr));
        }
        assert!(!run("/bin/rm", &private.join("f.txt")).status.success());
        assert!(private.join("f.txt").exists());
        // Other spellings of the same folder: the kernel judges the file.
        let shouted = PathBuf::from(private.display().to_string().to_uppercase());
        for path in [shouted.join("F.TXT"), Path::new("/System/Volumes/Data").join(private.strip_prefix("/").unwrap()).join("f.txt"), private.join("policy/proposals/f.txt")] {
            if path.exists() {
                let out = run("/bin/cat", &path);
                assert!(!out.status.success() && out.stdout.is_empty(), "{path:?} was read");
            }
        }
        // No new name for a private file can be made from inside.
        let link = std::process::Command::new(SANDBOX_EXEC).args(["-p", &profile, "/bin/ln"]).arg(private.join("f.txt")).arg(root.join("work/hard.txt")).output().unwrap();
        assert!(!link.status.success() && !root.join("work/hard.txt").exists(), "a hard link to a private file was made");
        // Known limit: a second name the file got before the agent started is another path.
        assert!(run("/bin/cat", &root.join("work/made-before.txt")).status.success());
        // The chat's copy of the approval records is readable and not writable; so are the rules
        // AMark starts the agent with. Listing the folder of all views is not possible.
        assert!(!std::process::Command::new(SANDBOX_EXEC).args(["-p", &profile, "/bin/ls"]).arg(private.join("policy/views")).output().unwrap().status.success());
        for path in [view.join("f.txt"), rules.join("f.txt")] {
            assert!(run("/bin/cat", &path).status.success(), "{path:?} is not readable");
            assert!(!run("/bin/rm", &path).status.success() && path.exists(), "{path:?} was removed");
            let write = std::process::Command::new(SANDBOX_EXEC).args(["-p", &profile, "/bin/sh", "-c", "echo x >> \"$0\""]).arg(&path).output().unwrap();
            assert!(!write.status.success() && std::fs::read_to_string(&path).unwrap() == "text", "{path:?} was written");
        }
    }
}
