//! Tauri commands for the edit policy. The pure logic is in `policy/mod.rs`.

use super::{frontmatter_mode, resolve_mode, resolve_with, set_mode, Mode, ModeInfo, SetOutcome};
use crate::error::{AppError, AppResult};
use std::path::Path;

/// The mode of a file. `head` is the start of the document text as the editor has it (front matter
/// is looked for there, so an unsaved `amark: { agent: ... }` counts); without it the file is read.
#[tauri::command]
pub async fn policy_mode(path: String, head: Option<String>) -> AppResult<ModeInfo> {
    Ok(match head {
        Some(h) => resolve_with(Path::new(&path), frontmatter_mode(&h)),
        None => resolve_mode(Path::new(&path)),
    })
}

/// A change to `.amark/policy.toml` made by the user through the UI (and only that: no MCP tool, no
/// CLI command reaches this function). The new text is recorded as approved, unless the policy file
/// had changes that were not approved before (then the "changed outside AMark" banner decides).
fn record_user_policy_change(was_approved: bool, outcome: &SetOutcome) {
    if was_approved {
        let _ = crate::proposals::store().record_approval(&outcome.policy_file, &outcome.content, "mode changed in AMark");
    }
}

/// Sets the mode of `path` in `<root>/.amark/policy.toml` and returns the mode that now applies.
/// `fallback_root` (the open folder) is only used when the file is in no repository and no folder
/// with `.amark/` above it.
#[tauri::command]
pub async fn policy_set_mode(path: String, mode: String, fallback_root: Option<String>, head: Option<String>) -> AppResult<ModeInfo> {
    let mode = Mode::parse(&mode).ok_or_else(|| AppError::Invalid(format!("'{mode}' is not a mode (direct, audit, propose, comment)")))?;
    let was_approved = {
        let info = resolve_mode(Path::new(&path));
        match info.policy_file.as_deref().map(Path::new) {
            Some(f) if f.exists() => {
                let store = crate::proposals::store();
                store.ensure_first_sight(f);
                store.status(f, Mode::Propose).state != "unapproved"
            }
            _ => true,
        }
    };
    let outcome = set_mode(Path::new(&path), mode, fallback_root.as_deref().map(Path::new)).map_err(AppError::Other)?;
    record_user_policy_change(was_approved, &outcome);
    policy_mode(path, head).await
}
