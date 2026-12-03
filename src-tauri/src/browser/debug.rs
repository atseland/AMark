//! Dev verification: `AMARK_BROWSER_SCRIPT=<file.json>` runs a list of steps 3 s after start and writes
//! `<file>.out.json` (results) next to it. Steps are `BrowserOp` objects (with an optional `tab`)
//! plus `{"op":"sleep","ms":N}`, `{"op":"bounds"}`, `{"op":"save_png","path":"…"}` (screenshot to
//! a file, optional `tab`), `{"op":"save_main_png","path":"…"}`, `{"op":"eval_main","js":"…"}`,
//! `{"op":"main_js","body":"return …"}` (a value from the app's own webview), `{"op":"state"}` (what
//! the panel renders), `tab_new` / `tab_close` / `tab_activate`, `{"op":"find","query":"…"}`,
//! `{"op":"download_respond","allow":bool}`, `{"op":"auth_respond","username":"…","password":"…"}`,
//! `{"op":"command","id":"…"}` (a menu command), `{"op":"user_key","text":"…"}` (keystrokes as if
//! the user typed), `{"op":"user_command","text":"w"}` (the same with Command held),
//! `{"op":"user_keycode","code":97}` (a key without text, such as F6), `{"op":"focus"}` (who has the keyboard), `{"op":"activate"}`, `{"op":"on_top"}`, `{"op":"assume_visible"}`, `{"op":"note","text":"…"}`.
//! `"$ref:<text>"` stands for the ref of the first line containing `<text>` in the last snapshot.

use super::{automation, BrowserOp, DownloadStatus};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, Manager};

