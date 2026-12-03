//! The edit-policy guard (M5b): approval store, proposals, decision log, git checks, the Claude Code
//! hook and `amark init`. Plain Rust (std, serde, regex, sha2, chrono, uuid, `crate::policy`,
//! `crate::fsutil`; no Tauri types, no database) because the app and the `amark` command line tool
//! both use it: the CLI compiles this folder with `#[path]`, so it must work with AMark not running.

pub mod check;
pub mod gitq;
pub mod hook;
pub mod init;
pub mod markers;
pub mod store;
pub mod textops;

use std::path::PathBuf;

/// Where AMark keeps its data (the same place the app uses): `~/Library/Application Support/com.atseland.amark`.
pub fn data_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
    home.join("Library/Application Support").join("com.atseland.amark")
}

/// Where the guard writes what it learns by itself (the last readable policy files, AMark's own
/// rejection commits). The same folder as [`data_dir`]; unit tests get a temporary one, so that
/// looking a mode up in a test never writes into the user's AMark data.
fn memory_dir() -> PathBuf {
    if cfg!(test) {
        std::env::temp_dir().join(format!("amark-test-memory-{}", std::process::id()))
    } else {
        data_dir()
    }
}

/// Is `path` (absolute) one of AMark's own files? Agents never get a proposal for one: building it
/// reads the file, captured pages included, also with the app closed (the app's own tools are
/// bounded by `private_data.rs`, which covers more).
pub fn is_own_data(path: &std::path::Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let mut p = path.to_path_buf();
    // Also through a link whose target is not there.
    for _ in 0..40 {
        let Ok(target) = std::fs::read_link(&p) else { break };
        p = match p.parent() {
            Some(parent) if target.is_relative() => parent.join(target),
            _ => target,
        };
    }
    let (p, dir) = (crate::fsutil::canonical_path(&p), crate::fsutil::canonical_path(&data_dir()));
    let spelled = |p: &std::path::Path| std::path::PathBuf::from(p.to_string_lossy().to_lowercase());
    let id = |p: &std::path::Path| std::fs::metadata(p).ok().map(|m| (m.dev(), m.ino()));
    let own = id(&dir);
    spelled(&p).starts_with(spelled(&dir)) || own.is_some() && p.ancestors().any(|a| id(a) == own)
}

pub fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}
