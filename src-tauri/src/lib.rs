//! AMark shell: window, menu, database, commands.

mod agent;
mod browser;
mod commands;
mod db;
pub mod diag;
mod error;
mod export;
mod cli;
mod fs;
mod fsutil;
pub mod guard;
mod git;
pub mod history;
#[cfg(test)]
mod history_tests;
#[cfg(test)]
mod perf_tests;
mod images;
mod marker_grammar;
mod source_scheme;
mod mcp;
mod proposals;
mod quit;
pub mod policy;
mod private_data;
mod audit;
mod search;
mod review;
mod snapshot;
mod sources;
mod sync;
mod tools;
mod versions;
mod watch;
mod window;

use std::sync::Mutex;
use crate::sync::LockExt;
use tauri::{Emitter, Manager};

pub const MAIN_WINDOW: &str = "main";
pub const APP_DIR_NAME: &str = "com.atseland.amark";

/// Paths received before the frontend asked for them (Finder open, launch args).
#[derive(Default)]
pub struct PendingOpen(pub Mutex<Vec<String>>);

/// Set once the frontend has flushed pending saves and asked to quit.
#[derive(Default)]
pub struct Quitting(pub std::sync::atomic::AtomicBool);

fn is_openable(arg: &str) -> bool {
    !arg.starts_with('-') && std::path::Path::new(arg).exists()
}

fn queue_open(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    app.state::<PendingOpen>().0.lock_safe().extend(paths);
    // The frontend drains the queue with `take_pending_open` on this signal.
    let _ = app.emit("amark://pending-open", ());
    // `get_window`: with the browser's child webview the main window is no longer a "webview window".
    if let Some(w) = app.get_window(MAIN_WINDOW) {
        window::bring_forward(&w);
    }
}

