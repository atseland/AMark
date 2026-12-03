//! Tauri commands. Thin wrappers over `db` and `fs`; all return `AppResult`.

use crate::db::{store, Db};
use crate::sync::LockExt;
use crate::error::AppResult;
use crate::fs as afs;
use crate::PendingOpen;
use serde_json::Value;
use std::path::Path;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

// ---- dialogs ----

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> AppResult<Option<String>> {
    let p = app.dialog().file().set_title("Open Folder").blocking_pick_folder();
    Ok(p.and_then(|p| p.into_path().ok()).map(|p| p.display().to_string()))
}

#[tauri::command]
pub async fn pick_markdown_files(app: AppHandle) -> AppResult<Vec<String>> {
    let p = app
        .dialog()
        .file()
        .set_title("Open")
        .add_filter("Markdown", &["md", "markdown"])
        .blocking_pick_files();
    Ok(p.unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).map(|p| p.display().to_string()).collect())
}

#[tauri::command]
pub async fn save_file_dialog(app: AppHandle, default_name: String, dir: Option<String>) -> AppResult<Option<String>> {
    let mut b = app.dialog().file().set_title("Save").set_file_name(default_name).add_filter("Markdown", &["md", "markdown"]);
    if let Some(d) = dir {
        b = b.set_directory(d);
    }
    Ok(b.blocking_save_file().and_then(|p| p.into_path().ok()).map(|p| p.display().to_string()))
}

// ---- filesystem ----

/// `agent`: for the agent's `list_files`, which never sees AMark's own data (`private_data`).
#[tauri::command]
pub async fn list_dir_tree(root: String, show_ignored: Option<bool>, max_nodes: Option<usize>, agent: Option<bool>) -> AppResult<afs::TreeResult> {
    let (root, show_ignored, max_nodes) = (Path::new(&root), show_ignored.unwrap_or(false), max_nodes.unwrap_or(afs::DEFAULT_MAX_NODES));
    if !agent.unwrap_or(false) {
        return afs::scan_tree(root, show_ignored, max_nodes);
    }
    let boundary = crate::private_data::Boundary::for_agents();
    if boundary.covers_path(root) {
        return Err(crate::error::AppError::Invalid(format!("{} is inside AMark's own private data or an agent's own folder, which is not listed", root.display())));
    }
    afs::scan_tree_skipping(root, show_ignored, max_nodes, move |p| boundary.is_place(p))
}

#[tauri::command]
pub async fn read_file(app: AppHandle, path: String) -> AppResult<afs::FileContent> {
    let f = afs::read_file(Path::new(&path))?;
    // The revision (and identity) the editor opens: the watcher starts from it (renames before the
    // first save are followed, changes between this read and the watch are reported).
    crate::watch::note_read(&app, &path, &f.content);
    Ok(f)
}

#[tauri::command]
pub async fn write_file(app: AppHandle, db: State<'_, Db>, path: String, content: String) -> AppResult<u64> {
    crate::watch::note_write(&app, &path, &content);
    let m = afs::write_atomic(Path::new(&path), &content).inspect_err(|_| crate::watch::forget_write(&app, &path))?;
    crate::watch::note_written(&app, &path);
    store::document_id_for_path(&db, &path)?;
    Ok(m)
}

/// See `fs::write_guarded`: the save path. A refusal (`written: false`) means the file changed on
/// disk since `expected_hash`, and nothing was touched. A vanished file is an error unless
/// `allow_missing`.
#[tauri::command]
pub async fn write_file_if_unchanged(
    app: AppHandle,
    db: State<'_, Db>,
    path: String,
    expected_hash: Option<String>,
    content: String,
    allow_missing: Option<bool>,
    agent_edit: Option<bool>,
) -> AppResult<afs::GuardedWrite> {
    // A `propose` / `comment` file: the user's own save approves the new text, provided the file
    // was in its approved state before (otherwise the "changed outside AMark" banner decides). Text that
    // contains an agent's edit (`agent_edit`, set by the editor for MCP-bridge edits) is never approved by a save.
    let approval = crate::proposals::before_user_save(&path, &content, agent_edit.unwrap_or(false));
    let w = afs::write_guarded(Path::new(&path), expected_hash.as_deref(), allow_missing.unwrap_or(false), &content, &|| {
        crate::watch::note_write(&app, &path, &content)
    })
    .inspect_err(|_| crate::watch::forget_write(&app, &path))?;
    if w.written {
        crate::watch::note_written(&app, &path);
        store::document_id_for_path(&db, &path)?;
        if let Some(g) = approval {
            g.written(&content);
        }
    }
    Ok(w)
}

