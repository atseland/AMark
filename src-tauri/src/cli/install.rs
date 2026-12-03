//! "Install `amark` command": a symlink to the bundled `amark-cli` in a folder on the user's PATH.

use serde::Serialize;
use std::path::{Path, PathBuf};

pub const LINK_NAME: &str = "amark";
pub const BUNDLED_NAME: &str = "amark-cli";

#[derive(Debug, Serialize, Clone, Default)]
pub struct CliInstall {
    /// The bundled binary this copy of AMark would link to (None when it was not built/bundled).
    pub bundled: Option<String>,
    /// Where an `amark` link exists now and what it points at.
    pub installed_at: Option<String>,
    pub points_to: Option<String>,
    /// The link points at this copy's binary.
    pub up_to_date: bool,
    /// The folder of the link is on the login-shell PATH.
    pub on_path: bool,
    pub message: Option<String>,
}

pub fn bundled_binary() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let p = exe.parent()?.join(BUNDLED_NAME);
    p.is_file().then_some(p)
}

fn writable_dir(d: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(d.as_os_str().as_bytes()) else { return false };
    // SAFETY: plain access(2) on a NUL-terminated path.
    d.is_dir() && unsafe { libc::access(c.as_ptr(), libc::W_OK | libc::X_OK) } == 0
}

/// The folders to try, in order: `/usr/local/bin` when it is writable, else `~/.local/bin` (created).
pub fn candidate_dirs(home: &Path) -> Vec<PathBuf> {
    // Test hook: a colon-separated list replaces the defaults.
    if let Some(v) = std::env::var_os("AMARK_CLI_INSTALL_DIRS") {
        return std::env::split_paths(&v).collect();
    }
    vec![PathBuf::from("/usr/local/bin"), home.join(".local/bin")]
}

/// Every place a copy of AMark's own `amark-cli` can be: this copy's bundled binary, and the
/// `amark-cli` next to the executable of the packaged app (and, from a build tree, its
/// `target/*/amark-cli`). Compared after full path resolution, never by file name.
fn own_binaries(target: &Path) -> Vec<PathBuf> {
    let mut v = vec![target.to_path_buf()];
    if let Some(b) = bundled_binary() {
        v.push(b);
    }
    v.iter().filter_map(|p| std::fs::canonicalize(p).ok()).collect()
}

fn link_state(link: &Path, target: &Path) -> Result<bool, String> {
    // Ok(true) = already points at target, Ok(false) = absent or replaceable, Err = something else lives there.
    match std::fs::symlink_metadata(link) {
        Err(_) => Ok(false),
        Ok(m) if m.file_type().is_symlink() => {
            let to = std::fs::read_link(link).map_err(|e| e.to_string())?;
            if to == target {
                return Ok(true);
            }
            // Replaceable only when the link resolves (fully, through every link) to one of AMark's
            // own binaries; a link to anything else, or a dangling one, is someone else's.
            let resolved = std::fs::canonicalize(link).ok();
            if resolved.as_ref().is_some_and(|r| own_binaries(target).contains(r)) {
                Ok(false)
            } else {
                Err(format!("{} is a link to {}, which is not AMark's command. Remove it or install elsewhere.", link.display(), to.display()))
            }
        }
        Ok(_) => Err(format!("{} already exists and is not a link made by AMark; it was left alone.", link.display())),
    }
}