pub fn run() {
    let mut builder = tauri::Builder::default()
        // Managed before `setup`: Finder "open" events can arrive before the window exists.
        .manage(PendingOpen::default())
        .manage(Quitting::default())
        .manage(images::serve::ImageScope::default())
        .register_uri_scheme_protocol(images::serve::SCHEME, |ctx, request| {
            use tauri::Manager;
            let app = ctx.app_handle();
            let home = app.path().home_dir().ok().map(|h| crate::fs::canonical_path(&h));
            // Only the app's own webview: a page in a browser tab must not be able to probe or show the user's files.
            let served = images::serve::respond_to(ctx.webview_label(), &app.state::<images::serve::ImageScope>(), home.as_deref(), request.uri().path());
            tauri::http::Response::builder()
                .status(served.status)
                .header("Content-Type", served.mime)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(served.body)
                .unwrap_or_default()
        })
        .register_uri_scheme_protocol(source_scheme::SCHEME, |ctx, request| {
            // Screenshots of captured pages, for the app's own webview only (the source viewer).
            // The folder is the one the source store (`sources::store`) writes.
            let served = source_scheme::respond_to(ctx.webview_label(), &guard::data_dir(), request.uri().path());
            tauri::http::Response::builder()
                .status(served.status)
                .header("Content-Type", served.mime)
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(served.body)
                .unwrap_or_default()
        });
    // AMARK_MULTI_INSTANCE=1 (dev only) lets a second copy run, e.g. parallel verification runs.
    if std::env::var_os("AMARK_MULTI_INSTANCE").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            queue_open(app, argv.into_iter().skip(1).filter(|a| is_openable(a)).collect());
            if let Some(w) = app.get_window(MAIN_WINDOW) {
                window::bring_forward(&w);
            }
        }));
    }
    #[allow(unused_mut)]
    let mut app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().data_dir()?.join(APP_DIR_NAME);
            // The app reads the shared approval store, also when started from an agent's shell.
            guard::store::ignore_view_env();
            // First: the log file and the panic hook, so everything after this can be diagnosed.
            diag::init(&dir);
            let database = db::open(&dir.join("amark.db")).map_err(|e| e.to_string())?;
            app.manage(database);
            // External tools: overrides from the preferences, and the login-shell PATH in the background.
            if let Ok(p) = db::store::prefs_get(&app.state::<db::Db>()) {
                tools::apply_prefs(&p);
            }
            tools::warm_up();
            browser::init(app.handle());
            watch::init(app.handle());
            app.manage(agent::manager::AgentManager::new());
            app.manage(std::sync::Arc::new(mcp::bridge::Bridge::default()));
            mcp::start(app.handle()).map_err(|e| format!("could not start the MCP server: {e}"))?;
            cli::start(app.handle()).map_err(|e| format!("could not start the amark CLI endpoint: {e}"))?;
            agent::quit_on_signals(app.handle().clone());
            // Proposals queued by `amark propose` / `amark mcp` while the app was closed.
            proposals::import_queue(app.handle());

            let launch: Vec<String> = std::env::args().skip(1).filter(|a| is_openable(a)).collect();
            app.state::<PendingOpen>().0.lock_safe().extend(launch);

            app.set_menu(window::build_menu(app.handle())?)?;
            window::create_main_window(app.handle())?;
            // Dock quit, logout and shutdown must ask about unsaved text too.
            quit::install(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| {
            let _ = app.emit("amark://command", event.id().0.as_str());
        })
        .invoke_handler(browser::app_webview_only(tauri::generate_handler![
            commands::pick_folder,
            commands::pick_markdown_files,
            commands::save_file_dialog,
            commands::list_dir_tree,
            commands::read_file,
            commands::write_file,
            commands::write_file_if_unchanged,
            commands::canonical_path,
            commands::create_file,
            commands::rename_path,
            commands::trash_path,
            commands::reveal_in_finder,
            commands::path_kind,
            commands::document_id,
            commands::prefs_get,
            commands::prefs_set,
            commands::recents_list,
            commands::recents_add,
            commands::recents_remove,
            commands::recents_clear,
            commands::draft_create,
            commands::draft_save,
            commands::draft_get,
            commands::draft_list,
            commands::draft_delete,
            commands::workspace_get,
            commands::workspace_set,
            commands::take_pending_open,
            commands::app_info,
            commands::quit_app,
            commands::quit_ack,
            commands::frontend_log,
            commands::diagnostics_copy,
            browser::browser_state,
            browser::browser_set_bounds,
            browser::browser_set_visible,
            browser::browser_navigate,
            browser::browser_back,
            browser::browser_forward,
            browser::browser_reload,
            browser::browser_stop,
            browser::browser_open_external,
            browser::browser_link_destination,
            browser::browser_follow_link,
            browser::browser_snapshot_image,
            browser::browser_has_focus,
            browser::browser_focus_main,
            browser::browser_focus_page,
            browser::browser_tab_new,
            browser::browser_tab_close,
            browser::browser_tab_activate,
            browser::browser_find,
            browser::browser_download_respond,
            browser::browser_download_dismiss,
            browser::browser_notice_dismiss,
            browser::browser_auth_respond,
            agent::agent_providers,
            agent::agent_cli_status,
            agent::agent_sessions_list,
            agent::agent_sessions_mentioning,
            agent::agent_session_create,
            agent::agent_session_delete,
            agent::agent_items,
            agent::agent_send,
            agent::agent_interrupt,
            agent::agent_approval_respond,
            agent::agent_permissions,
            agent::agent_permission_revoke,
            agent::agent_session_rename,
            agent::agent_retry,
            agent::agent_image,
            agent::agent_read_image_file,
            mcp::bridge::ui_bridge_respond,
            search::search_names,
            search::search_text_start,
            search::search_cancel,
            search::search_text,
            private_data::private_paths,
            export::export_status,
            export::export_document,
            export::export_pick_path,
            review::os_user_name_cmd,
            review::review_get,
            review::review_set,
            review::overwritten_add_cmd,
            review::overwritten_list_cmd,
            review::overwritten_get_cmd,
            review::conflict_get_cmd,
            review::conflict_set_cmd,
            review::agent_reason_set,
            review::agent_reasons_get,
            review::agent_turn_edits,
            review::review_pending,
            versions::snapshot_create,
            versions::snapshot_list,
            versions::snapshot_get,
            versions::snapshot_rename,
            versions::snapshot_delete,
            git::git_repo,
            git::git_trust,
            git::git_status,
            git::git_log,
            git::git_show,
            git::git_refs,
            git::git_repo_settings_get,
            git::git_repo_settings_set,
            git::actions::git_file_state,
            git::actions::git_stage,
            git::actions::git_unstage,
            git::actions::git_commit,
            git::actions::git_blame,
            proposals::approval_status,
            proposals::approval_get,
            proposals::approval_record_disk,
            proposals::approval_scan,
            proposals::proposals_list,
            proposals::proposals_import,
            proposals::proposal_submit,
            proposals::proposal_decide,
            proposals::proposal_accept,
            proposals::decisions_list,
            sources::commands::sources_capture,
            sources::commands::sources_get,
            sources::commands::sources_text,
            sources::commands::sources_list,
            sources::commands::sources_check_quote,
            sources::commands::sources_recheck,
            sources::commands::sources_last_checks,
            sources::commands::sources_delete,
            policy::commands::policy_mode,
            policy::commands::policy_set_mode,
            audit::audit_state,
            audit::audit_head,
            audit::audit_mark_reviewed,
            audit::audit_reject_commit,
            audit::audit_summary,
            tools::tools_status,
            cli::cli_ui_ready,
            cli::install::cli_install,
            cli::install::cli_install_status,
            watch::watch_paths,
            window::set_menu_checked,
            window::set_menu_label,
            images::image_save,
            images::image_import,
            images::image_fetch_remote,
            images::image_scope_set,
            images::pick_image_file,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building AMark");
    // A background verification run can never become the active app (see `window::background`).
    #[cfg(target_os = "macos")]
    if window::background() {
        app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
    }

    app.run(|handle, event| {
        if let tauri::RunEvent::ExitRequested { api, code: None, .. } = &event {
            // A user quit (last window closed): let the frontend flush pending saves first.
            // (Dock quit and logout come through `quit::install`; the menu item runs in the frontend.)
            if quit::has_main(handle) && !handle.state::<Quitting>().0.load(std::sync::atomic::Ordering::SeqCst) {
                api.prevent_exit();
                quit::ask_frontend(handle);
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(quit::ACK_TIMEOUT);
                    // A frontend that acknowledged owns the decision (dialog open); only a silent one is overruled.
                    if !commands::QUIT_ACK.load(std::sync::atomic::Ordering::SeqCst) {
                        h.exit(0);
                    }
                });
            }
        }
        if let tauri::RunEvent::Exit = &event {
            // No orphan agent processes, and stop the tool server.
            handle.state::<std::sync::Arc<agent::manager::AgentManager>>().shutdown();
            mcp::shutdown(handle);
            browser::shutdown();
            cli::shutdown(handle);
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &event {
            let paths = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.display().to_string())
                .collect();
            queue_open(handle, paths);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (handle, event);
    });
}
