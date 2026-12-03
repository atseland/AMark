//! The source trail (M5c): captured pages, the quote check, the citation footnotes and re-checks.
//!
//! `model/` is the plain-Rust part (store, matcher, footnote grammar, statuses), also compiled into
//! the `amark` command line tool. The rest needs the app: reading a page from a browser tab
//! (`capture.rs`), reading it again in a background tab (`recheck.rs`), the Tauri commands of
//! `src/features/sources/ipc.ts` (`commands.rs`) and the agent's tools (`tools.rs`).

mod model;

pub mod capture;
pub mod commands;
pub mod grant;
pub mod recheck;
pub mod tools;

pub use model::*;

use tauri::{AppHandle, Emitter};

pub const CHANGED_EVENT: &str = "amark://sources-changed";

/// Tells the app's views that these sources were captured, re-checked or deleted.
pub fn changed(app: &AppHandle, ids: &[String]) {
    let _ = app.emit(CHANGED_EVENT, serde_json::json!({ "ids": ids }));
}

pub fn store() -> Store {
    Store::default_store()
}

/// Which sites the one asking may read (`mcp::policy::site_of` names): everything for the user,
/// the sites allowed for its chat for an agent.
pub type MayRead = std::sync::Arc<dyn Fn(&str) -> bool + Send + Sync>;

pub fn everything() -> MayRead {
    std::sync::Arc::new(|_| true)
}
