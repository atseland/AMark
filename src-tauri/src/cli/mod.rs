//! The server side of the `amark` command line tool (`src/bin/amark-cli.rs`).
//!
//! A second, separate HTTP listener on 127.0.0.1:<random port> with its own random token (the
//! MCP server's tokens do not work here and these do not work there). Port and token are written
//! to the endpoint discovery file (mode 0600), which the CLI reads; the file is removed on quit
//! (only if it still names this process, so two instances do not delete each other's file).
//!
//! The endpoints are read-only except `open` (and the two around `amark cp` / `mv`, which only
//! save open documents and follow a move the CLI has done). Each one is answered by the frontend through the UI
//! bridge (`cli_<name>` handlers in `src/bridge/cliHandlers.ts`), because the review model, the
//! diff code and the document store live there.

pub mod install;

use crate::mcp::bridge::Bridge;
use axum::{
    body::Bytes,
    extract::{Path as UrlPath, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;

pub const ENDPOINT_SCHEMA: &str = "amark.endpoint/1";

/// `~/Library/Application Support/com.atseland.amark/endpoint.json` (`AMARK_ENDPOINT_FILE` overrides, for tests).
pub fn endpoint_path(home: &std::path::Path) -> PathBuf {
    if let Some(p) = std::env::var_os("AMARK_ENDPOINT_FILE") {
        return PathBuf::from(p);
    }
    home.join("Library/Application Support").join(crate::APP_DIR_NAME).join("endpoint.json")
}

struct CliState {
    app: AppHandle,
    token: String,
}

fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn require_token(State(st): State<Arc<CliState>>, req: Request, next: Next) -> Result<Response, StatusCode> {
    let ok = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| same(t, &st.token));
    if ok {
        Ok(next.run(req).await)
    } else {
        Err(StatusCode::UNAUTHORIZED)
    }
}

fn json_response(status: StatusCode, v: Value) -> Response {
    (status, [(header::CONTENT_TYPE, "application/json")], v.to_string()).into_response()
}

/// `amark sources --check`: the user's re-check of the quotes `{citations: [{source_id, quote}]}`.
/// Done here, not by the frontend; the answer holds statuses and ids, never page text.
async fn check_sources(app: &AppHandle, args: &Value) -> Response {
    let wanted: Vec<(&str, &str)> = args["citations"].as_array().into_iter().flatten().filter_map(|c| c["source_id"].as_str().zip(c["quote"].as_str())).collect();
    match crate::sources::tools::check_quotes(app, &wanted, crate::sources::CapturedBy::User, crate::sources::everything()).await {
        Ok(results) => json_response(StatusCode::OK, json!({"ok": true, "result": {"results": results}})),
        Err(e) => json_response(StatusCode::UNPROCESSABLE_ENTITY, json!({"ok": false, "error": e})),
    }
}

/// The CLI command -> UI bridge tool. Anything else is 404.
pub fn tool_for(cmd: &str) -> Option<&'static str> {
    Some(match cmd {
        "documents" => "cli_documents",
        "review" => "cli_review",
        "versions" => "cli_versions",
        "show" => "cli_show",
        "diff" => "cli_diff",
        "open" => "cli_open",
        "propose" => "cli_propose",
        // `amark cp` / `mv`: save the two files first, then follow the move. The app never does it itself.
        "prepare_transfer" => "cli_prepare_transfer",
        "transferred" => "cli_transferred",
        _ => return None,
    })
}

async fn identity() -> Response {
    json_response(StatusCode::OK, json!({"app": "AMark", "version": env!("CARGO_PKG_VERSION"), "pid": std::process::id()}))
}

