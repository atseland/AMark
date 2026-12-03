//! File helpers that use only `std` (+ `tempfile`, `sha2`, `unicode-normalization`), so both the
//! app and the `amark` command line tool can compile them (the CLI includes this file with `#[path]`).

use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};

/// The one spelling of a path that documents are keyed by: symlinks and `.`/`..` resolved. A file
/// that does not exist yet gets its canonical parent plus its name; a path whose parent is missing
/// too is returned lexically cleaned.
pub fn canonical_path(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    let cleaned = lexical_clean(p);
    if let (Some(parent), Some(name)) = (cleaned.parent(), cleaned.file_name()) {
        if let Ok(cp) = std::fs::canonicalize(parent) {
            return cp.join(name);
        }
    }
    cleaned
}

/// `bytes` with every CRLF turned into LF: the form git stores a text file in when end-of-line
/// conversion is on (`core.autocrlf`, `text` / `eol` attributes).
pub fn eol_normalized(bytes: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    if !bytes.windows(2).any(|w| w == b"\r\n") {
        return std::borrow::Cow::Borrowed(bytes);
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    std::borrow::Cow::Owned(out)
}

/// Same content as git would store it: equal bytes, or equal once line endings are normalised. An
/// approval therefore survives a checkout with `core.autocrlf` (working tree CRLF, `HEAD` LF) and
/// `amark check --staged` compares the index (LF) with an approval recorded from the working tree.
pub fn same_content(a: &[u8], b: &[u8]) -> bool {
    a == b || eol_normalized(a) == eol_normalized(b)
}

/// Folders whose files decide what runs in a project: git's hooks and configuration, the
/// settings, hooks and rules of Claude Code, Codex and Gemini CLI, AMark's edit policy.
pub const SETTINGS_FOLDERS: [&str; 5] = [".git", ".claude", ".codex", ".gemini", ".amark"];

/// A file or folder name as a disk that ignores letter case and Unicode form compares it (APFS
/// and HFS+ as macOS formats them): decomposed, case folded, without the characters HFS+ skips.
/// Every comparison of a name AMark protects goes through this, whatever the disk under it is:
/// taking `.Claude` for `.claude` on a disk that tells them apart costs a question, the other
/// mistake lets a write through.
pub fn folded_name(name: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let skipped = |c: char| matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}');
    // Upper then lower: also the letters whose lower case is not their folded form (ſ, the Kelvin sign).
    name.nfd().filter(|c| !skipped(*c)).flat_map(char::to_uppercase).flat_map(char::to_lowercase).collect::<String>().nfd().collect()
}

/// Would a disk that ignores case take `name` for `known`?
pub fn same_name(name: &std::ffi::OsStr, known: &str) -> bool {
    name.to_str().is_some_and(|n| folded_name(n) == folded_name(known))
}

/// Which of [`SETTINGS_FOLDERS`] `name` is, under any spelling.
pub fn settings_folder(name: &std::ffi::OsStr) -> Option<&'static str> {
    SETTINGS_FOLDERS.into_iter().find(|known| same_name(name, known))
}

/// Does `path` pass through one of [`SETTINGS_FOLDERS`]?
pub fn in_settings_folder(path: &Path) -> bool {
    path.components().any(|c| settings_folder(c.as_os_str()).is_some())
}

/// `Path::starts_with`, each name compared as [`same_name`] does.
pub fn starts_with_folded(path: &Path, base: &Path) -> bool {
    let (mut p, mut b) = (path.components(), base.components());
    loop {
        match (p.next(), b.next()) {
            (_, None) => return true,
            (None, Some(_)) => return false,
            (Some(x), Some(y)) => {
                if x != y && !y.as_os_str().to_str().is_some_and(|y| same_name(x.as_os_str(), y)) {
                    return false;
                }
            }
        }
    }
}

pub fn lexical_clean(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// SHA-256 of the bytes as 64 lowercase hex digits.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let d = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in d.iter() {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// Writes via a temp file in the same directory, fsyncs, then renames over the target. Keeps the
/// permissions of an existing file.
pub fn write_atomic_text(path: &Path, content: &str) -> std::io::Result<()> {
    let dir = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut tmp = tempfile::Builder::new().prefix(".amark-").suffix(".tmp").tempfile_in(dir)?;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    if let Ok(meta) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(tmp.path(), meta.permissions());
    }
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

/// Atomic write with mode 0600 (owner only), creating parent folders (mode 0700). Used for
/// everything in AMark's approval store: the files hold text the user has (not) approved.
#[cfg(unix)]
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    for _ in 0..8 {
        let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
        let opened = std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o600).open(&tmp);
        let mut f = match opened {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        let done = f.write_all(bytes).and_then(|_| f.sync_all()).and_then(|_| std::fs::rename(&tmp, path));
        if done.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        return done;
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "could not create a private temp file"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_known_vectors() {
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn protected_names_are_compared_as_a_disk_that_ignores_case_does() {
        use std::ffi::OsStr;
        for (name, known) in [
            (".Claude", ".claude"), (".CLAUDE", ".claude"), (".GiT", ".git"), (".AMark", ".amark"), (".amar\u{212A}", ".amark"), ("\u{017F}ettings.json", "settings.json"),
            (".\u{FEFF}git", ".git"), (".cla\u{200D}ude", ".claude"), ("Caf\u{E9}", "cafe\u{301}"), ("CAFE\u{301}", "caf\u{e9}"),
        ] {
            assert!(same_name(OsStr::new(name), known), "{name:?} is {known:?}");
        }
        for (name, known) in [(".claudes", ".claude"), ("claude", ".claude"), (".\u{FF47}it", ".git"), (".claud\u{E9}", ".claude"), ("", ".git")] {
            assert!(!same_name(OsStr::new(name), known), "{name:?} is not {known:?}");
        }
        assert_eq!(settings_folder(OsStr::new(".Git")), Some(".git"));
        assert_eq!(settings_folder(OsStr::new(".github")), None);
        assert!(in_settings_folder(Path::new("/p/sub/.AMARK/policy.toml")) && !in_settings_folder(Path::new("/p/sub/amark/policy.toml")));
        assert!(starts_with_folded(Path::new("/Library/application support/claudecode/x.json"), Path::new("/Library/Application Support/ClaudeCode")));
        assert!(starts_with_folded(Path::new("/etc/claude-code"), Path::new("/etc/claude-code")));
        assert!(!starts_with_folded(Path::new("/etc/claude-codes/x"), Path::new("/etc/claude-code")) && !starts_with_folded(Path::new("/etc"), Path::new("/etc/claude-code")));
    }

    #[test]
    fn private_write_is_atomic_0600_and_leaves_no_temp() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a/b/c.json");
        write_private_atomic(&p, b"one").unwrap();
        write_private_atomic(&p, b"two").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(p.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::read_dir(p.parent().unwrap()).unwrap().count(), 1);
    }
}