/// The canonical spelling of a path (symlinks resolved; a not-yet-existing file keeps its name
/// under its canonical parent). Documents are keyed by this.
#[tauri::command]
pub fn canonical_path(path: String) -> String {
    afs::canonical_path(Path::new(&path)).display().to_string()
}

#[tauri::command]
pub async fn create_file(db: State<'_, Db>, path: String, content: Option<String>) -> AppResult<()> {
    afs::create_file(Path::new(&path), &content.unwrap_or_default())?;
    store::document_id_for_path(&db, &path)?;
    Ok(())
}

#[derive(serde::Serialize, Debug, Default)]
pub struct RenameOutcome {
    /// Set when the edit policy needs the user's confirmation first; nothing was done.
    pub confirm: Option<Vec<String>>,
    pub done: bool,
    pub notes: Vec<String>,
}

/// Renames or moves a file or folder from AMark's file tree. Markdown files and folders go through
/// `history` (the same code as `amark mv`): versions, baseline, approvals, the audit reviewed
/// pointer, proposals and recents follow, under the same edit-policy rules. The click in AMark is
/// the user's confirmation; when the policy asks for one, the first call returns `confirm` and the
/// frontend asks before calling again with `confirmed`.
#[tauri::command]
pub async fn rename_path(db: State<'_, Db>, from: String, to: String, confirmed: Option<bool>) -> AppResult<RenameOutcome> {
    let (src, dst) = (std::path::PathBuf::from(&from), std::path::PathBuf::from(&to));
    let meta = std::fs::symlink_metadata(&src).map_err(|_| crate::error::AppError::NotFound(from.clone()))?;
    // Only another spelling of the very same entry may "exist" already (a case-only rename on a
    // case-insensitive volume); never a second file or a hard link.
    if std::fs::symlink_metadata(&dst).is_ok() && !crate::history::same_entry(&src, &dst) {
        return Err(crate::error::AppError::Exists(to));
    }
    let confirmed = confirmed.unwrap_or(false);
    let is_md = meta.is_file() && crate::history::is_markdown(&src) && crate::history::is_markdown(&dst);
    if !meta.file_type().is_symlink() && (meta.is_dir() || is_md) {
        let out = tauri::async_runtime::spawn_blocking(move || -> Result<RenameOutcome, String> {
            let home = crate::history::Home::default_home();
            if meta.is_dir() {
                let plan = crate::history::plan_folder(&src, &dst, &home)?;
                if plan.confirm.is_some() && !confirmed {
                    return Ok(RenameOutcome { confirm: plan.confirm, ..Default::default() });
                }
                let r = crate::history::execute_folder(&plan, &home)?;
                Ok(RenameOutcome { confirm: None, done: true, notes: r.notes })
            } else {
                let plan = crate::history::plan(crate::history::Op::Move, &src, &dst, false, &home)?;
                if plan.confirm.is_some() && !confirmed {
                    return Ok(RenameOutcome { confirm: plan.confirm, ..Default::default() });
                }
                let r = crate::history::execute(&plan, &home)?;
                Ok(RenameOutcome { confirm: None, done: true, notes: r.notes })
            }
        })
        .await
        .map_err(|e| crate::error::AppError::Other(e.to_string()))?
        .map_err(crate::error::AppError::Invalid)?;
        if out.done {
            crate::diag::info("renamed a file or folder from the file tree with its history");
        }
        return Ok(out);
    }
    afs::rename(&src, &dst)?;
    store::document_move(&db, &from, &to)?;
    Ok(RenameOutcome { confirm: None, done: true, notes: Vec::new() })
}

