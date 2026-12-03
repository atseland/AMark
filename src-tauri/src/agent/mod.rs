//! Agent chat: runs the user's own agent (Claude Code) headless and turns its output into chat
//! items.
//!
//! - `provider`: the agents AMark can run, behind one interface (read its notes before adding one):
//!   `provider::claude` (finding/checking the CLI, command line, MCP config, stream-json) and
//!   `provider::child` (the process every provider runs)
//! - `parser`: the `Parsed` events every provider reports, and Claude's stream-json lines -> them
//! - `items`: display items + reducer (what the chat panel renders and what is persisted)
//! - `manager`: process lifecycle, interrupt, shutdown, approvals
//! - `host`: what the agent code needs from the app (Tauri in the app, a stand-in in `parity`)
//! - `briefing`: what every agent is told about AMark
//! - `approvals`: decision logic of the `approve` permission prompt tool, standing permissions
//! - `cards`: what an approval card says (facts, risk tier, scope in words)
//! - `guard_check`: the agent edit policy applied to Claude's own file tools
//! - `shell`: which command lines are read-only beyond doubt (the normal tier for `Bash`)
//! - `message`: user message content (images, attached text), limits, automatic chat title
//! - `store`: SQLite persistence (`agent_sessions`, `agent_messages`)
//! - `turn`: the pure per-session turn / process-generation state machine
//! - `parity` (tests): one scenario suite run against a stub of every provider

pub mod approvals;
pub mod briefing;
pub mod cards;
pub mod guard_check;
pub mod host;
pub mod items;
pub mod manager;
pub mod message;
#[cfg(test)]
mod parity;
pub mod parser;
pub mod provider;
pub mod shell;
pub mod store;
pub mod turn;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use base64::Engine;
use manager::AgentManager;
use provider::{CliStatus, ModelChoice, ProviderId};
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

/// An agent the app can run, as the window names it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: ProviderId,
    pub name: &'static str,
    pub product: &'static str,
    pub install_url: &'static str,
    pub login_command: &'static str,
    pub models: Vec<ModelChoice>,
}

#[tauri::command]
pub fn agent_providers(mgr: Manager<'_>) -> Vec<AgentInfo> {
    mgr.providers
        .iter()
        .map(|p| {
            let d = p.descriptor();
            AgentInfo { id: p.id(), name: d.name, product: d.product, install_url: d.install_url, login_command: d.login_command, models: p.models() }
        })
        .collect()
}

/// The provider a command names; Claude when it names none.
fn named(provider: Option<&str>) -> AppResult<ProviderId> {
    match provider {
        None => Ok(ProviderId::default()),
        Some(p) => ProviderId::parse(p).ok_or_else(|| AppError::Invalid(format!("unknown agent: {p}"))),
    }
}

#[tauri::command]
pub async fn agent_cli_status(mgr: Manager<'_>, provider: Option<String>) -> AppResult<CliStatus> {
    let id = named(provider.as_deref())?;
    let agent = mgr.providers.get(id).ok_or_else(|| AppError::Invalid(format!("AMark cannot run {} yet", id.as_str())))?;
    Ok(agent.status().await)
}

#[tauri::command]
pub async fn agent_sessions_list(db: State<'_, Db>, mgr: Manager<'_>) -> AppResult<SessionsList> {
    Ok(SessionsList { sessions: store::session_list(&db)?, statuses: mgr.statuses() })
}

/// The chats in which the user asked about the thing `needle` names (a change's or comment's key):
/// where the margin finds the thread it shows in that card.
#[tauri::command]
pub async fn agent_sessions_mentioning(db: State<'_, Db>, needle: String) -> AppResult<Vec<String>> {
    store::sessions_mentioning(&db, &needle)
}

#[tauri::command]
pub async fn agent_session_create(app: AppHandle, mgr: Manager<'_>, cwd: Option<String>, model: Option<String>, provider: Option<String>) -> AppResult<store::SessionRow> {
    mgr.create_session(&host::of(&app), named(provider.as_deref())?, cwd, model)
}

#[tauri::command]
pub async fn agent_session_delete(app: AppHandle, mgr: Manager<'_>, session_id: String) -> AppResult<()> {
    mgr.delete_session(&host::of(&app), &session_id).await
}

#[tauri::command]
pub async fn agent_items(app: AppHandle, mgr: Manager<'_>, session_id: String) -> AppResult<Vec<items::Item>> {
    mgr.items(&host::of(&app), &session_id)
}

#[tauri::command]
pub async fn agent_session_rename(app: AppHandle, mgr: Manager<'_>, session_id: String, title: String) -> AppResult<()> {
    mgr.rename_session(&host::of(&app), &session_id, &title)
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
    mgr.send(&host::of(&app), &session_id, manager::Outgoing { text, images, attachments }, model).await
}

#[tauri::command]
pub async fn agent_retry(app: AppHandle, mgr: Manager<'_>, session_id: String, model: Option<String>) -> AppResult<()> {
    let mgr = Arc::clone(&mgr);
    mgr.retry(&host::of(&app), &session_id, model).await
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
    mgr.interrupt(&host::of(&app), &session_id);
}

#[tauri::command]
pub fn agent_approval_respond(app: AppHandle, mgr: Manager<'_>, approval_id: String, choice: String) -> AppResult<bool> {
    let c = approvals::Choice::parse(&choice).ok_or_else(|| AppError::Invalid(format!("bad choice: {choice}")))?;
    Ok(mgr.answer_approval(&host::of(&app), &approval_id, c))
}

/// The standing permissions of a chat (listed in its header).
#[tauri::command]
pub fn agent_permissions(mgr: Manager<'_>, session_id: String) -> Vec<approvals::Permission> {
    mgr.approvals.permissions(&session_id)
}

#[tauri::command]
pub fn agent_permission_revoke(app: AppHandle, mgr: Manager<'_>, session_id: String, permission_id: String) -> bool {
    mgr.revoke_permission(&host::of(&app), &session_id, &permission_id)
}

/// SIGTERM / SIGINT (for example `kill`, or the dev server stopping) must not leave agent children behind.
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
