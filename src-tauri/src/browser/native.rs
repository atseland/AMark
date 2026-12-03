//! Thin WKWebView layer: navigation state, history actions, `callAsyncJavaScript`, find, real
//! input events, the keyboard-focus guard and off-screen snapshots.
//! Everything here must run on the main thread, which is where `Webview::with_webview` runs closures.

use super::input::{NativeKey, TypePlan};
use crate::sync::LockExt;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{Runtime, Webview};

/// What the browser chrome shows. Read straight from `WKWebView` properties.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNav {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

#[derive(Debug, Clone, Copy)]
pub enum HistoryAction {
    Back,
    Forward,
    Reload,
    Stop,
}

pub type JsResult = Result<String, String>;

/// Remembers where the app's caret is (run in the app's own webview, isolated world).
#[cfg(target_os = "macos")]
const SAVE_CARET: &str = r#"
const el = document.activeElement, s = getSelection();
const field = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
globalThis.__amarkCaret = !el || el === document.body ? null
  : field ? { el, start: el.selectionStart, end: el.selectionEnd }
  : s.rangeCount && el.contains(s.anchorNode) ? { el, a: s.anchorNode, ao: s.anchorOffset, f: s.focusNode, fo: s.focusOffset }
  : null;
"#;

/// Puts it back, if the same element still has the focus.
#[cfg(target_os = "macos")]
const RESTORE_CARET: &str = r#"
const c = globalThis.__amarkCaret;
globalThis.__amarkCaret = null;
if (!c || !c.el.isConnected || document.activeElement !== c.el) return;
if (c.start !== undefined) {
  if (c.start !== null && (c.el.selectionStart !== c.start || c.el.selectionEnd !== c.end)) c.el.setSelectionRange(c.start, c.end);
  return;
}
if (!c.a.isConnected || !c.f.isConnected) return;
const s = getSelection();
if (s.anchorNode === c.a && s.anchorOffset === c.ao && s.focusNode === c.f && s.focusOffset === c.fo) return;
try { s.setBaseAndExtent(c.a, c.ao, c.f, c.fo); } catch (e) { /* the text changed */ }
"#;
type Slot<T> = std::sync::Arc<std::sync::Mutex<Option<Box<dyn FnOnce(T) + Send>>>>;

fn slot<T>(f: impl FnOnce(T) + Send + 'static) -> Slot<T> {
    std::sync::Arc::new(std::sync::Mutex::new(Some(Box::new(f))))
}

