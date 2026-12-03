//! The files an ACP agent asks AMark for (`fs/read_text_file`, `fs/write_text_file`): the same
//! read boundary as AMark's own tools, and the same edit policy. Who may write is settled by the
//! caller (`super`): these functions only refuse and do.

use crate::agent::cards::WriteBinding;
use crate::agent::guard_check;
use crate::private_data::Boundary;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Largest file handed to an agent in one answer.
const MAX_READ_BYTES: u64 = 10 * 1024 * 1024;

pub const PRIVATE: &str = "AMark does not let agents read or write its own private data (captured pages, approval store, database, logs, access tokens) or the folders where Claude Code, Codex and Gemini CLI keep their sign-in and settings. Captured pages are read with get_source, which asks the user per site.";

/// A JSON-RPC error: the code and a sentence for the model.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub code: i64,
    pub message: String,
}

impl Refusal {
    pub const NOT_FOUND: i64 = -32002;
    pub const INVALID: i64 = -32602;
    pub const REFUSED: i64 = -32603;

    pub fn new(code: i64, message: impl Into<String>) -> Refusal {
        Refusal { code, message: message.into() }
    }

    pub fn refused(message: impl Into<String>) -> Refusal {
        Refusal::new(Refusal::REFUSED, message)
    }
}

/// The `path` parameter: absolute, as the protocol requires, and not AMark's own data.
pub fn checked(params: &Value, boundary: &Boundary) -> Result<PathBuf, Refusal> {
    let path = params.get("path").and_then(Value::as_str).map(PathBuf::from).ok_or_else(|| Refusal::new(Refusal::INVALID, "no path was given"))?;
    if !path.is_absolute() {
        return Err(Refusal::new(Refusal::INVALID, format!("the path must be absolute: {}", path.display())));
    }
    if boundary.covers_path(&path) {
        return Err(Refusal::refused(PRIVATE));
    }
    Ok(path)
}

/// `line` (from 1) and `limit` (lines) select a part, with its line endings as they are.
fn part(text: &str, line: Option<u64>, limit: Option<u64>) -> String {
    if line.is_none() && limit.is_none() {
        return text.to_owned();
    }
    let skip = usize::try_from(line.unwrap_or(1).saturating_sub(1)).unwrap_or(usize::MAX);
    let take = limit.map_or(usize::MAX, |l| usize::try_from(l).unwrap_or(usize::MAX));
    text.split_inclusive('\n').skip(skip).take(take).collect()
}

/// `missing_is_empty`: for an agent that cannot take "not found" as an answer.
pub fn read(params: &Value, boundary: &Boundary, missing_is_empty: bool) -> Result<Value, Refusal> {
    let path = checked(params, boundary)?;
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return match missing_is_empty {
                true => Ok(json!({"content": ""})),
                false => Err(Refusal::new(Refusal::NOT_FOUND, format!("Resource not found: {}", path.display()))),
            };
        }
        Err(e) => return Err(Refusal::refused(format!("could not read {}: {e}", path.display()))),
    };
    // Never a pipe or a device: reading one may not end.
    if !meta.is_file() {
        return Err(Refusal::refused(format!("{} is not a file", path.display())));
    }
    if meta.len() > MAX_READ_BYTES {
        return Err(Refusal::refused(format!("{} is too large to read in one piece", path.display())));
    }
    let text = std::fs::read_to_string(&path).map_err(|e| Refusal::refused(format!("could not read {}: {e}", path.display())))?;
    let number = |k: &str| params.get(k).and_then(Value::as_u64);
    Ok(json!({"content": part(&text, number("line"), number("limit"))}))
}

/// The reason the edit policy gives against writing this file, worded as Claude gets it.
pub fn protected(cwd: &Path, path: &Path) -> Option<String> {
    guard_check::blocked(cwd, "Write", &json!({"file_path": path}))
}

