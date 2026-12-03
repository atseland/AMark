//! The Tauri commands of `src/features/sources/ipc.ts`. Only the app's own webview reaches them
//! (`browser::app_webview_only`): what they do is the user's doing.

use super::{capture, changed, recheck, store, CapturedBy, QuoteCheck, RecheckResult, Source};
use crate::error::{AppError, AppResult};
use std::collections::HashMap;
use tauri::AppHandle;

fn unknown(id: &str) -> AppError {
    AppError::NotFound(format!("no captured source {id}"))
}

/// The user's Capture button.
#[tauri::command]
pub async fn sources_capture(app: AppHandle, tab: Option<u32>) -> AppResult<Source> {
    capture::capture_tab(&app, tab, CapturedBy::User, super::everything()).await.map_err(AppError::Other)
}

#[tauri::command]
pub async fn sources_get(id: String) -> Option<Source> {
    store().get(&id)
}

#[tauri::command]
pub async fn sources_text(id: String) -> AppResult<String> {
    store().text(&id).ok_or_else(|| unknown(&id))
}

#[tauri::command]
pub async fn sources_list(ids: Option<Vec<String>>) -> Vec<Source> {
    store().list(ids.as_deref())
}

#[tauri::command]
pub async fn sources_check_quote(id: String, quote: String) -> AppResult<QuoteCheck> {
    store().check_quote(&id, &quote).ok_or_else(|| unknown(&id))
}

/// `quotes` (optional): per source id, the quotes to look for; without it those on record.
#[tauri::command]
pub async fn sources_recheck(app: AppHandle, ids: Vec<String>, quotes: Option<HashMap<String, Vec<String>>>) -> AppResult<Vec<RecheckResult>> {
    // A re-check the user starts is the user's own visit to those sites.
    for s in store().list(Some(&ids)) {
        if let Ok(u) = tauri::Url::parse(&s.url) {
            crate::browser::mark_visited(&app, &u);
        }
    }
    let jobs = ids.into_iter().map(|id| recheck::Job { quotes: quotes.as_ref().and_then(|q| q.get(&id).cloned()), source_id: id }).collect();
    let done = recheck::run(&app, jobs, CapturedBy::User, super::everything()).await.map_err(AppError::Other)?;
    Ok(done.into_iter().map(|c| c.result).collect())
}

#[tauri::command]
pub async fn sources_last_checks(ids: Vec<String>) -> Vec<RecheckResult> {
    let store = store();
    ids.iter().filter_map(|id| store.last_check(id)).collect()
}

#[tauri::command]
pub async fn sources_delete(app: AppHandle, id: String) -> AppResult<()> {
    if store().delete(&id)? {
        changed(&app, &[id]);
    }
    Ok(())
}