fn finish<T>(s: &Slot<T>, v: T) {
    if let Some(cb) = s.lock_safe().take() {
        cb(v);
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSView;
    use objc2_foundation::{NSDictionary, NSError, NSString};
    use crate::browser::events;
    use objc2_web_kit::{WKContentWorld, WKFindConfiguration, WKFindResult, WKWebView};
    use tauri::Manager;

    fn wk(inner: *mut std::ffi::c_void) -> &'static WKWebView {
        // SAFETY: `PlatformWebview::inner()` is the WKWebView pointer on macOS; it outlives the closure.
        unsafe { &*(inner as *const WKWebView) }
    }

    pub fn read_nav<R: Runtime>(wv: &Webview<R>, done: impl FnOnce(Option<NativeNav>) + Send + 'static) {
        let s = slot(done);
        let s2 = s.clone();
        let res = wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            // SAFETY: main thread, plain property reads.
            let nav = unsafe {
                NativeNav {
                    url: w.URL().and_then(|u| u.absoluteString()).map(|s| s.to_string()).unwrap_or_default(),
                    title: w.title().map(|s| s.to_string()).unwrap_or_default(),
                    loading: w.isLoading(),
                    progress: w.estimatedProgress(),
                    can_go_back: w.canGoBack(),
                    can_go_forward: w.canGoForward(),
                }
            };
            finish(&s, Some(nav));
        });
        if res.is_err() {
            finish(&s2, None);
        }
    }

    pub fn history<R: Runtime>(wv: &Webview<R>, action: HistoryAction) {
        let _ = wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            // SAFETY: main thread.
            unsafe {
                match action {
                    HistoryAction::Back => drop(w.goBack()),
                    HistoryAction::Forward => drop(w.goForward()),
                    HistoryAction::Reload => drop(w.reload()),
                    HistoryAction::Stop => w.stopLoading(),
                }
            }
        });
    }

    /// Loads `url` past the HTTP cache: what the server says now (the source re-check).
    pub fn load_fresh<R: Runtime>(wv: &Webview<R>, url: &str) {
        let url = url.to_owned();
        let _ = wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            let Some(url) = objc2_foundation::NSURL::URLWithString(&NSString::from_str(&url)) else { return };
            let request = objc2_foundation::NSURLRequest::requestWithURL_cachePolicy_timeoutInterval(&url, objc2_foundation::NSURLRequestCachePolicy::ReloadIgnoringLocalCacheData, 30.0);
            // SAFETY: main thread; the request lives for the call.
            drop(unsafe { w.loadRequest(&request) });
        });
    }

    /// Makes this webview the window's first responder: the keyboard is then the page's.
    pub fn focus<R: Runtime>(wv: &Webview<R>, done: impl FnOnce(bool) + Send + 'static) {
        let s = slot(done);
        let s2 = s.clone();
        let res = wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            let focused = w.window().is_some_and(|win| win.makeFirstResponder(Some(w)));
            finish(&s, focused);
        });
        if res.is_err() {
            finish(&s2, false);
        }
    }

    /// Whether the keyboard focus (first responder) is inside this webview.
    pub fn has_focus<R: Runtime>(wv: &Webview<R>, done: impl FnOnce(bool) + Send + 'static) {
        let s = slot(done);
        let s2 = s.clone();
        let res = wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            let focused = w
                .window()
                .and_then(|win| win.firstResponder())
                .and_then(|r| r.downcast::<NSView>().ok())
                .is_some_and(|v| v.isDescendantOf(w));
            finish(&s, focused);
        });
        if res.is_err() {
            finish(&s2, false);
        }
    }

    /// `callAsyncJavaScript` with a JSON string argument `payload`; the body can `return` a value.
    /// `isolated` selects the client content world (shares the DOM, not the page's JS globals);
    /// otherwise the page world is used. Resolves to the returned value as a string ("null" if none).
    pub fn call_js<R: Runtime>(wv: &Webview<R>, body: String, payload: String, isolated: bool, done: impl FnOnce(JsResult) + Send + 'static) {
        let s = slot(done);
        let s2 = s.clone();
        let res = wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            // SAFETY: main thread; objects are created and consumed inside this closure.
            unsafe {
                let mtm = objc2::MainThreadMarker::new_unchecked();
                let body = NSString::from_str(&body);
                let key = NSString::from_str("payload");
                let val = NSString::from_str(&payload);
                let val_obj: &AnyObject = &val;
                let args: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_slices(&[&*key], &[val_obj]);
                let world = if isolated { WKContentWorld::defaultClientWorld(mtm) } else { WKContentWorld::pageWorld(mtm) };
                let s_cb = s.clone();
                let block = RcBlock::new(move |result: *mut AnyObject, err: *mut NSError| {
                    if !err.is_null() {
                        let e = &*err;
                        let mut msg = e.localizedDescription().to_string();
                        let info = e.userInfo();
                        let k = NSString::from_str("WKJavaScriptExceptionMessage");
                        if let Some(m) = info.objectForKey(&k) {
                            if let Some(ms) = m.downcast_ref::<NSString>() {
                                msg = ms.to_string();
                            }
                        }
                        return finish(&s_cb, Err(msg));
                    }
                    if result.is_null() {
                        return finish(&s_cb, Ok("null".into()));
                    }
                    let obj = &*result;
                    match obj.downcast_ref::<NSString>() {
                        Some(st) => finish(&s_cb, Ok(st.to_string())),
                        None => finish(&s_cb, Ok("null".into())),
                    }
                });
                w.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(&body, Some(&args), None, &world, Some(&block));
            }
        });
        if let Err(e) = res {
            finish(&s2, Err(e.to_string()));
        }
    }

    /// Runs `f` on the main thread with the `WKWebView` and returns its result.
    pub async fn with_view<R: Runtime, T: Send + 'static>(wv: &Webview<R>, f: impl FnOnce(&WKWebView) -> T + Send + 'static) -> Option<T> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        wv.with_webview(move |pv| {
            let _ = tx.send(f(wk(pv.inner())));
        })
        .ok()?;
        tokio::time::timeout(Duration::from_secs(5), rx).await.ok()?.ok()
    }

    /// Starts a keyboard-focus hold (see `events.rs`); returns whether [`release_focus`] is owed.
    /// First waits (briefly) for a pause in the user's typing, and notes where the app's caret is.
    pub async fn hold_focus<R: Runtime>(wv: &Webview<R>) -> bool {
        let start = std::time::Instant::now();
        while start.elapsed() < Duration::from_secs(4) && with_view(wv, events::key_in_flight).await == Some(true) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if with_view(wv, |_| events::holding()).await == Some(false) {
            app_caret(wv, SAVE_CARET).await;
        }
        with_view(wv, events::hold_focus).await.unwrap_or(false)
    }

    /// Ends a hold. WebKit does not always keep the caret of a view that lost the keyboard for a
    /// moment, so the app's caret is put back unless the user has moved it themselves.
    pub async fn release_focus<R: Runtime>(wv: &Webview<R>) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        // On the app handle: this must run even if the tab was closed meanwhile.
        let _ = wv.app_handle().run_on_main_thread(move || {
            let _ = tx.send(events::release_focus());
        });
        if tokio::time::timeout(Duration::from_secs(5), rx).await.ok().and_then(Result::ok) == Some(true) {
            // After the editor's own handling of the returning focus.
            tokio::time::sleep(Duration::from_millis(60)).await;
            app_caret(wv, RESTORE_CARET).await;
        }
    }

    /// Runs one of the caret scripts in the app's own webview.
    async fn app_caret<R: Runtime>(wv: &Webview<R>, script: &str) {
        let Some(main) = wv.app_handle().get_webview(crate::MAIN_WINDOW) else { return };
        let (tx, rx) = tokio::sync::oneshot::channel();
        call_js(&main, script.to_owned(), "null".into(), true, move |_| {
            let _ = tx.send(());
        });
        let _ = tokio::time::timeout(Duration::from_secs(2), rx).await;
    }

    /// Can real keyboard events be used now? `Err` says why not.
    pub async fn keyboard_free<R: Runtime>(wv: &Webview<R>) -> Result<(), String> {
        match with_view(wv, events::user_is_typing).await {
            Some(false) => Ok(()),
            Some(true) => Err("the user is typing in AMark".into()),
            None => Err("the page view did not answer".into()),
        }
    }

    pub async fn click<R: Runtime>(wv: &Webview<R>, x: f64, y: f64) -> Result<(), String> {
        with_view(wv, move |w| events::click(w, x, y)).await.unwrap_or_else(|| Err("the page view did not answer".into()))
    }

    /// Delivers keys as real events, taking the keyboard focus for them.
    pub async fn send_keys<R: Runtime>(wv: &Webview<R>, keys: Vec<NativeKey>) -> Result<(), String> {
        with_view(wv, move |w| {
            if !events::take_focus(w) {
                return Err("the page view cannot take the keyboard focus".to_string());
            }
            events::keys(w, &keys)
        })
        .await
        .unwrap_or_else(|| Err("the page view did not answer".into()))
    }

    /// Inserts text in one trusted input event.
    pub async fn insert_text<R: Runtime>(wv: &Webview<R>, text: String) -> Result<(), String> {
        with_view(wv, move |w| {
            if !events::take_focus(w) {
                return Err("the page view cannot take the keyboard focus".to_string());
            }
            events::insert_text(w, &text);
            Ok(())
        })
        .await
        .unwrap_or_else(|| Err("the page view did not answer".into()))
    }

    /// How `text` should be typed into the focused field.
    pub async fn plan_text<R: Runtime>(wv: &Webview<R>, text: String, single_line: bool) -> TypePlan {
        let ime = with_view(wv, |w| {
            events::take_focus(w);
            events::input_method_active(w)
        })
        .await
        .unwrap_or(false);
        super::super::input::type_plan(&text, single_line, ime)
    }

    /// Where a view was before it was moved off screen.
    pub type Frame = objc2_foundation::NSRect;

    pub async fn move_offscreen<R: Runtime>(wv: &Webview<R>) -> Option<Frame> {
        with_view(wv, events::move_offscreen).await
    }

    pub async fn restore_from_offscreen<R: Runtime>(wv: &Webview<R>, frame: Frame) {
        let _ = with_view(wv, move |w| events::restore_from_offscreen(w, frame)).await;
    }

    /// WebKit's find: selects and scrolls to the next match, wrapping around.
    pub async fn find<R: Runtime>(wv: &Webview<R>, query: String, backwards: bool) -> Result<bool, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let s = slot(move |found| {
            let _ = tx.send(found);
        });
        wv.with_webview(move |pv| {
            let w = wk(pv.inner());
            // SAFETY: main thread; the configuration and block are consumed by the call.
            unsafe {
                let cfg = WKFindConfiguration::new(objc2::MainThreadMarker::new_unchecked());
                cfg.setBackwards(backwards);
                cfg.setCaseSensitive(false);
                cfg.setWraps(true);
                let block = RcBlock::new(move |result: std::ptr::NonNull<WKFindResult>| {
                    finish(&s, result.as_ref().matchFound());
                });
                w.findString_withConfiguration_completionHandler(&NSString::from_str(&query), Some(&cfg), &block);
            }
        })
        .map_err(|e| e.to_string())?;
        match tokio::time::timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(found)) => Ok(found),
            _ => Err("find did not answer".into()),
        }
    }
}