/// Writes after the checks, which are made again now: a card may have waited for hours.
///
/// `bound`: the file the approval was for and what its card said of it (`cards::WriteBinding`,
/// taken when the card was made). The path is resolved again and must lead to that same file,
/// with the same thing to say of it (inside the chat's folder or not, a settings folder, `.env`,
/// AMark's data); then AMark's data and the edit policy are asked once more. Otherwise nothing
/// is written. The text goes to the resolved file itself, and never through a link that
/// appeared at its name since.
pub fn write(cwd: &Path, home: &Path, path: &Path, content: &str, boundary: &Boundary, bound: &WriteBinding) -> Result<(), Refusal> {
    if boundary.covers_path(path) {
        return Err(Refusal::refused(PRIVATE));
    }
    let now = WriteBinding::of_path(path, cwd, home);
    if !bound.holds(Some(&now)) {
        return Err(Refusal::refused(crate::agent::cards::MOVED));
    }
    let file = now.file.as_path();
    if boundary.covers_path(file) {
        return Err(Refusal::refused(PRIVATE));
    }
    if let Some(reason) = protected(cwd, path).or_else(|| protected(cwd, file)) {
        return Err(Refusal::refused(reason));
    }
    if std::fs::metadata(file).is_ok_and(|m| !m.is_file()) {
        return Err(Refusal::refused(format!("{} is not a file", path.display())));
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| Refusal::refused(format!("could not create {}: {e}", parent.display())))?;
    }
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let failed = |e: std::io::Error| Refusal::refused(format!("could not write {}: {e}", path.display()));
    let mut out = std::fs::OpenOptions::new().write(true).create(true).truncate(true).custom_flags(libc::O_NOFOLLOW).open(file).map_err(failed)?;
    out.write_all(content.as_bytes()).map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> (tempfile::TempDir, PathBuf, Boundary) {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("project/.amark")).unwrap();
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::write(root.join("data/amark.db"), "secret").unwrap();
        std::fs::write(root.join("project").join(crate::policy::POLICY_FILE), "\"plan.md\" = \"propose\"\n\"c.md\" = \"comment\"\n").unwrap();
        std::fs::write(root.join("project/a.md"), "one\r\ntwo\nthree\n").unwrap();
        std::fs::write(root.join("project/plan.md"), "plan\n").unwrap();
        let boundary = Boundary::new(&[root.join("data")], &root.join("tmp"));
        (d, root.join("project"), boundary)
    }

    /// A write approved as things are now.
    fn put(cwd: &Path, path: &Path, content: &str, b: &Boundary) -> Result<(), Refusal> {
        let home = cwd.parent().unwrap().join("home");
        write(cwd, &home, path, content, b, &WriteBinding::of_path(path, cwd, &home))
    }

    /// Review fixes M8, R4.
    #[test]
    fn a_write_goes_to_the_file_its_approval_was_for_or_nowhere() {
        use std::os::unix::fs::symlink;
        let (_d, p, b) = project();
        let root = p.parent().unwrap().to_path_buf();
        let home = root.join("home");
        std::fs::write(root.join("outside.md"), "theirs\n").unwrap();
        std::fs::create_dir_all(p.join(".codex")).unwrap();
        std::fs::create_dir_all(p.join("docs")).unwrap();
        let link = p.join("link.md");
        let relink = |to: &Path| {
            let _ = std::fs::remove_file(&link);
            symlink(to, &link).unwrap();
        };
        // Approved while the link led to a file in the folder.
        relink(&p.join("a.md"));
        let approved = WriteBinding::of_path(&link, &p, &home);
        assert_eq!((approved.file.as_path(), &approved.warning), (p.join("a.md").as_path(), &None));
        // Then it leads out of the folder, into a settings folder, to `.env`, to a protected
        // file, to AMark's data, or to another ordinary file: each is another write.
        for to in [root.join("outside.md"), p.join(".codex/config.toml"), p.join(".env"), p.join("plan.md"), root.join("data/amark.db"), p.join("docs/other.md")] {
            relink(&to);
            let refusal = write(&p, &home, &link, "approved\n", &b, &approved).unwrap_err();
            assert!(refusal.message == crate::agent::cards::MOVED || refusal.message == PRIVATE, "{to:?}: {}", refusal.message);
            assert!(!to.exists() || std::fs::read_to_string(&to).unwrap() != "approved\n", "{to:?} was written");
        }
        assert_eq!(std::fs::read_to_string(root.join("outside.md")).unwrap(), "theirs\n");
        // A folder on the way that becomes a link is the same thing.
        let approved_deep = WriteBinding::of_path(&p.join("docs/new.md"), &p, &home);
        std::fs::remove_dir(p.join("docs")).unwrap();
        symlink(&root, p.join("docs")).unwrap();
        assert_eq!(write(&p, &home, &p.join("docs/new.md"), "approved\n", &b, &approved_deep).unwrap_err().message, crate::agent::cards::MOVED);
        assert!(!root.join("new.md").exists());
        // Back where the card saw it: written, to the file and not over the link.
        relink(&p.join("a.md"));
        write(&p, &home, &link, "approved\n", &b, &approved).unwrap();
        assert_eq!(std::fs::read_to_string(p.join("a.md")).unwrap(), "approved\n");
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
        // An approval given for a file outside the folder (its card said so) holds for that file.
        let outside = WriteBinding::of_path(&root.join("outside.md"), &p, &home);
        assert!(outside.warning.is_some());
        write(&p, &home, &root.join("outside.md"), "allowed\n", &b, &outside).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("outside.md")).unwrap(), "allowed\n");
    }

    #[test]
    fn reads_whole_files_and_parts_and_keeps_line_endings() {
        let (_d, p, b) = project();
        let at = |extra: Value| {
            let mut v = json!({"path": p.join("a.md")});
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            read(&v, &b, false).unwrap()["content"].as_str().unwrap().to_owned()
        };
        assert_eq!(at(json!({})), "one\r\ntwo\nthree\n");
        assert_eq!(at(json!({"line": 2})), "two\nthree\n");
        assert_eq!(at(json!({"line": 1, "limit": 1})), "one\r\n");
        assert_eq!(at(json!({"line": 9})), "");
        let missing = json!({"path": p.join("no.md")});
        assert_eq!(read(&missing, &b, false).unwrap_err().code, Refusal::NOT_FOUND);
        assert_eq!(read(&missing, &b, true).unwrap()["content"], "");
        assert_eq!(read(&json!({"path": "a.md"}), &b, false).unwrap_err().code, Refusal::INVALID);
        assert!(read(&json!({"path": p}), &b, false).is_err(), "a folder");
    }

    #[test]
    fn amarks_data_is_closed_to_reading_and_writing() {
        let (_d, p, b) = project();
        std::os::unix::fs::symlink("../data/amark.db", p.join("notes.md")).unwrap();
        for path in [p.join("notes.md"), p.join("../data/amark.db"), p.join("../data/new.md")] {
            for missing_is_empty in [false, true] {
                assert_eq!(read(&json!({"path": path}), &b, missing_is_empty).unwrap_err().message, PRIVATE, "{path:?}");
            }
            assert_eq!(put(&p, &path, "x", &b).unwrap_err().message, PRIVATE, "{path:?}");
        }
        assert_eq!(std::fs::read_to_string(p.join("../data/amark.db")).unwrap(), "secret");
    }

    #[test]
    fn protected_files_are_refused_with_claudes_words() {
        let (_d, p, b) = project();
        for (file, words) in [("plan.md", "propose_edit"), ("c.md", "comment mode")] {
            let refusal = put(&p, &p.join(file), "changed\n", &b).unwrap_err();
            assert!(refusal.message.contains(words), "{}", refusal.message);
            assert_eq!(Some(refusal.message), guard_check::blocked(&p, "Write", &json!({"file_path": p.join(file)})));
        }
        assert_eq!(std::fs::read_to_string(p.join("plan.md")).unwrap(), "plan\n");
        put(&p, &p.join("new/deep.md"), "x\n", &b).unwrap();
        assert_eq!(std::fs::read_to_string(p.join("new/deep.md")).unwrap(), "x\n");
    }
}