#[tauri::command]
pub async fn trash_path(path: String) -> AppResult<()> {
    afs::trash(Path::new(&path))
}

#[tauri::command]
pub async fn reveal_in_finder(path: String) -> AppResult<()> {
    afs::reveal(Path::new(&path))
}

/// "file", "dir" or "missing".
#[tauri::command]
pub fn path_kind(path: String) -> &'static str {
    match std::fs::metadata(&path) {
        Ok(m) if m.is_dir() => "dir",
        Ok(_) => "file",
        Err(_) => "missing",
    }
}

#[tauri::command]
pub fn document_id(db: State<'_, Db>, path: String) -> AppResult<String> {
    store::document_id_for_path(&db, &path)
}

// ---- preferences ----

#[tauri::command]
pub fn prefs_get(db: State<'_, Db>) -> AppResult<Value> {
    store::prefs_get(&db)
}

#[tauri::command]
pub fn prefs_set(db: State<'_, Db>, patch: Value) -> AppResult<Value> {
    let merged = store::prefs_set(&db, &patch)?;
    crate::tools::apply_prefs(&merged);
    Ok(merged)
}

// ---- recents ----

#[tauri::command]
pub fn recents_list(db: State<'_, Db>, kind: String, limit: Option<usize>) -> AppResult<Vec<store::Recent>> {
    store::recents_list(&db, &kind, limit.unwrap_or(20))
}

#[tauri::command]
pub fn recents_add(app: AppHandle, db: State<'_, Db>, path: String, kind: String) -> AppResult<()> {
    store::recents_add(&db, &path, &kind)?;
    crate::window::refresh_recents(&app);
    Ok(())
}

#[tauri::command]
pub fn recents_remove(app: AppHandle, db: State<'_, Db>, path: String) -> AppResult<()> {
    store::recents_remove(&db, &path)?;
    crate::window::refresh_recents(&app);
    Ok(())
}

#[tauri::command]
pub fn recents_clear(app: AppHandle, db: State<'_, Db>, kind: String) -> AppResult<()> {
    store::recents_clear(&db, &kind)?;
    crate::window::refresh_recents(&app);
    Ok(())
}

// ---- drafts ----

#[tauri::command]
pub fn draft_create(db: State<'_, Db>) -> AppResult<store::Draft> {
    store::draft_create(&db)
}

#[tauri::command]
pub fn draft_save(db: State<'_, Db>, id: String, raw: String) -> AppResult<()> {
    store::draft_save(&db, &id, &raw)
}

#[tauri::command]
pub fn draft_get(db: State<'_, Db>, id: String) -> AppResult<Option<store::Draft>> {
    store::draft_get(&db, &id)
}

#[tauri::command]
pub fn draft_list(db: State<'_, Db>) -> AppResult<Vec<store::Draft>> {
    store::draft_list(&db)
}

#[tauri::command]
pub fn draft_delete(db: State<'_, Db>, id: String) -> AppResult<()> {
    store::draft_delete(&db, &id)
}

// ---- window / workspace state ----

#[tauri::command]
pub fn workspace_get(db: State<'_, Db>) -> AppResult<Value> {
    Ok(store::window_state_get(&db, crate::MAIN_WINDOW)?.0)
}

#[tauri::command]
pub fn workspace_set(db: State<'_, Db>, workspace: Value) -> AppResult<()> {
    store::window_workspace_set(&db, crate::MAIN_WINDOW, &workspace)
}

// ---- open-with / launch args ----

/// Paths handed to the app before the frontend was ready (Finder open, CLI args).
#[tauri::command]
pub fn take_pending_open(state: State<'_, PendingOpen>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock_safe())
}

#[tauri::command]
pub fn app_info() -> Value {
    serde_json::json!({ "name": "AMark", "version": env!("CARGO_PKG_VERSION"), "build": if cfg!(debug_assertions) { "debug" } else { "release" } })
}

/// Called by the frontend after it flushed pending saves in response to `amark://quit-requested`.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.state::<crate::Quitting>().0.store(true, std::sync::atomic::Ordering::SeqCst);
    // A held Dock quit / logout is answered ("yes, terminate"); otherwise exit ourselves.
    if !crate::quit::answer(&app, true) {
        app.exit(0);
    }
}