pub fn schedule_from_env(app: &AppHandle) {
    let Ok(path) = std::env::var("AMARK_BROWSER_SCRIPT") else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(4)).await;
        let steps: Vec<Value> = match std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()) {
            Some(v) => v,
            None => {
                eprintln!("[amark] cannot read AMARK_BROWSER_SCRIPT {path}");
                return;
            }
        };
        let mut out = Vec::new();
        let mut last_tree = String::new();
        for mut step in steps {
            resolve_refs(&mut step, &last_tree);
            let op = step["op"].as_str().unwrap_or("").to_string();
            let started = std::time::Instant::now();
            let res: Result<Value, String> = match op.as_str() {
                "sleep" => {
                    tokio::time::sleep(Duration::from_millis(step["ms"].as_u64().unwrap_or(500))).await;
                    Ok(Value::Null)
                }
                "note" => Ok(step["text"].clone()),
                "state" => serde_json::to_value(super::refresh_state(&app).await).map_err(|e| e.to_string()),
                "tab_new" => super::browser_tab_new(app.clone()).await.map(|id| json!({"tab": id})).map_err(|e| e.to_string()),
                "tab_close" => super::close_tab(&app, number(&step, "tab")).await.map(|_| Value::Null).map_err(|e| e.to_string()),
                "tab_activate" => super::activate_tab(&app, number(&step, "tab")).await.map(|_| Value::Null).map_err(|e| e.to_string()),
                "find" => super::browser_find(app.clone(), text(&step, "query"), step["backwards"].as_bool().unwrap_or(false), step["fresh"].as_bool().unwrap_or(false))
                    .await
                    .map(|f| serde_json::to_value(f).unwrap_or(Value::Null))
                    .map_err(|e| e.to_string()),
                "navigate_user" => super::browser_navigate(app.clone(), text(&step, "url"), None).await.map(|_| Value::Null).map_err(|e| e.to_string()),
                "set_visible" => super::browser_set_visible(app.clone(), step["visible"].as_bool().unwrap_or(true)).await.map(|_| Value::Null).map_err(|e| e.to_string()),
                "command" => {
                    use tauri::Emitter;
                    app.emit("amark://command", text(&step, "id")).map(|_| Value::Null).map_err(|e| e.to_string())
                }
                "download_respond" => match super::inner(&app, |g| g.downloads.iter().find(|d| d.status == DownloadStatus::Waiting).map(|d| d.id)) {
                    Some(id) => super::browser_download_respond(app.clone(), id, step["allow"].as_bool().unwrap_or(false)).await.map(|_| json!({"id": id})).map_err(|e| e.to_string()),
                    None => Err("no download is waiting".into()),
                },
                "auth_respond" => match super::inner(&app, |g| g.auths.first().map(|a| a.id)) {
                    Some(id) => {
                        super::browser_auth_respond(app.clone(), id, step["username"].as_str().map(str::to_owned), step["password"].as_str().map(str::to_owned));
                        Ok(json!({"id": id}))
                    }
                    None => Err("no sign-in is waiting".into()),
                },
                "main_js" => match app.get_webview(crate::MAIN_WINDOW) {
                    Some(w) => {
                        let (tx, rx) = tokio::sync::oneshot::channel();
                        super::native::call_js(&w, text(&step, "body"), "null".into(), false, move |r| {
                            let _ = tx.send(r);
                        });
                        match tokio::time::timeout(Duration::from_secs(5), rx).await {
                            Ok(Ok(r)) => r.map(Value::String),
                            _ => Err("no answer".into()),
                        }
                    }
                    None => Err("no main webview".into()),
                },
                "activate" | "on_top" if crate::window::background() => Err("refused in a background run (AMARK_BACKGROUND)".into()),
                "activate" => app.get_window(crate::MAIN_WINDOW).ok_or_else(|| "no window".to_string()).and_then(|w| w.set_focus().map(|_| Value::Null).map_err(|e| e.to_string())),
                // Above other windows, so pages count as visible even when the app is not frontmost.
                "on_top" => app.get_window(crate::MAIN_WINDOW).ok_or_else(|| "no window".to_string()).and_then(|w| w.set_always_on_top(step["on"].as_bool().unwrap_or(true)).map(|_| Value::Null).map_err(|e| e.to_string())),
                // For runs on a locked or covered screen: WebKit treats every view as visible.
                "assume_visible" => assume_visible(&app).await,
                "focus" => focus_report(&app).await,
                "user_key" => user_keys(&app, &text(&step, "text"), false).await,
                "user_command" => user_keys(&app, &text(&step, "text"), true).await,
                "user_keycode" => user_keycode(&app, u16::try_from(step["code"].as_u64().unwrap_or(0)).unwrap_or(0)).await,
                "bounds" => app
                    .get_webview(&super::label_of(super::active_id(&app)))
                    .ok_or_else(|| "no webview".to_string())
                    .and_then(|w| w.bounds().map_err(|e| e.to_string()))
                    .map(|b| {
                        let sf = app.get_window(crate::MAIN_WINDOW).and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
                        let p = b.position.to_logical::<f64>(sf);
                        let s = b.size.to_logical::<f64>(sf);
                        json!({"x": p.x, "y": p.y, "width": s.width, "height": s.height})
                    }),
                "eval_main" => match app.get_webview(crate::MAIN_WINDOW) {
                    Some(w) => w.eval(step["js"].as_str().unwrap_or("")).map(|_| Value::Null).map_err(|e| e.to_string()),
                    None => Err("no main webview".into()),
                },
                "save_main_png" => {
                    let p = step["path"].as_str().unwrap_or("/tmp/amark-main.png").to_string();
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    if let Some(w) = app.get_webview(crate::MAIN_WINDOW) {
                        crate::snapshot::snapshot_webview_png(&w, move |r| {
                            let _ = tx.send(r);
                        });
                    }
                    match tokio::time::timeout(Duration::from_secs(10), rx).await.map_err(|_| "timed out".to_string()).and_then(|r| r.map_err(|e| e.to_string())) {
                        Ok(Ok(bytes)) => std::fs::write(&p, &bytes).map(|_| json!({"path": p, "bytes": bytes.len()})).map_err(|e| e.to_string()),
                        Ok(Err(e)) => Err(e),
                        Err(e) => Err(e),
                    }
                }
                "save_png" => match automation::run_on(&app, tab_of(&step), BrowserOp::Screenshot).await {
                    Ok(v) => {
                        use base64::Engine;
                        let bytes = base64::engine::general_purpose::STANDARD.decode(v["png_base64"].as_str().unwrap_or("")).unwrap_or_default();
                        let p = step["path"].as_str().unwrap_or("/tmp/amark-browser.png");
                        std::fs::write(p, &bytes).map_err(|e| e.to_string()).map(|_| json!({"path": p, "bytes": bytes.len(), "width": v["width"], "height": v["height"]}))
                    }
                    Err(e) => Err(serde_json::to_string(&e).unwrap_or_default()),
                },
                _ => match serde_json::from_value::<BrowserOp>(step.clone()) {
                    Ok(bop) => automation::run_on(&app, tab_of(&step), bop).await.map_err(|e| serde_json::to_string(&e).unwrap_or_default()),
                    Err(e) => Err(format!("bad step: {e}")),
                },
            };
            if let Ok(v) = &res {
                if let Some(t) = v["tree"].as_str() {
                    last_tree = t.to_string();
                }
            }
            let mut entry = json!({"step": step, "ms": started.elapsed().as_millis() as u64});
            match res {
                Ok(v) => entry["result"] = v,
                Err(e) => entry["error"] = json!(e),
            }
            out.push(entry);
            let _ = std::fs::write(format!("{path}.out.json"), serde_json::to_string_pretty(&out).unwrap_or_default());
        }
        eprintln!("[amark] browser script finished");
    });
}

