//! The agent edit policy applied to Claude's own file tools in the in-app chat. A `propose` or
//! `comment` file may not be changed with `Write` / `Edit` / `Bash`, whether or not the project has
//! the `amark hook pre-tool` hook installed, and an approval card must not offer to allow it.
//! The rules and messages are the hook's (`crate::guard::hook`).

use crate::guard::hook::{self, Verdict};
use crate::policy::{self, Mode, POLICY_FILE};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The reason this call is refused, or `None` to treat it as usual (ask the user).
pub fn blocked(cwd: &Path, tool: &str, input: &Value) -> Option<String> {
    match tool {
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => {
            let key = if tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
            let p = input.get(key).or_else(|| input.get("file_path")).and_then(Value::as_str)?;
            let p = PathBuf::from(p);
            let abs = if p.is_absolute() { p } else { cwd.join(p) };
            if !matches!(policy::resolve_mode(&abs).mode, Mode::Propose | Mode::Comment) {
                return None;
            }
        }
        // Shell commands are only judged in a project that has a policy: the rules also protect git
        // and Claude Code settings, which would surprise in a folder that never opted in.
        "Bash" => {
            if !policy::find_root(cwd).is_some_and(|(root, _)| std::fs::symlink_metadata(root.join(POLICY_FILE)).is_ok()) {
                return None;
            }
        }
        _ => return None,
    }
    match hook::evaluate(&json!({"tool_name": tool, "tool_input": input, "cwd": cwd}), cwd) {
        Verdict::Deny(reason) => Some(reason),
        Verdict::Allow => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join(".amark")).unwrap();
        std::fs::write(d.path().join(POLICY_FILE), "\"CLAUDE.md\" = \"propose\"\n\"notes.md\" = \"comment\"\n").unwrap();
        for f in ["CLAUDE.md", "notes.md", "free.md"] {
            std::fs::write(d.path().join(f), "text\n").unwrap();
        }
        d
    }

    #[test]
    fn built_in_writes_to_protected_files_are_refused_with_the_way_forward() {
        let d = project();
        let root = d.path();
        for tool in ["Write", "Edit", "MultiEdit"] {
            let r = blocked(root, tool, &json!({"file_path": root.join("CLAUDE.md")})).unwrap();
            assert!(r.contains("propose_edit"), "{r}");
        }
        let r = blocked(root, "Edit", &json!({"file_path": "notes.md"})).unwrap();
        assert!(r.contains("comment mode"), "relative paths resolve against the chat folder: {r}");
        assert_eq!(blocked(root, "Write", &json!({"file_path": root.join("free.md")})), None);
        assert_eq!(blocked(root, "Read", &json!({"file_path": root.join("CLAUDE.md")})), None);
        assert_eq!(blocked(root, "mcp__amark__edit_document", &json!({"path": "CLAUDE.md"})), None, "AMark's own tools turn it into a proposal");
    }

    #[test]
    fn shell_commands_are_judged_only_in_a_project_with_a_policy() {
        let d = project();
        assert!(blocked(d.path(), "Bash", &json!({"command": "echo x >> CLAUDE.md"})).is_some());
        assert!(blocked(d.path(), "Bash", &json!({"command": "sed -i '' s/a/b/ notes.md"})).is_some());
        assert_eq!(blocked(d.path(), "Bash", &json!({"command": "cat CLAUDE.md"})), None);
        assert_eq!(blocked(d.path(), "Bash", &json!({"command": "touch other.txt"})), None);
        let plain = tempfile::tempdir().unwrap();
        assert_eq!(blocked(plain.path(), "Bash", &json!({"command": "git commit --no-verify -m x"})), None);
    }

    /// F5-1: a policy file that is a symlink to a missing file still counts as a policy (a broken
    /// one), so shell commands keep being judged.
    #[test]
    fn a_dangling_policy_symlink_keeps_shell_commands_judged() {
        let d = project();
        std::fs::remove_file(d.path().join(POLICY_FILE)).unwrap();
        std::os::unix::fs::symlink(d.path().join("gone.toml"), d.path().join(POLICY_FILE)).unwrap();
        assert!(blocked(d.path(), "Bash", &json!({"command": "echo x >> CLAUDE.md"})).is_some());
    }
}