#[cfg(target_os = "macos")]
pub use mac::{
    call_js, click, find, focus, has_focus, history, hold_focus, insert_text, keyboard_free, load_fresh, move_offscreen, plan_text, read_nav, release_focus,
    restore_from_offscreen, send_keys, with_view,
};

#[cfg(not(target_os = "macos"))]
pub fn read_nav<R: Runtime>(_: &Webview<R>, done: impl FnOnce(Option<NativeNav>) + Send + 'static) {
    done(None);
}
#[cfg(not(target_os = "macos"))]
pub fn history<R: Runtime>(_: &Webview<R>, _: HistoryAction) {}
#[cfg(not(target_os = "macos"))]
pub fn load_fresh<R: Runtime>(wv: &Webview<R>, url: &str) {
    if let Ok(u) = url.parse() {
        let _ = wv.navigate(u);
    }
}
#[cfg(not(target_os = "macos"))]
pub fn focus<R: Runtime>(wv: &Webview<R>, done: impl FnOnce(bool) + Send + 'static) {
    done(wv.set_focus().is_ok());
}
#[cfg(not(target_os = "macos"))]
pub fn has_focus<R: Runtime>(_: &Webview<R>, done: impl FnOnce(bool) + Send + 'static) {
    done(false);
}
#[cfg(not(target_os = "macos"))]
pub fn call_js<R: Runtime>(_: &Webview<R>, _: String, _: String, _: bool, done: impl FnOnce(JsResult) + Send + 'static) {
    done(Err("browser automation is only implemented on macOS".into()));
}

