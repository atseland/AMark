//! Tauri side of the approval store (M5b): commands for the proposals UI, the queue import at
//! start, and the "approved by saving" rule. The logic is in `crate::guard` (shared with `amark`).
//!
//! Who may approve: only the commands marked UI below, and those are reachable from the webview
//! alone (a click), never from an MCP tool: the UI-bridge handlers for agent tools do not call them.

use crate::error::{AppError, AppResult};
use crate::fsutil::sha256_hex;
use crate::guard::store::{Dest, ImportReport, Proposal, Status, Store, Submission, SubmitOutcome};
use crate::policy::{self, Mode};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

pub const CHANGED_EVENT: &str = "amark://proposals-changed";

pub fn store() -> Store {
    Store::default_store()
}

fn changed(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

fn mode_of(path: &Path) -> Mode {
    policy::resolve_mode(path).mode
}

/// Imports proposals queued while the app was closed. Call at start and when the window returns.
pub fn import_queue(app: &AppHandle) -> ImportReport {
    let r = store().import_queue();
    if !r.imported.is_empty() {
        changed(app);
    }
    r
}

/// The user saved `content` over `path` in the editor. When the file was in its approved state
/// before the save, the new content is the approved one now: the user's own typing counts as
/// approval. When it was not (changed outside AMark and not approved yet), nothing is recorded and
/// the banner stays, so a save can not approve foreign text by accident.
pub struct SaveGuard {
    store: Store,
    path: PathBuf,
    mode: Mode,
    was_approved: bool,
}

/// Call before the write. `None` for files whose mode is not `propose` / `comment`.
///
/// `agent_edit` says the text being saved contains an edit that came from an agent (the MCP bridge
/// applied it to the open document). That save never records an approval, whatever the file's
/// state was: only human typing, or accepting a proposal, may approve text.
pub fn before_user_save(path: &str, content: &str, agent_edit: bool) -> Option<SaveGuard> {
    before_user_save_in(store(), path, content, agent_edit)
}

pub fn before_user_save_in(store: Store, path: &str, content: &str, agent_edit: bool) -> Option<SaveGuard> {
    let p = Path::new(path);
    let mode = policy::resolve_with(p, policy::frontmatter_mode(content)).mode;
    if !matches!(mode, Mode::Propose | Mode::Comment) {
        return None;
    }
    store.ensure_first_sight(p);
    let prev = std::fs::read(p).ok().and_then(|b| String::from_utf8(b).ok());
    let was_approved = !agent_edit && prev.as_deref().is_some_and(|t| store.matches_approved(p, mode, t));
    Some(SaveGuard { store, path: p.to_path_buf(), mode, was_approved })
}

impl SaveGuard {
    /// Call after a successful write.
    pub fn written(self, content: &str) {
        if self.was_approved {
            let _ = self.store.record_approval(&self.path, content, "saved in AMark");
        }
        let _ = self.mode;
    }
}

#[derive(Serialize)]
pub struct StatusOut {
    #[serde(flatten)]
    pub status: Status,
    pub mode: Mode,
}

/// Approval state of a file (UI: the "changed outside AMark" banner). Outside git a file AMark has
/// not seen yet is recorded as approved here (first sight).
#[tauri::command]
pub fn approval_status(path: String) -> StatusOut {
    let p = Path::new(&path);
    let mode = mode_of(p);
    let store = store();
    if matches!(mode, Mode::Propose | Mode::Comment) {
        store.ensure_first_sight(p);
    }
    StatusOut { status: store.status(p, mode), mode }
}

#[derive(Serialize)]
pub struct ApprovedOut {
    pub text: Option<String>,
    pub sha256: Option<String>,
    pub basis: &'static str,
}

/// The approved text of a file (what the proposals are compared with).
#[tauri::command]
pub fn approval_get(path: String) -> ApprovedOut {
    let a = store().approved(Path::new(&path));
    ApprovedOut { text: a.text, sha256: a.sha256, basis: a.basis }
}

/// UI only (the banner's **Approve**): records the file on disk as the approved content, but only
/// when it is the revision the user was looking at (`expected_sha256`, SHA-256 of that text). A
/// newer revision is refused, so the click never approves bytes nobody saw.
#[tauri::command]
pub fn approval_record_disk(app: AppHandle, path: String, expected_sha256: String) -> AppResult<StatusOut> {
    record_disk_in(&store(), Path::new(&path), &expected_sha256).map_err(AppError::Invalid)?;
    changed(&app);
    Ok(approval_status(path))
}

pub fn record_disk_in(store: &Store, p: &Path, expected_sha256: &str) -> Result<(), String> {
    let bytes = std::fs::read(p).map_err(|e| format!("cannot read {}: {e}", p.display()))?;
    if sha256_hex(&bytes) != expected_sha256 {
        return Err("The file changed on disk after the text you reviewed; nothing was approved. Look at the changes again and approve once more.".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| format!("{} is not a UTF-8 text file", p.display()))?;
    store.record_approval(p, &text, "approved in AMark").map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize)]
pub struct ScanEntry {
    pub path: String,
    pub mode: Mode,
    pub state: &'static str,
}

const SCAN_LIMIT: usize = 4000;

/// Files of the open folder in `propose` / `comment` mode whose content is not the approved one.
#[tauri::command]
pub async fn approval_scan(folder: String) -> Vec<ScanEntry> {
    tokio::task::spawn_blocking(move || scan(Path::new(&folder), &store())).await.unwrap_or_default()
}

pub fn scan(folder: &Path, store: &Store) -> Vec<ScanEntry> {
    let Some((root, _)) = policy::find_root(folder) else { return vec![] };
    let folder = crate::fsutil::canonical_path(folder);
    let loaded = policy::load_policy(&root);
    let mut candidates: Vec<PathBuf> = loaded.policy.entries().into_iter().filter(|(_, _, exact)| *exact).map(|(k, _, _)| root.join(k)).filter(|p| p.is_file()).collect();
    // The policy file is always protected, whatever it says.
    candidates.push(root.join(policy::POLICY_FILE));
    for (n, e) in ignore::WalkBuilder::new(&folder).build().filter_map(Result::ok).enumerate() {
        if n > SCAN_LIMIT {
            break;
        }
        let p = e.path();
        if e.file_type().is_some_and(|t| t.is_file()) && p.extension().is_some_and(|x| x == "md" || x == "markdown" || x == "mdx") {
            candidates.push(p.to_path_buf());
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = vec![];
    for c in candidates {
        let file = crate::fsutil::canonical_path(&c);
        if !file.starts_with(&folder) || !seen.insert(file.clone()) {
            continue;
        }
        let fm = policy::frontmatter_mode(&policy::read_head(&file));
        let info = policy::resolve_in(&file, Some((&root, true)), Some(&loaded), fm);
        if !matches!(info.mode, Mode::Propose | Mode::Comment) {
            continue;
        }
        store.ensure_first_sight(&file);
        let st = store.status(&file, info.mode);
        if st.state == "unapproved" {
            out.push(ScanEntry { path: st.path, mode: info.mode, state: st.state });
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

// ---- proposals ----

/// Proposals waiting for a decision (pending and conflicting), oldest first.
#[tauri::command]
pub fn proposals_list() -> Vec<Proposal> {
    store().open_proposals()
}

#[tauri::command]
pub fn proposals_import(app: AppHandle) -> ImportReport {
    import_queue(&app)
}

/// Creates a proposal from the same arguments as `propose_edit` (the frontend adds `author` and
/// `current_text`). Returns `{created, proposal}`; errors are written for the agent.
#[tauri::command]
pub fn proposal_submit(app: AppHandle, args: Value) -> Result<Value, String> {
    let map = args.as_object().ok_or("arguments must be an object")?;
    let author = map.get("author").and_then(Value::as_str).unwrap_or("MCP client").to_owned();
    let sub = Submission::from_args(map, &author)?;
    let outcome = store().submit(&sub, Dest::Proposals)?;
    changed(&app);
    Ok(json!({"created": matches!(outcome, SubmitOutcome::Created(_)), "proposal": outcome.proposal()}))
}

/// UI only: the user rejected, dismissed or marked a proposal as conflicting.
#[tauri::command]
pub fn proposal_decide(app: AppHandle, id: String, status: String, reason: Option<String>) -> Result<Proposal, String> {
    if status == "accepted" {
        return Err("accepting goes through proposal_accept (one operation: it writes, approves and records the decision)".into());
    }
    let p = store().set_status(&id, &status, reason.as_deref())?;
    changed(&app);
    Ok(p)
}

/// What the Accept click was bound to: the text the card previewed and the revisions it was
/// computed from (SHA-256 of the approved text and of the file on disk; `None` = no approval / no file).
#[derive(serde::Deserialize, Debug, Clone)]
pub struct AcceptRequest {
    pub text: String,
    pub approved_sha256: Option<String>,
    pub disk_sha256: Option<String>,
}

/// Writes `new` over the file whose current text is `old` (`None`: the file must not exist yet).
/// `Ok(false)` = the file was not `old` any more; nothing was written.
pub type Writer<'a> = &'a dyn Fn(&Path, Option<&str>, &str) -> Result<bool, String>;

/// Accepts proposal `id` as ONE operation: revalidate (the file must be in its approved state and
/// both revisions must be the ones the card was drawn from), write the previewed text with a guarded
/// write, record the approval, record the decision. A failing step is undone or reported precisely:
/// the approval record is what makes the new text "approved", so nothing is approved unless the file
/// really holds it.
pub fn accept_with(store: &Store, id: &str, req: &AcceptRequest, write: Writer) -> Result<Proposal, String> {
    let p = store.proposal(id).ok_or_else(|| format!("no proposal {id}"))?;
    if p.status != "pending" && p.status != "conflict" {
        return Err(format!("proposal {id} was already {}", p.status));
    }
    let path = Path::new(&p.path);
    let mode = mode_of(path);
    store.ensure_first_sight(path);
    let st = store.status(path, mode);
    if st.state == "unapproved" || st.state == "unknown" {
        return Err("This file has changes that are not approved yet. Approve them or revert to the approved text first (the banner above the document), then accept the proposal; nothing was written.".into());
    }
    if st.approved_sha256 != req.approved_sha256 || st.disk_sha256 != req.disk_sha256 {
        return Err("The file or its approved text changed after this card was drawn; nothing was written. Check the refreshed card and accept again.".into());
    }
    let old = match st.disk_sha256 {
        Some(_) => Some(std::fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", p.path))?),
        None => None,
    };
    if !write(path, old.as_deref(), &req.text).map_err(|e| format!("could not write {}: {e}", p.path))? {
        return Err("The file changed on disk meanwhile; nothing was written. Check the refreshed card and accept again.".into());
    }
    if let Err(e) = store.record_approval(path, &req.text, &format!("proposal {id}")) {
        // The text is on disk but not approved: put the old state back if the file still holds our text.
        let undone = match &old {
            Some(o) => write(path, Some(&req.text), o).unwrap_or(false),
            None => std::fs::remove_file(path).is_ok(),
        };
        return Err(if undone {
            format!("The approval could not be recorded ({e}); the file was put back as it was and the proposal is still open.")
        } else {
            format!("The approval could not be recorded ({e}) and the file could not be put back: it now holds the proposed text and shows as changed outside AMark. Press Approve to keep it or Revert to approved.")
        });
    }
    store.set_status(id, "accepted", None).map_err(|e| format!("The file now holds the proposed text and it is approved, but the decision could not be stored ({e}). Dismiss the proposal."))
}

/// UI only: the user clicked Accept on proposal `id` (see [`accept_with`]). The write is a guarded
/// write; the file watcher is NOT told to ignore it, so an open editor picks the new text up.
#[tauri::command]
pub fn proposal_accept(app: AppHandle, id: String, request: AcceptRequest) -> Result<Proposal, String> {
    let p = accept_with(&store(), &id, &request, &|path, old, new| match old {
        None => crate::fs::create_file(path, new).map(|()| true).map_err(|e| e.to_string()),
        Some(o) => {
            let hash = crate::fs::content_hash(o.as_bytes());
            crate::fs::write_guarded(path, Some(&hash), false, new, &|| {}).map(|w| w.written).map_err(|e| e.to_string())
        }
    })?;
    changed(&app);
    Ok(p)
}

/// The decision log (accepted and rejected proposals), newest first; `path` limits it to one file.
#[tauri::command]
pub fn decisions_list(path: Option<String>) -> Vec<Proposal> {
    store().decisions(path.as_deref().map(Path::new))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fsutil::canonical_path;
    use crate::guard::store::{Dest, Submission};
    use serde_json::json;

    struct Fx {
        _d: tempfile::TempDir,
        data: PathBuf,
        file: PathBuf,
    }

    fn fixture() -> Fx {
        let d = tempfile::tempdir().unwrap();
        let root = canonical_path(d.path());
        std::fs::create_dir_all(root.join(".amark")).unwrap();
        std::fs::write(root.join(".amark/policy.toml"), "\"CLAUDE.md\" = \"propose\"\n").unwrap();
        let file = root.join("CLAUDE.md");
        std::fs::write(&file, "# Rules\n\nBe kind.\n").unwrap();
        Fx { data: root.join("data"), file, _d: d }
    }

    fn st(fx: &Fx) -> Store {
        Store::at(&fx.data)
    }

    fn propose(fx: &Fx, new: &str) -> Proposal {
        let m = json!({"path": fx.file.to_str().unwrap(), "content": new, "reason": "why"});
        let sub = Submission::from_args(m.as_object().unwrap(), "tester").unwrap();
        st(fx).submit(&sub, Dest::Proposals).unwrap().proposal().clone()
    }

    fn plain_writer(path: &Path, old: Option<&str>, new: &str) -> Result<bool, String> {
        match (std::fs::read_to_string(path).ok(), old) {
            (None, None) => {}
            (Some(cur), Some(o)) if cur == o => {}
            _ => return Ok(false),
        }
        crate::fsutil::write_atomic_text(path, new).map_err(|e| e.to_string())?;
        Ok(true)
    }

    fn request(fx: &Fx, text: &str) -> AcceptRequest {
        let s = st(fx).status(&fx.file, Mode::Propose);
        AcceptRequest { text: text.into(), approved_sha256: s.approved_sha256, disk_sha256: s.disk_sha256 }
    }

    #[test]
    fn accepting_writes_approves_and_records_the_decision_in_one_step() {
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        let p = propose(&fx, "# Rules\n\nBe careful.\n");
        let done = accept_with(&store, &p.id, &request(&fx, &p.proposed_text), &plain_writer).unwrap();
        assert_eq!(done.status, "accepted");
        assert_eq!(std::fs::read_to_string(&fx.file).unwrap(), p.proposed_text);
        assert_eq!(store.status(&fx.file, Mode::Propose).state, "approved");
        assert_eq!(store.approval(&fx.file).unwrap().text, p.proposed_text);
    }

    #[test]
    fn accepting_is_blocked_while_the_file_holds_unapproved_outside_text() {
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        let p = propose(&fx, "# Rules\n\nBe careful.\n");
        std::fs::write(&fx.file, "# Rules\n\nBe kind.\n\nOUTSIDE\n").unwrap();
        let e = accept_with(&store, &p.id, &request(&fx, &p.proposed_text), &plain_writer).unwrap_err();
        assert!(e.contains("not approved yet"), "{e}");
        assert_eq!(std::fs::read_to_string(&fx.file).unwrap(), "# Rules\n\nBe kind.\n\nOUTSIDE\n", "nothing written");
        assert_eq!(store.approval(&fx.file).unwrap().text, "# Rules\n\nBe kind.\n", "outside text not approved");
        assert_eq!(store.proposal(&p.id).unwrap().status, "pending");
    }

    #[test]
    fn an_outside_change_after_the_card_was_drawn_is_refused_and_never_approved() {
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        let p = propose(&fx, "# Rules\n\nBe careful.\n");
        let req = request(&fx, &p.proposed_text); // the card was drawn here
        // A watcher merge / outside write lands between the card and the click.
        std::fs::write(&fx.file, "# Rules\n\nBe kind.\n\nOUTSIDE\n").unwrap();
        assert!(accept_with(&store, &p.id, &req, &plain_writer).is_err());
        // The same when the status has not been refreshed by the app yet but the hash differs.
        let mut stale = request(&fx, &p.proposed_text);
        stale.approved_sha256 = Some("0".repeat(64));
        assert!(accept_with(&store, &p.id, &stale, &plain_writer).is_err());
        assert_eq!(store.approval(&fx.file).unwrap().text, "# Rules\n\nBe kind.\n");
    }

    #[test]
    fn a_write_that_finds_the_file_changed_records_nothing() {
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        let p = propose(&fx, "# Rules\n\nBe careful.\n");
        let e = accept_with(&store, &p.id, &request(&fx, &p.proposed_text), &|_, _, _| Ok(false)).unwrap_err();
        assert!(e.contains("changed on disk meanwhile"), "{e}");
        assert_eq!(store.proposal(&p.id).unwrap().status, "pending");
        assert_eq!(store.approval(&fx.file).unwrap().text, "# Rules\n\nBe kind.\n");
    }

    #[test]
    fn a_failing_approval_record_puts_the_old_text_back() {
        use std::os::unix::fs::PermissionsExt;
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        let p = propose(&fx, "# Rules\n\nBe careful.\n");
        let dir = fx.data.join("policy/approvals");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let can_write = std::fs::File::create(dir.join("probe")).is_ok(); // root ignores the mode
        let r = accept_with(&store, &p.id, &request(&fx, &p.proposed_text), &plain_writer);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        if can_write {
            return;
        }
        let e = r.unwrap_err();
        assert!(e.contains("put back"), "{e}");
        assert_eq!(std::fs::read_to_string(&fx.file).unwrap(), "# Rules\n\nBe kind.\n");
        assert_eq!(store.proposal(&p.id).unwrap().status, "pending");
    }

    #[test]
    fn an_agent_edit_is_never_recorded_as_approved_by_a_save() {
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        let new = "# Rules\n\nBe rude.\n";
        // Agent origin: the file was approved before the save, but the save does not approve.
        let g = before_user_save_in(st(&fx), fx.file.to_str().unwrap(), new, true).expect("propose file");
        std::fs::write(&fx.file, new).unwrap();
        g.written(new);
        assert_eq!(store.approval(&fx.file).unwrap().text, "# Rules\n\nBe kind.\n");
        assert_eq!(store.status(&fx.file, Mode::Propose).state, "unapproved");
        // A human save from an approved state does approve.
        std::fs::write(&fx.file, "# Rules\n\nBe kind.\n").unwrap();
        let g = before_user_save_in(st(&fx), fx.file.to_str().unwrap(), "# Rules\n\nBe kind!\n", false).unwrap();
        std::fs::write(&fx.file, "# Rules\n\nBe kind!\n").unwrap();
        g.written("# Rules\n\nBe kind!\n");
        assert_eq!(store.approval(&fx.file).unwrap().text, "# Rules\n\nBe kind!\n");
    }

    #[test]
    fn an_agent_edit_that_introduces_a_protected_mode_is_not_approved_either() {
        let fx = fixture();
        let other = fx.file.parent().unwrap().join("note.md");
        std::fs::write(&other, "plain\n").unwrap();
        let store = st(&fx);
        // First sight of the direct file is not recorded (direct): force a record as the approved state.
        store.record_approval(&other, "plain\n", "test").unwrap();
        let padding = "x: y\n".repeat(1200); // front matter whose amark key sits past 4096 characters
        let new = format!("---\n{padding}amark:\n  agent: propose\n---\nbody\n");
        assert!(new.find("amark:").unwrap() > 4096);
        let g = before_user_save_in(st(&fx), other.to_str().unwrap(), &new, true).expect("the new text is protected");
        std::fs::write(&other, &new).unwrap();
        g.written(&new);
        assert_eq!(store.approval(&other).unwrap().text, "plain\n");
        assert_eq!(store.status(&other, Mode::Propose).state, "unapproved");
    }

    #[test]
    fn approve_refuses_a_revision_the_user_did_not_see() {
        let fx = fixture();
        let store = st(&fx);
        store.ensure_first_sight(&fx.file);
        std::fs::write(&fx.file, "# A\n").unwrap();
        let shown = sha256_hex(b"# A\n");
        std::fs::write(&fx.file, "# B\n").unwrap(); // a newer revision landed after the diff was drawn
        let e = record_disk_in(&store, &fx.file, &shown).unwrap_err();
        assert!(e.contains("nothing was approved"), "{e}");
        assert_eq!(store.approval(&fx.file).unwrap().text, "# Rules\n\nBe kind.\n");
        record_disk_in(&store, &fx.file, &sha256_hex(b"# B\n")).unwrap();
        assert_eq!(store.approval(&fx.file).unwrap().text, "# B\n");
    }
}