/// Set by the frontend when it received `amark://quit-requested` and took over the decision (it may
/// show a dialog); the 3 s watchdog in `lib.rs` then no longer force-exits.
pub static QUIT_ACK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The frontend owns the quit decision (`ack = true`), or cancelled it (`ack = false`).
#[tauri::command]
pub fn quit_ack(app: AppHandle, ack: bool) {
    QUIT_ACK.store(ack, std::sync::atomic::Ordering::SeqCst);
    if !ack {
        // "Keep editing": refuse a held Dock quit / logout.
        crate::quit::answer(&app, false);
    }
}

/// Frontend console errors/warnings are forwarded here so they show up in the terminal in dev builds.
#[tauri::command]
pub fn frontend_log(level: String, message: String) {
    if cfg!(debug_assertions) || std::env::var_os("AMARK_LOG_FRONTEND").is_some() {
        eprintln!("[frontend:{level}] {message}");
    }
}

// ---- diagnostics ----

fn os_version() -> String {
    std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".into())
}

/// A plain-text report for bug reports: versions, schema, sizes and counts, tools found, watcher
/// state and the end of the log. No document text, paths below the home folder are shortened to
/// `~`, token-like strings are masked (`diag::redact`).
pub async fn diagnostics_text(app: &AppHandle) -> String {
    let mut out = String::new();
    let mut line = |k: &str, v: String| out.push_str(&format!("{k}: {v}\n"));
    line("AMark", format!("{} ({})", env!("CARGO_PKG_VERSION"), if cfg!(debug_assertions) { "debug" } else { "release" }));
    line("macOS", os_version());
    line("Architecture", std::env::consts::ARCH.into());
    let dir = crate::guard::data_dir();
    let db_size = std::fs::metadata(dir.join("amark.db")).map(|m| m.len()).unwrap_or(0);
    line("Data folder", crate::diag::redact(&dir.display().to_string()));
    line("Database size", format!("{:.1} MB", db_size as f64 / 1_048_576.0));
    if let Some(db) = app.try_state::<Db>() {
        let c = db.conn();
        let v: i64 = c.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap_or(-1);
        line("Schema", format!("v{v} (this build writes v{})", crate::db::schema_version()));
        for (label, table) in [("Documents", "documents"), ("Versions", "snapshots"), ("Chats", "agent_sessions"), ("Chat images", "agent_images"), ("Agent reasons", "agent_reasons")] {
            let n: i64 = c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0)).unwrap_or(-1);
            line(label, n.to_string());
        }
        let integrity: String = c.query_row("PRAGMA quick_check(1)", [], |r| r.get(0)).unwrap_or_else(|e| e.to_string());
        line("Database check", integrity);
    }
    let store = crate::guard::store::Store::default_store();
    line("Open proposals", store.open_proposals().len().to_string());
    line("Queued proposals", store.queue_len().to_string());
    if let Some(w) = app.try_state::<crate::watch::WatchState>() {
        let (files, dirs) = w.counts();
        line("Watcher", format!("{files} files in {dirs} folders"));
    }
    for t in crate::tools::tools_status().await {
        let found = match (&t.path, &t.version) {
            (Some(_), Some(v)) => format!("found ({})", v.lines().next().unwrap_or("").chars().take(60).collect::<String>()),
            (Some(_), None) => "found".into(),
            _ => "not found".into(),
        };
        line(&format!("Tool {}", t.name), found);
    }
    out.push_str("\nRecent log:\n");
    for l in crate::diag::tail(80) {
        out.push_str(&crate::diag::redact(&l));
        out.push('\n');
    }
    out
}

/// Builds the diagnostics report and puts it on the clipboard (Help > Copy Diagnostics).
#[tauri::command]
pub async fn diagnostics_copy(app: AppHandle) -> AppResult<String> {
    use std::io::Write;
    let text = diagnostics_text(&app).await;
    let mut child = std::process::Command::new("/usr/bin/pbcopy").stdin(std::process::Stdio::piped()).spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes())?;
    }
    child.wait()?;
    Ok(text)
}