#[cfg(not(target_os = "macos"))]
mod other {
    use super::*;
    const NO: &str = "browser automation is only implemented on macOS";
    pub type Frame = ();
    pub async fn hold_focus<R: Runtime>(_: &Webview<R>) -> bool {
        false
    }
    pub async fn release_focus<R: Runtime>(_: &Webview<R>) {}
    pub async fn keyboard_free<R: Runtime>(_: &Webview<R>) -> Result<(), String> {
        Err(NO.into())
    }
    pub async fn click<R: Runtime>(_: &Webview<R>, _: f64, _: f64) -> Result<(), String> {
        Err(NO.into())
    }
    pub async fn send_keys<R: Runtime>(_: &Webview<R>, _: Vec<NativeKey>) -> Result<(), String> {
        Err(NO.into())
    }
    pub async fn insert_text<R: Runtime>(_: &Webview<R>, _: String) -> Result<(), String> {
        Err(NO.into())
    }
    pub async fn plan_text<R: Runtime>(_: &Webview<R>, text: String, single_line: bool) -> TypePlan {
        super::super::input::type_plan(&text, single_line, false)
    }
    pub async fn move_offscreen<R: Runtime>(_: &Webview<R>) -> Option<Frame> {
        None
    }
    pub async fn restore_from_offscreen<R: Runtime>(_: &Webview<R>, _: Frame) {}
    pub async fn find<R: Runtime>(_: &Webview<R>, _: String, _: bool) -> Result<bool, String> {
        Err(NO.into())
    }
}
#[cfg(not(target_os = "macos"))]
pub use other::{click, find, hold_focus, insert_text, keyboard_free, move_offscreen, plan_text, release_focus, restore_from_offscreen, send_keys, Frame};