fn tab_of(step: &Value) -> Option<u32> {
    step["tab"].as_u64().and_then(|t| u32::try_from(t).ok())
}

fn number(step: &Value, key: &str) -> u32 {
    step[key].as_u64().and_then(|t| u32::try_from(t).ok()).unwrap_or(0)
}

fn text(step: &Value, key: &str) -> String {
    step[key].as_str().unwrap_or("").to_owned()
}

#[cfg(target_os = "macos")]
async fn focus_report(app: &AppHandle) -> Result<Value, String> {
    let main = app.get_webview(crate::MAIN_WINDOW).ok_or("no main webview")?;
    super::native::with_view(&main, |w| match w.window() {
        Some(win) => json!({"holder": super::events::focused_tab(&win).map_or("app".to_string(), super::label_of), "keyWindow": win.isKeyWindow()}),
        None => Value::Null,
    })
    .await
    .ok_or_else(|| "no answer".into())
}

#[cfg(target_os = "macos")]
async fn assume_visible(app: &AppHandle) -> Result<Value, String> {
    use objc2::runtime::Bool;
    let mut done = Vec::new();
    for (label, wv) in app.webviews() {
        let ok = super::native::with_view(&wv, |w| {
            // SAFETY: a private setter, called only when the view has it.
            unsafe {
                let has: Bool = objc2::msg_send![w, respondsToSelector: objc2::sel!(_setWindowOcclusionDetectionEnabled:)];
                if has.as_bool() {
                    let _: () = objc2::msg_send![w, _setWindowOcclusionDetectionEnabled: Bool::NO];
                }
                // WebKit re-reads the visibility when the view comes back.
                if !w.isHidden() {
                    w.setHidden(true);
                    w.setHidden(false);
                }
                has.as_bool()
            }
        })
        .await;
        done.push(json!({"view": label, "ok": ok}));
    }
    Ok(Value::Array(done))
}

#[cfg(not(target_os = "macos"))]
async fn assume_visible(_: &AppHandle) -> Result<Value, String> {
    Err("macOS only".into())
}

#[cfg(target_os = "macos")]
async fn user_keys(app: &AppHandle, text: &str, command: bool) -> Result<Value, String> {
    let main = app.get_webview(crate::MAIN_WINDOW).ok_or("no main webview")?;
    for c in text.chars() {
        let key = super::input::char_key(c);
        super::native::with_view(&main, move |w| {
            if let Some(win) = w.window() {
                super::events::post_user_key(&win, &key, command);
            }
        })
        .await
        .ok_or("no answer")?;
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    Ok(Value::Null)
}

#[cfg(target_os = "macos")]
async fn user_keycode(app: &AppHandle, code: u16) -> Result<Value, String> {
    let main = app.get_webview(crate::MAIN_WINDOW).ok_or("no main webview")?;
    super::native::with_view(&main, move |w| {
        if let Some(win) = w.window() {
            // NSF6FunctionKey and its neighbours: the character such a key carries.
            let carried = if code == 97 { "\u{f709}".to_string() } else { String::new() };
            let key = super::input::NativeKey { characters: carried.clone(), unshifted: carried, key_code: code, shift: false, function: true };
            super::events::post_user_key(&win, &key, false);
        }
    })
    .await
    .map(|_| Value::Null)
    .ok_or_else(|| "no answer".into())
}

#[cfg(not(target_os = "macos"))]
async fn user_keycode(_: &AppHandle, _: u16) -> Result<Value, String> {
    Err("macOS only".into())
}

#[cfg(not(target_os = "macos"))]
async fn focus_report(_: &AppHandle) -> Result<Value, String> {
    Err("macOS only".into())
}

#[cfg(not(target_os = "macos"))]
async fn user_keys(_: &AppHandle, _: &str, _: bool) -> Result<Value, String> {
    Err("macOS only".into())
}

/// `"$ref:<text>"` in a step becomes the `ref` of the first tree line containing `<text>`.
fn resolve_refs(step: &mut Value, tree: &str) {
    if let Value::Object(map) = step {
        for v in map.values_mut() {
            if let Some(needle) = v.as_str().and_then(|s| s.strip_prefix("$ref:")).map(str::to_owned) {
                let found = tree.lines().find(|l| l.contains(&needle)).and_then(|l| {
                    let i = l.find("[ref=")? + 5;
                    Some(l[i..].split(']').next()?.to_string())
                });
                *v = json!(found.unwrap_or_else(|| format!("no-ref-for:{needle}")));
            }
        }
    }
}
