//! Agent chat: runs the user's `claude` CLI headless and turns its stream into chat items.
//!
//! - `parser`: stream-json lines -> `Parsed` events
//! - `items`: display items + reducer (what the chat panel renders and what is persisted)
//! - `manager`: process lifecycle, interrupt, shutdown, approvals
//! - `approvals`: decision logic of the `approve` permission prompt tool, standing permissions
//! - `cards`: what an approval card says (facts, risk tier, scope in words)
//! - `guard_check`: the agent edit policy applied to Claude's own file tools
//! - `shell`: which command lines are read-only beyond doubt (the normal tier for `Bash`)
//! - `message`: user message content (images, attached text), limits, automatic chat title
//! - `process`: finding/checking the CLI, command line, MCP config, briefing
//! - `store`: SQLite persistence (`agent_sessions`, `agent_messages`)
//! - `turn`: the pure per-session turn / process-generation state machine

pub mod approvals;
pub mod cards;
pub mod guard_check;
pub mod items;
pub mod manager;
pub mod message;
pub mod parser;
pub mod process;
pub mod shell;
pub mod store;
pub mod turn;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use base64::Engine;
use manager::AgentManager;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, State};

pub type Manager<'a> = State<'a, Arc<AgentManager>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsList {
    pub sessions: Vec<store::SessionRow>,
    pub statuses: HashMap<String, &'static str>,
}

#[tauri::command]
pub async fn agent_cli_status() -> process::CliStatus {
    process::cli_status().await
}

#[tauri::command]
pub async fn agent_sessions_list(db: State<'_, Db>, mgr: Manager<'_>) -> AppResult<SessionsList> {
    Ok(SessionsList { sessions: store::session_list(&db)?, statuses: mgr.statuses() })
}

#[tauri::command]
pub async fn agent_session_create(app: AppHandle, mgr: Manager<'_>, cwd: Option<String>, model: Option<String>) -> AppResult<store::SessionRow> {
    mgr.create_session(&app, cwd, model)
}

#[tauri::command]
pub async fn agent_session_delete(app: AppHandle, mgr: Manager<'_>, session_id: String) -> AppResult<()> {
    mgr.delete_session(&app, &session_id).await
}

#[tauri::command]
pub async fn agent_items(app: AppHandle, mgr: Manager<'_>, session_id: String) -> AppResult<Vec<items::Item>> {
    mgr.items(&app, &session_id)
}

#[tauri::command]
pub async fn agent_session_rename(app: AppHandle, mgr: Manager<'_>, session_id: String, title: String) -> AppResult<()> {
    mgr.rename_session(&app, &session_id, &title)
}

#[tauri::command]
pub async fn agent_send(
    app: AppHandle,
    mgr: Manager<'_>,
    session_id: String,
    text: String,
    model: Option<String>,
    images: Option<Vec<message::ImageInput>>,
    attachments: Option<Vec<items::Attachment>>,
) -> AppResult<()> {
    let attachments = attachments.unwrap_or_default();
    message::check_attachments(&attachments)?;
    let images: Vec<manager::OutImage> = message::decode_images(&images.unwrap_or_default())?.into_iter().map(|image| manager::OutImage { image, id: None }).collect();
    if text.trim().is_empty() && images.is_empty() && attachments.is_empty() {
        return Err(AppError::Invalid("empty message".into()));
    }
    let mgr = Arc::clone(&mgr);
    mgr.send(&app, &session_id, manager::Outgoing { text, images, attachments }, model).await
}

#[tauri::command]
pub async fn agent_retry(app: AppHandle, mgr: Manager<'_>, session_id: String, model: Option<String>) -> AppResult<()> {
    let mgr = Arc::clone(&mgr);
    mgr.retry(&app, &session_id, model).await
}

/// An image of a chat message as a `data:` URL, for the transcript.
#[tauri::command]
pub async fn agent_image(db: State<'_, Db>, session_id: String, image_id: String) -> AppResult<String> {
    let (mime, bytes) = store::image_get(&db, &session_id, &image_id)?.ok_or_else(|| AppError::NotFound("chat image".into()))?;
    Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// A file dropped on the chat (the window reports file drops as paths). Only images are read; the
/// composer scales them down before sending, so this limit is above the one for a message.
#[tauri::command]
pub async fn agent_read_image_file(path: String) -> AppResult<message::ImageFile> {
    message::read_image_file(std::path::Path::new(&path))
}

#[tauri::command]
pub fn agent_interrupt(app: AppHandle, mgr: Manager<'_>, session_id: String) {
    let mgr = Arc::clone(&mgr);
    mgr.interrupt(&app, &session_id);
}

#[tauri::command]
pub fn agent_approval_respond(app: AppHandle, mgr: Manager<'_>, approval_id: String, choice: String) -> AppResult<bool> {
    let c = approvals::Choice::parse(&choice).ok_or_else(|| AppError::Invalid(format!("bad choice: {choice}")))?;
    Ok(mgr.answer_approval(&app, &approval_id, c))
}

/// The standing permissions of a chat (listed in its header).
#[tauri::command]
pub fn agent_permissions(mgr: Manager<'_>, session_id: String) -> Vec<approvals::Permission> {
    mgr.approvals.permissions(&session_id)
}

#[tauri::command]
pub fn agent_permission_revoke(app: AppHandle, mgr: Manager<'_>, session_id: String, permission_id: String) -> bool {
    mgr.revoke_permission(&app, &session_id, &permission_id)
}

/// SIGTERM / SIGINT (for example `kill`, or the dev server stopping) must not leave `claude` children behind.
pub fn quit_on_signals(app: AppHandle) {
    use tauri::Manager;
    use tokio::signal::unix::{signal, SignalKind};
    tauri::async_runtime::spawn(async move {
        let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) else { return };
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
        app.state::<Arc<AgentManager>>().shutdown();
        app.exit(0);
    });
}
