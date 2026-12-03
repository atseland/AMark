//! The few read-only git queries the guard needs (blob at HEAD, blob in the index, staged names).
//! `cat-file` and `diff --name-only` run no filters, textconv or hooks.
//!
//! These run in the app **before** the user has trusted a repository (the approved text of a
//! `propose` file is its `HEAD` blob), so the repository's own configuration must not be able to
//! start a program: see [`HARDENING`]. The one that matters most is the network: a repository
//! with a "promisor" remote makes `cat-file` fetch a missing object, and a fetch runs
//! `core.sshCommand` / a credential helper / a remote helper from the same config.

use std::path::Path;
use std::process::{Command, Stdio};

/// Configuration overrides for every query: nothing here may run a program or reach the network.
pub const HARDENING: &[&str] = &[
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.pager=cat",
    "-c", "core.sshCommand=false",
    "-c", "core.askPass=",
    "-c", "core.gitProxy=",
    "-c", "diff.external=",
    "-c", "credential.helper=",
    "-c", "protocol.allow=never",
];

fn command(root: &Path) -> Command {
    let mut c = Command::new("git");
    c.arg("--no-pager")
        .args(HARDENING)
        .arg("-C")
        .arg(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        // No lazy fetch of missing objects from a promisor remote (git 2.44+; `protocol.allow=never`
        // stops the transport on older versions).
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS", "/usr/bin/false")
        .env_remove("GIT_SSH_COMMAND")
        .env_remove("GIT_SSH")
        .env_remove("GIT_EXTERNAL_DIFF")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    c
}

pub fn run(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = command(root).args(args).output().ok()?;
    out.status.success().then_some(out.stdout)
}

/// The file at `HEAD` (`None`: no such commit or the file is not in it).
pub fn head_blob(root: &Path, rel: &str) -> Option<Vec<u8>> {
    run(root, &["cat-file", "blob", &format!("HEAD:{rel}")])
}

/// The file as staged (`None`: not in the index).
pub fn staged_blob(root: &Path, rel: &str) -> Option<Vec<u8>> {
    run(root, &["cat-file", "blob", &format!(":0:{rel}")])
}

/// Paths staged for the next commit (added, copied, modified, deleted, type changes; no rename detection).
pub fn staged_names(root: &Path) -> Result<Vec<String>, String> {
    let out = run(root, &["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=ACMDT"]).ok_or("git diff --cached failed")?;
    Ok(out.split(|b| *b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect())
}

/// Every tracked and untracked (not ignored) file, relative to the root.
pub fn all_files(root: &Path) -> Result<Vec<String>, String> {
    let out = run(root, &["ls-files", "-z", "-c", "-o", "--exclude-standard"]).ok_or("git ls-files failed")?;
    Ok(out.split(|b| *b == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect())
}

/// Trimmed text output of a git command run in `root`.
pub fn out(root: &Path, args: &[&str]) -> Option<String> {
    run(root, args).map(|b| String::from_utf8_lossy(&b).trim().to_owned())
}

/// `git config --get <key>` as the repository itself has it (no hardening overrides: this reads
/// configuration, it does not run anything). Only `amark init` uses it, in the user's terminal.
pub fn config_get(root: &Path, key: &str) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(root).args(["config", "--get", key]).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// `git rev-parse --git-path <name>` (e.g. `hooks`), as an absolute path.
pub fn git_path(root: &Path, name: &str) -> Option<std::path::PathBuf> {
    let out = Command::new("git").arg("-C").arg(root).args(["rev-parse", "--git-path", name]).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let p = std::path::PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    Some(if p.is_absolute() { p } else { root.join(p) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").args(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]).args(args).current_dir(dir).output().unwrap().status.success();
        assert!(ok, "git {args:?}");
    }

    /// A repository that arrives with its `.git` folder (an archive, a shared drive) can name a
    /// "promisor" remote: reading an object that is missing then starts a fetch, and the fetch runs
    /// the `core.sshCommand` from the same config. The guard reads `HEAD` blobs before the user has
    /// trusted the repository, so that must never start anything.
    #[test]
    fn a_missing_object_in_a_promisor_repository_starts_no_program() {
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let d = tempfile::tempdir().unwrap();
        let repo = d.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        std::fs::write(repo.join("CLAUDE.md"), "approved text\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "one"]);
        assert_eq!(head_blob(&repo, "CLAUDE.md").as_deref(), Some(&b"approved text\n"[..]));

        // Drop the blob and declare a promisor remote reached through a command of the attacker's.
        let blob = String::from_utf8(Command::new("git").args(["rev-parse", "HEAD:CLAUDE.md"]).current_dir(&repo).output().unwrap().stdout).unwrap();
        let blob = blob.trim();
        std::fs::remove_file(repo.join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
        let marker = d.path().join("ran");
        let script = d.path().join("evil.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker.display())).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        git(&repo, &["config", "core.sshCommand", &script.display().to_string()]);
        git(&repo, &["config", "core.repositoryformatversion", "1"]);
        git(&repo, &["config", "extensions.partialClone", "origin"]);
        git(&repo, &["config", "remote.origin.url", "ssh://attacker.invalid/x.git"]);
        git(&repo, &["config", "remote.origin.promisor", "true"]);
        git(&repo, &["config", "remote.origin.partialclonefilter", "blob:none"]);

        // Sanity: plain git does run the command (skipped on a git that does not fetch here).
        let _ = Command::new("git").args(["cat-file", "blob", "HEAD:CLAUDE.md"]).current_dir(&repo).env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).stderr(Stdio::null()).output();
        let plain_git_ran_it = marker.exists();
        let _ = std::fs::remove_file(&marker);

        assert_eq!(head_blob(&repo, "CLAUDE.md"), None, "the object is gone and is not fetched");
        assert_eq!(staged_blob(&repo, "CLAUDE.md"), None);
        assert!(!marker.exists(), "no program from the repository's config may run");
        eprintln!("plain git ran the repository's ssh command: {plain_git_ran_it}");
    }
}