async fn command(State(st): State<Arc<CliState>>, UrlPath(cmd): UrlPath<String>, body: Bytes) -> Response {
    let tool = tool_for(&cmd);
    if tool.is_none() && cmd != "check_sources" {
        return json_response(StatusCode::NOT_FOUND, json!({"ok": false, "error": format!("unknown command '{cmd}'")}));
    }
    let args: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v @ Value::Object(_)) => v,
            _ => return json_response(StatusCode::BAD_REQUEST, json!({"ok": false, "error": "the request body must be a JSON object"})),
        }
    };
    if cmd == "check_sources" {
        return check_sources(&st.app, &args).await;
    }
    if cmd == "open" {
        // Bring the window forward; the frontend opens the documents.
        // `get_window`, not `get_webview_window`: once the browser panel has added a child webview,
        // Tauri no longer reports the main window as a webview window.
        if let Some(w) = st.app.get_window(crate::MAIN_WINDOW) {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
    // Right after a launch the window may still be loading: give it a moment before asking.
    let ready = st.app.state::<UiReady>();
    for _ in 0..200 {
        if ready.0.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let bridge = st.app.state::<Arc<Bridge>>();
    match bridge.request_app(&st.app, tool.unwrap_or_default(), args, Duration::from_secs(40)).await {
        Ok(v) => json_response(StatusCode::OK, json!({"ok": true, "result": v})),
        Err(e) => json_response(StatusCode::UNPROCESSABLE_ENTITY, json!({"ok": false, "error": e})),
    }
}

pub fn router(app: AppHandle, token: String, port: u16) -> Router {
    let st = Arc::new(CliState { app, token });
    Router::new()
        .route("/cli/v1/identity", get(identity))
        .route("/cli/v1/{cmd}", post(command))
        .layer(middleware::from_fn_with_state(st.clone(), require_token))
        // Outermost: never a web page, never another host name (see `mcp::auth::refuse_non_local`).
        .layer(middleware::from_fn_with_state(port, crate::mcp::auth::local_only))
        .with_state(st)
}

/// Set by the frontend once its bridge listener is registered: a request sent earlier would be lost.
#[derive(Default)]
pub struct UiReady(pub std::sync::atomic::AtomicBool);

#[tauri::command]
pub fn cli_ui_ready(ready: tauri::State<'_, UiReady>) {
    ready.0.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// Endpoint path, shutdown token, and the bearer token this instance wrote (to recognise its own file).
pub struct EndpointFile(pub PathBuf, pub CancellationToken, pub String);

/// Writes `body` to `path` through an exclusively created random temp file (`O_EXCL | O_NOFOLLOW`,
/// mode 0600, in the same folder) and renames it into place: a pre-planted file or symlink at a
/// predictable temp name cannot redirect the write, and a symlink at `path` is replaced, not followed.
#[cfg(unix)]
fn write_private_atomic(path: &std::path::Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(std::path::Path::new("."));
    std::fs::create_dir_all(dir)?;
    for _ in 0..8 {
        let tmp = dir.join(format!(".endpoint.{}.tmp", uuid::Uuid::new_v4().simple()));
        let opened = std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o600).open(&tmp);
        let mut f = match opened {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        let done = f.write_all(body).and_then(|_| f.sync_all()).and_then(|_| std::fs::rename(&tmp, path));
        if done.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        return done;
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "could not create a private temp file"))
}

/// Binds the listener, serves in the background and writes the endpoint file. Call from `setup`.
pub fn start(app: &AppHandle) -> std::io::Result<()> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let token = crate::mcp::auth::random_token();
    let ct = CancellationToken::new();
    let router = router(app.clone(), token.clone(), port);
    let serve_ct = ct.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::from_std(listener) else {
            crate::diag::error("the CLI endpoint could not take its listener");
            return;
        };
        let stopping = serve_ct.clone();
        let r = axum::serve(listener, router).with_graceful_shutdown(async move { serve_ct.cancelled().await }).await;
        // Handler panics end only their own connection (hyper); the server itself ending early is logged.
        if !stopping.is_cancelled() {
            crate::diag::error(&format!("the CLI endpoint stopped unexpectedly: {r:?}"));
        }
    });
    let path = endpoint_path(&crate::tools::home_dir());
    let body = json!({
        "schema": ENDPOINT_SCHEMA,
        "url": format!("http://127.0.0.1:{port}"),
        "token": token,
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
    });
    write_private_atomic(&path, body.to_string().as_bytes())?;
    app.manage(UiReady::default());
    app.manage(EndpointFile(path, ct, token));
    Ok(())
}

/// Stops the listener and removes the endpoint file when it is still ours.
pub fn shutdown(app: &AppHandle) {
    let Some(f) = app.try_state::<EndpointFile>() else { return };
    f.1.cancel();
    remove_if_ours(&f.0, std::process::id(), &f.2);
}

/// Removes the endpoint file only when it still holds this instance's pid *and* token (a newer
/// instance may have replaced it). The read-compare-unlink sequence has a small window in which
/// another instance could write its own file between the check and the unlink; that is accepted
/// (the loser's CLI then reports "AMark is not running" until the next launch rewrites it).
pub fn remove_if_ours(path: &std::path::Path, pid: u32, token: &str) {
    let ours = std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .is_some_and(|v| v.get("pid").and_then(Value::as_u64) == Some(u64::from(pid)) && v.get("token").and_then(Value::as_str) == Some(token));
    if ours {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn maps_commands_to_bridge_tools() {
        assert_eq!(tool_for("review"), Some("cli_review"));
        assert_eq!(tool_for("open"), Some("cli_open"));
        assert_eq!(tool_for("propose"), Some("cli_propose"));
        assert_eq!(tool_for("rm"), None);
        assert_eq!(tool_for("identity"), None);
    }

    #[test]
    fn endpoint_file_is_private_and_removed_only_by_its_owner() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("sub/endpoint.json");
        write_private_atomic(&p, br#"{"pid": 4242, "token": "t1"}"#).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        remove_if_ours(&p, 1, "t1");
        assert!(p.exists(), "another process's file stays");
        remove_if_ours(&p, 4242, "other-token");
        assert!(p.exists(), "same pid (reused), different instance token: stays");
        remove_if_ours(&p, 4242, "t1");
        assert!(!p.exists());
    }

    #[test]
    fn endpoint_write_ignores_planted_temp_names_and_symlinks() {
        let d = tempfile::tempdir().unwrap();
        let victim = d.path().join("victim.txt");
        std::fs::write(&victim, "keep").unwrap();
        // The old scheme used a predictable temp name next to the file; plant a symlink there.
        let p = d.path().join("endpoint.json");
        std::os::unix::fs::symlink(&victim, d.path().join(format!("endpoint.json.tmp{}", std::process::id()))).unwrap();
        // A symlink at the destination is replaced by the new file, not written through.
        std::os::unix::fs::symlink(&victim, &p).unwrap();
        write_private_atomic(&p, br#"{"pid":1,"token":"t"}"#).unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
        assert!(!std::fs::symlink_metadata(&p).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        let leftovers: Vec<_> = std::fs::read_dir(d.path()).unwrap().filter_map(Result::ok).filter(|e| e.file_name().to_string_lossy().starts_with(".endpoint.")).collect();
        assert!(leftovers.is_empty(), "no temp file is left behind");
    }

    #[test]
    fn tokens_compare_exactly() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "abcd"));
    }
}