/// Creates `link` -> `target` exclusively; replaces an existing AMark-owned link by renaming a new
/// link over it (a name that appears in between is never followed or clobbered by `remove_file`).
fn make_link(link: &Path, target: &Path, replace: bool) -> std::io::Result<()> {
    if !replace {
        return std::os::unix::fs::symlink(target, link); // symlink(2) fails with EEXIST when anything is there
    }
    let dir = link.parent().unwrap_or(Path::new("."));
    for _ in 0..8 {
        let tmp = dir.join(format!(".amark-link.{}", uuid::Uuid::new_v4().simple()));
        match std::os::unix::fs::symlink(target, &tmp) {
            Ok(()) => {
                return std::fs::rename(&tmp, link).inspect_err(|_| {
                    let _ = std::fs::remove_file(&tmp);
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "could not create a temporary link"))
}

/// Creates the link in the first usable folder. Pure over its inputs so it can be tested.
pub fn install_into(dirs: &[PathBuf], target: &Path, create_last: bool) -> Result<PathBuf, String> {
    let mut last_err = String::from("no folder to install into");
    for (i, d) in dirs.iter().enumerate() {
        let is_last = i + 1 == dirs.len();
        if !d.is_dir() {
            if create_last && is_last {
                if let Err(e) = std::fs::create_dir_all(d) {
                    last_err = format!("could not create {}: {e}", d.display());
                    continue;
                }
            } else {
                continue;
            }
        }
        if !writable_dir(d) {
            last_err = format!("{} is not writable", d.display());
            continue;
        }
        let link = d.join(LINK_NAME);
        match link_state(&link, target) {
            Ok(true) => return Ok(link),
            Ok(false) => {
                let replace = std::fs::symlink_metadata(&link).is_ok();
                match make_link(&link, target, replace) {
                    Ok(()) => return Ok(link),
                    Err(e) => last_err = format!("could not create {}: {e}", link.display()),
                }
            }
            Err(e) => return Err(e),
        }
    }
    Err(last_err)
}

pub fn status(home: &Path) -> CliInstall {
    let bundled = bundled_binary();
    let mut st = CliInstall { bundled: bundled.as_ref().map(|p| p.display().to_string()), ..Default::default() };
    let on = |d: &Path| crate::tools::login_path().iter().any(|p| p == d) || std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).any(|p| p == d);
    for d in candidate_dirs(home) {
        let link = d.join(LINK_NAME);
        if let Ok(m) = std::fs::symlink_metadata(&link) {
            st.installed_at = Some(link.display().to_string());
            if m.file_type().is_symlink() {
                let to = std::fs::read_link(&link).ok();
                st.up_to_date = to.is_some() && to == bundled;
                st.points_to = to.map(|p| p.display().to_string());
            }
            st.on_path = on(&d);
            break;
        }
    }
    st
}

#[tauri::command]
pub fn cli_install_status() -> CliInstall {
    status(&crate::tools::home_dir())
}

#[tauri::command]
pub fn cli_install() -> Result<CliInstall, String> {
    let home = crate::tools::home_dir();
    let Some(target) = bundled_binary() else {
        return Err("This copy of AMark does not contain the amark command (build it with `cargo build --bins`).".into());
    };
    let link = install_into(&candidate_dirs(&home), &target, true)?;
    let mut st = status(&home);
    let dir = link.parent().unwrap_or(Path::new("/"));
    st.message = Some(if st.on_path {
        format!("Installed {}. Open a new terminal window and run `amark --help`.", link.display())
    } else {
        format!(
            "Installed {}. That folder is not on your PATH: add `export PATH=\"{}:$PATH\"` to your shell profile, or run it by its full path.",
            link.display(),
            dir.display()
        )
    });
    Ok(st)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installs_into_first_writable_and_is_idempotent() {
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("amark-cli");
        std::fs::write(&bin, "x").unwrap();
        let missing = d.path().join("nope");
        let ok = d.path().join("bin");
        std::fs::create_dir(&ok).unwrap();
        let l = install_into(&[missing.clone(), ok.clone()], &bin, false).unwrap();
        assert_eq!(l, ok.join("amark"));
        assert_eq!(std::fs::read_link(&l).unwrap(), bin);
        assert_eq!(install_into(std::slice::from_ref(&ok), &bin, false).unwrap(), l);
    }

    #[test]
    fn creates_the_last_folder_when_asked() {
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("amark-cli");
        std::fs::write(&bin, "x").unwrap();
        let local = d.path().join("home/.local/bin");
        let l = install_into(&[d.path().join("absent"), local.clone()], &bin, true).unwrap();
        assert_eq!(l, local.join("amark"));
    }

    #[test]
    fn never_replaces_foreign_files_or_links() {
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("amark-cli");
        std::fs::write(&bin, "x").unwrap();
        let dir = d.path().join("bin");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("amark"), "someone else's").unwrap();
        assert!(install_into(std::slice::from_ref(&dir), &bin, false).unwrap_err().contains("left alone"));
        std::fs::remove_file(dir.join("amark")).unwrap();
        std::os::unix::fs::symlink("/usr/bin/true", dir.join("amark")).unwrap();
        assert!(install_into(std::slice::from_ref(&dir), &bin, false).is_err());
        // a link merely *named* amark-cli is not AMark's: resolved targets are compared, not suffixes
        std::fs::remove_file(dir.join("amark")).unwrap();
        let stranger = d.path().join("elsewhere");
        std::fs::create_dir(&stranger).unwrap();
        std::fs::write(stranger.join("amark-cli"), "not ours").unwrap();
        std::os::unix::fs::symlink(stranger.join("amark-cli"), dir.join("amark")).unwrap();
        assert!(install_into(std::slice::from_ref(&dir), &bin, false).unwrap_err().contains("not AMark's command"));
        // and neither is a dangling link with that name
        std::fs::remove_file(dir.join("amark")).unwrap();
        std::os::unix::fs::symlink("/old/place/amark-cli", dir.join("amark")).unwrap();
        assert!(install_into(std::slice::from_ref(&dir), &bin, false).is_err());
    }

    #[test]
    fn replaces_a_link_to_an_older_copy_of_our_own_binary() {
        // Same canonical file reached through a different link chain (e.g. an old bundle path that is
        // a symlink to the current binary) counts as ours.
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("amark-cli");
        std::fs::write(&bin, "x").unwrap();
        let alias = d.path().join("alias-to-bin");
        std::os::unix::fs::symlink(&bin, &alias).unwrap();
        let dir = d.path().join("bin");
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink(&alias, dir.join("amark")).unwrap();
        install_into(std::slice::from_ref(&dir), &bin, false).unwrap();
        assert_eq!(std::fs::read_link(dir.join("amark")).unwrap(), bin);
        assert!(std::fs::read_dir(&dir).unwrap().filter_map(Result::ok).all(|e| !e.file_name().to_string_lossy().starts_with(".amark-link")), "no temp link left");
    }

    #[test]
    fn creating_the_link_never_follows_or_replaces_a_name_that_appeared_meanwhile() {
        let d = tempfile::tempdir().unwrap();
        let bin = d.path().join("amark-cli");
        std::fs::write(&bin, "x").unwrap();
        let victim = d.path().join("victim");
        std::fs::write(&victim, "keep").unwrap();
        let link = d.path().join("amark");
        std::os::unix::fs::symlink(&victim, &link).unwrap(); // appeared after the check
        assert!(make_link(&link, &bin, false).is_err(), "exclusive create refuses an existing name");
        assert_eq!(std::fs::read_link(&link).unwrap(), victim);
    }
}
