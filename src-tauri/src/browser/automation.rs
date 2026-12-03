//! Agent automation of the browser panel (contract with M2, see docs/PLAN.md).
//!
//! DOM actions run through `callAsyncJavaScript` in an isolated content world (`agent.js`), so the
//! page cannot see or tamper with the agent. `Evaluate` runs in the page world on purpose, so an
//! agent can read page state.
//!
//! Every operation acts on one tab: the one named by `tab`, else the active one.
//!
//! Clicks, typing and key presses are delivered as real events (`isTrusted == true`) where that is
//! possible: the tab is on screen, the target can be hit at its centre, and (for keys) the user is
//! not typing. Otherwise the agent script emulates them; results say which path was used
//! (`input: "trusted" | "synthetic"`, with `inputReason`).

pub use super::BrowserError;
use super::input::{self, TypePlan};
use super::native;
use super::AgentUse;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Webview};
use tokio::sync::oneshot;

const AGENT_JS: &str = include_str!("agent.js");
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_MAX_CHARS: usize = 40_000;
const CONFIRM_TIMEOUT: Duration = Duration::from_millis(1500);
const IDENTIFY_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum BrowserOp {
    /// Ensure the panel is visible and the webview exists, optionally navigating. With a tab, that
    /// tab becomes the active one; with `new_tab`, a new tab is opened for it.
    Open { url: Option<String>, new_tab: Option<bool> },
    Navigate { url: String },
    Back,
    Forward,
    Reload,
    /// `{url,title,loading,canGoBack,canGoForward,visible,tab,tabs,downloads:[{tab,site,file,path,from,status}]}`
    GetState,
    /// `{url,title,tree,text,omitted:[..]}`
    Snapshot { max_chars: Option<usize> },
    Click { r#ref: String },
    Type { r#ref: String, text: String, submit: Option<bool>, clear: Option<bool> },
    /// `focus`: the ref of the element the press was approved for ("" for "nothing has the
    /// focus"); the key is sent only while that element still has the keyboard. Set by AMark,
    /// never by the caller of the tool.
    Press { key: String, focus: Option<String> },
    Scroll { r#ref: Option<String>, dx: Option<f64>, dy: Option<f64> },
    /// `option`: the option the approval card showed; then exactly that option is chosen, or
    /// nothing. Set by AMark, never by the agent.
    Select { r#ref: String, value: String, option: Option<Picked> },
    Hover { r#ref: String },
    WaitFor { text: Option<String>, selector: Option<String>, timeout_ms: Option<u64> },
    /// JSON-serialisable result of an expression (promises are awaited) or statement body.
    Evaluate { expression: String },
    /// `{png_base64,width,height}`
    Screenshot,
}

impl BrowserOp {
    /// How the op uses its tab, for the mark in the tab strip. `None`: it is not about one tab, or
    /// it opens its own.
    fn agent_use(&self) -> Option<AgentUse> {
        match self {
            BrowserOp::GetState | BrowserOp::Open { new_tab: Some(true), .. } => None,
            BrowserOp::Snapshot { .. } | BrowserOp::Screenshot | BrowserOp::WaitFor { .. } => Some(AgentUse::Reading),
            _ => Some(AgentUse::Acting),
        }
    }
}

/// The contract's entry point: `op` on the active tab.
#[allow(dead_code)]
pub async fn run(app: &AppHandle, op: BrowserOp) -> Result<Value, BrowserError> {
    run_on(app, None, op).await
}

/// Runs `op` on `tab`, or on the active tab.
pub async fn run_on(app: &AppHandle, tab: Option<u32>, op: BrowserOp) -> Result<Value, BrowserError> {
    run_by(app, tab, op, None).await
}

/// [`run_on`] for the chat `by` (its session id): the tab's mark is that chat's.
pub async fn run_by(app: &AppHandle, tab: Option<u32>, op: BrowserOp, by: Option<&str>) -> Result<Value, BrowserError> {
    let id = match tab {
        Some(t) if super::inner(app, |g| g.tabs.get(t).is_some_and(|t| t.background.is_none())) => t,
        Some(t) => return Err(super::no_such_tab(t)),
        None => super::active_id(app),
    };
    // The tab strip shows the user which tab the agent is in.
    let _using = op.agent_use().map(|what| super::agent_uses(app, id, what, by));
    match op {
        BrowserOp::Open { url, new_tab } => {
            app.emit_show();
            let url = parse(url)?;
            let mut _in_new = None;
            let id = if new_tab == Some(true) {
                let new = super::open_tab(app, None, true, None).await?;
                _in_new = Some(super::agent_uses(app, new, AgentUse::Acting, by));
                new
            } else {
                if tab.is_some() {
                    super::inner(app, |g| g.tabs.activate(id));
                    super::sync_visibility(app);
                }
                id
            };
            go(app, id, url).await
        }
        BrowserOp::Navigate { url } => {
            app.emit_show();
            let url = parse(Some(url))?;
            go(app, id, url).await
        }
        BrowserOp::Back => history(app, id, native::HistoryAction::Back).await,
        BrowserOp::Forward => history(app, id, native::HistoryAction::Forward).await,
        BrowserOp::Reload => history(app, id, native::HistoryAction::Reload).await,
        BrowserOp::GetState => state_json(app, id).await,
        BrowserOp::Snapshot { max_chars } => {
            let wv = view(app, id).await?;
            let mut v = agent(&wv, "snapshot", json!({ "maxChars": max_chars.unwrap_or(DEFAULT_MAX_CHARS) })).await?;
            if let Some(o) = v.as_object_mut() {
                o.insert("tab".into(), json!(id));
                if let Some(waiting) = super::auth_pending(app, id) {
                    o.insert("signIn".into(), json!(waiting));
                }
            }
            Ok(v)
        }
        BrowserOp::Click { r#ref } => {
            let wv = view(app, id).await?;
            acting(app, id, &wv, click(app, id, &wv, r#ref)).await
        }
        BrowserOp::Type { r#ref, text, submit, clear } => {
            let wv = view(app, id).await?;
            let t = Typing { r#ref, text, submit: submit.unwrap_or(false), clear: clear.unwrap_or(false) };
            acting(app, id, &wv, type_text(app, id, &wv, t)).await
        }
        BrowserOp::Press { key, focus } => {
            let wv = view(app, id).await?;
            acting(app, id, &wv, press(app, id, &wv, key, focus)).await
        }
        BrowserOp::Scroll { r#ref, dx, dy } => {
            let wv = view(app, id).await?;
            acting(app, id, &wv, agent(&wv, "scroll", json!({ "ref": r#ref, "dx": dx, "dy": dy }))).await
        }
        BrowserOp::Select { r#ref, value, option } => {
            let wv = view(app, id).await?;
            // Always emulated: a real click would open the native menu, which blocks the app.
            acting(app, id, &wv, async {
                flash(app, id, &wv, &r#ref).await;
                synthetic(&wv, "select", json!({ "ref": r#ref, "value": value, "option": option }), "a menu is chosen from directly").await
            })
            .await
        }
        BrowserOp::Hover { r#ref } => {
            let wv = view(app, id).await?;
            acting(app, id, &wv, async {
                flash(app, id, &wv, &r#ref).await;
                synthetic(&wv, "hover", json!({ "ref": r#ref }), "the pointer is not moved").await
            })
            .await
        }
        BrowserOp::WaitFor { text, selector, timeout_ms } => {
            let wv = view(app, id).await?;
            wait_for(&wv, text, selector, timeout_ms).await
        }
        BrowserOp::Evaluate { expression } => {
            let wv = view(app, id).await?;
            super::agent_drives(app, id, None);
            let held = native::hold_focus(&wv).await;
            let out = evaluate(&wv, &expression).await;
            settle(&wv, held).await;
            out
        }
        BrowserOp::Screenshot => {
            let wv = view(app, id).await?;
            let (png, url) = capture_document(app, id, &wv).await?;
            let (width, height) = png_size(&png).unwrap_or((0, 0));
            // `url`: the document the pixels are of, for the caller's check of who may have them.
            Ok(json!({ "png_base64": base64::engine::general_purpose::STANDARD.encode(&png), "width": width, "height": height, "tab": id, "url": url }))
        }
    }
}

/// The element a call is about, as its approval card names it.
#[derive(Deserialize, Debug, Clone, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Identified {
    pub role: String,
    /// The accessible name: text the page chose for the control.
    pub name: String,
    /// `type` of an `<input>`.
    #[serde(rename = "type")]
    pub kind: String,
    /// The text the element shows (empty for a field).
    pub text: String,
    /// Where it leads when it is (in) a link.
    pub href: String,
    /// The element's ref in its document, "" when nothing has the focus. A ref stands for one
    /// element under one description for as long as it lives (`agent.js`).
    pub r#ref: String,
    /// The document, as the agent script numbers it.
    pub doc: String,
    /// For a choice in a menu: the option the call's words lead to.
    pub option: Option<Picked>,
}

/// One option of a menu, by what tells it from the others: its value and the label it shows.
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct Picked {
    pub value: String,
    pub label: String,
}

pub enum Identity {
    Found(Box<Identified>),
    /// The ref no longer names an element of the page.
    Gone,
    /// The page did not say (not loaded, busy).
    Unknown,
}

/// What `ref` (else the focused element) is on tab `id`, and with `choice` (the words of a
/// `browser_select`) which option of it they lead to. Only looks: the page is not loaded,
/// scrolled or focused for it, and a page that does not answer soon is not waited for.
pub async fn identify(app: &AppHandle, id: u32, r#ref: Option<&str>, choice: Option<&str>) -> Identity {
    let Some(wv) = app.get_webview(&super::label_of(id)) else { return Identity::Unknown };
    match tokio::time::timeout(IDENTIFY_TIMEOUT, agent(&wv, "identify", json!({ "ref": r#ref, "value": choice }))).await {
        Ok(Ok(v)) => serde_json::from_value(v).map_or(Identity::Unknown, |e| Identity::Found(Box::new(e))),
        Ok(Err(BrowserError::StaleRef(_))) => Identity::Gone,
        _ => Identity::Unknown,
    }
}

/// Outlines the element behind `ref` on tab `id` until [`unmark`] (an approval card waits for
/// it). False: nothing was outlined.
pub async fn mark(app: &AppHandle, id: u32, r#ref: &str, mark_id: &str, action: &str) -> bool {
    let Some(wv) = app.get_webview(&super::label_of(id)) else { return false };
    let marked = matches!(tokio::time::timeout(IDENTIFY_TIMEOUT, agent(&wv, "mark", json!({ "ref": r#ref, "id": mark_id, "action": action }))).await, Ok(Ok(v)) if v["marked"] == json!(true));
    if marked {
        MARKS.fetch_add(1, Ordering::Relaxed);
    }
    marked
}

/// How many marks are out (every [`mark`] that held is ended by one [`unmark`]). While there are
/// any, a picture of a page is taken without AMark's label in it ([`screenshot_png`]).
static MARKS: AtomicUsize = AtomicUsize::new(0);
/// A page that does not answer at once keeps its label in the picture rather than hold it up.
const HINTS_TIMEOUT: Duration = Duration::from_millis(400);

/// Hides the page's labels for one picture: the hold to give back to [`release_hints`].
async fn hide_hints(wv: &Webview) -> Option<u64> {
    let answer = tokio::time::timeout(HINTS_TIMEOUT, agent(wv, "hints", json!({ "show": false }))).await.ok()?.ok()?;
    answer.get("hold").and_then(Value::as_u64)
}

/// Ends this picture's hold only: another picture still being taken keeps the labels hidden.
async fn release_hints(wv: &Webview, hold: Option<u64>) {
    let Some(hold) = hold else { return };
    let _ = tokio::time::timeout(HINTS_TIMEOUT, agent(wv, "hints", json!({ "show": true, "hold": hold }))).await;
}

pub async fn unmark(app: &AppHandle, id: u32, mark_id: &str) {
    // One less, never below none.
    let mut n = MARKS.load(Ordering::Relaxed);
    while n > 0 {
        match MARKS.compare_exchange_weak(n, n - 1, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(now) => n = now,
        }
    }
    if let Some(wv) = app.get_webview(&super::label_of(id)) {
        let _ = tokio::time::timeout(IDENTIFY_TIMEOUT, agent(&wv, "unmark", json!({ "id": mark_id }))).await;
    }
}

/// Longest page text read for a capture (UTF-16 code units).
const MAX_PAGE_CHARS: usize = 2_000_000;

/// A page as a capture stores it: the readable text `browser_snapshot` shows, whole.
#[derive(Deserialize, Debug, Clone)]
pub struct PageText {
    pub url: String,
    pub title: String,
    pub text: String,
    /// Size of the view the text was laid out in.
    pub width: u32,
    pub height: u32,
}

pub(crate) async fn page_text(app: &AppHandle, id: u32) -> Result<PageText, BrowserError> {
    let wv = view(app, id).await?;
    let v = agent(&wv, "pageText", json!({ "maxChars": MAX_PAGE_CHARS })).await?;
    serde_json::from_value(v).map_err(|e| BrowserError::Internal(format!("bad page text reply: {e}")))
}

/// A screenshot of any tab, on screen or not, of one document (see [`capture_document`]).
pub(crate) async fn page_png(app: &AppHandle, id: u32) -> Result<Vec<u8>, BrowserError> {
    let wv = view(app, id).await?;
    Ok(capture_document(app, id, &wv).await?.0)
}

/// May a capture be taken now, and is the one just taken good? `before` / `after`: the document
/// the view held around the capture and whether it might still paint the one before it.
fn capture_check(before: &(super::tabs::Held, bool), after: Option<&super::tabs::Held>) -> Result<(), BrowserError> {
    if before.1 {
        return Err(BrowserError::Timeout(
            "The tab has only just begun to show a new page and could still paint the previous one, so no screenshot was taken. Wait for the page (browser_wait_for) and try again.".into(),
        ));
    }
    match after {
        None => Ok(()),
        Some(held) if *held == before.0 => Ok(()),
        Some(_) => Err(BrowserError::Navigation("The tab went to another page while the screenshot was taken, so it was withheld. Take it again.".into())),
    }
}

/// A screenshot and the address of the document it shows. The pixels are the view's: while a
/// navigation is on its way they are still the old page's, whatever the address bar says (review
/// A1). So the capture waits for a load to end, is not taken while the view may still paint the
/// page before the one it just committed, and is thrown away when the view committed another
/// document meanwhile.
async fn capture_document(app: &AppHandle, id: u32, wv: &Webview) -> Result<(Vec<u8>, String), BrowserError> {
    super::refresh_tab(app, id).await;
    if loading(app, id) {
        wait_idle(app, id, Duration::from_secs(10)).await;
    }
    let before = super::held(app, id).ok_or_else(|| super::no_such_tab(id))?;
    capture_check(&before, None)?;
    let png = capture(app, id, wv).await?;
    super::refresh_tab(app, id).await;
    let after = super::held(app, id).ok_or_else(|| super::no_such_tab(id))?;
    capture_check(&before, Some(&after.0))?;
    Ok((png, before.0.url))
}

/// Waits (briefly) for a tab that is loading.
pub(crate) async fn settle_load(app: &AppHandle, id: u32) {
    super::refresh_tab(app, id).await;
    if loading(app, id) {
        wait_idle(app, id, Duration::from_secs(10)).await;
    }
}

pub(crate) fn is_loading(app: &AppHandle, id: u32) -> bool {
    loading(app, id)
}

fn parse(url: Option<String>) -> Result<Option<tauri::Url>, BrowserError> {
    url.map(|u| super::normalize_input(&u).map_err(BrowserError::Navigation)).transpose()
}

trait EmitShow {
    fn emit_show(&self);
}
impl EmitShow for AppHandle {
    fn emit_show(&self) {
        use tauri::Emitter;
        let _ = self.emit("browser://show", ());
    }
}

/// A tab's view, loading a remembered page first if the tab has not been shown yet.
async fn view(app: &AppHandle, id: u32) -> Result<Webview, BrowserError> {
    if let Some(wv) = app.get_webview(&super::label_of(id)) {
        return Ok(wv);
    }
    if !super::inner(app, |g| g.tabs.get(id).is_some_and(|t| t.pending_url.is_some())) {
        return Err(BrowserError::NotOpen("The browser has no page open. Use browser_open or browser_navigate with a URL first.".into()));
    }
    if super::inner(app, |g| g.bounds.is_none()) {
        app.emit_show();
    }
    let wv = super::ensure_webview(app, id, None).await?;
    wait_idle(app, id, Duration::from_secs(15)).await;
    Ok(wv)
}

/// `browser_open` / `browser_navigate`: load `url` (the call has passed the navigation policy).
async fn go(app: &AppHandle, id: u32, url: Option<tauri::Url>) -> Result<Value, BrowserError> {
    let mark = super::event_mark(app);
    super::agent_drives(app, id, url.as_ref());
    match (app.get_webview(&super::label_of(id)), url) {
        (Some(_), Some(u)) => {
            super::navigate_tab(app, id, &u)?;
            wait_idle(app, id, Duration::from_secs(15)).await;
        }
        (Some(_), None) => {}
        (None, u) => {
            let loads = u.is_some() || super::inner(app, |g| g.tabs.get(id).is_some_and(|t| t.pending_url.is_some()));
            super::ensure_webview(app, id, u).await?;
            if loads {
                wait_idle(app, id, Duration::from_secs(15)).await;
            }
        }
    }
    let mut out = state_json(app, id).await?;
    add_events(app, mark, id, &mut out);
    Ok(out)
}

/// Adds what happened since `mark` in the operation's own tab `id` and in tabs it opened. Events of
/// other tabs are not this operation's to report (they may be pages the caller may not read).
fn add_events(app: &AppHandle, mark: u64, id: u32, out: &mut Value) {
    let events: Vec<Value> = super::events_since(app, mark, id).iter().map(super::Event::json).collect();
    if let Some(o) = out.as_object_mut().filter(|_| !events.is_empty()) {
        o.insert("events".into(), json!(events));
    }
}

async fn state_json(app: &AppHandle, id: u32) -> Result<Value, BrowserError> {
    let s = super::refresh_state(app).await;
    let (visible, back, forward) = super::inner(app, |g| g.tabs.get(id).map_or((false, false, false), |t| (t.shown, t.nav.can_go_back, t.nav.can_go_forward)));
    let this = s.tabs.iter().find(|t| t.id == id).cloned().unwrap_or_default();
    let tabs: Vec<Value> = s
        .tabs
        .iter()
        .map(|t| json!({ "tab": t.id, "title": t.title, "url": t.url, "loading": t.loading, "active": t.id == s.active_tab }))
        .collect();
    let mut out = json!({
        "tab": id, "url": this.url, "title": this.title, "loading": this.loading,
        "canGoBack": back, "canGoForward": forward, "visible": visible, "tabs": tabs,
    });
    if !s.downloads.is_empty() {
        // `site`: who may be told the rest (`mcp::policy::redact_pages`).
        out["downloads"] = s.downloads.iter().map(|d| json!({ "tab": d.tab, "site": d.site, "file": d.file_name, "path": d.path, "from": d.host, "status": d.status })).collect();
    }
    if let Some(waiting) = super::auth_pending(app, id) {
        out["signIn"] = json!(waiting);
    }
    Ok(out)
}

async fn history(app: &AppHandle, id: u32, action: native::HistoryAction) -> Result<Value, BrowserError> {
    let wv = view(app, id).await?;
    let mark = super::event_mark(app);
    super::agent_drives(app, id, None);
    native::history(&wv, action);
    tokio::time::sleep(Duration::from_millis(250)).await;
    wait_idle(app, id, Duration::from_secs(15)).await;
    let mut out = state_json(app, id).await?;
    add_events(app, mark, id, &mut out);
    Ok(out)
}

fn loading(app: &AppHandle, id: u32) -> bool {
    super::inner(app, |g| g.tabs.get(id).is_some_and(|t| t.nav.loading || t.target.is_some()))
}

/// Waits until the tab is not loading (after a short grace period for a navigation to start), or
/// the page waits for the user to sign in.
pub(super) async fn wait_idle(app: &AppHandle, id: u32, max: Duration) {
    let start = Instant::now();
    tokio::time::sleep(Duration::from_millis(200)).await;
    while start.elapsed() < max {
        super::refresh_tab(app, id).await;
        if !loading(app, id) || super::auth_pending(app, id).is_some() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Ends a focus hold once the page's focus messages have arrived.
async fn settle(wv: &Webview, held: bool) {
    if held {
        tokio::time::sleep(Duration::from_millis(60)).await;
        native::release_focus(wv).await;
    }
}

/// Runs a page action under a focus hold, waits for a resulting navigation to settle and reports
/// the page and what happened meanwhile (new tabs, downloads, denials).
async fn acting(app: &AppHandle, id: u32, wv: &Webview, action: impl std::future::Future<Output = Result<Value, BrowserError>>) -> Result<Value, BrowserError> {
    super::agent_drives(app, id, None);
    let mark = super::event_mark(app);
    let held = native::hold_focus(wv).await;
    let out = action.await;
    // The keyboard goes back as soon as the action is done, not when the page has settled.
    settle(wv, held).await;
    let mut out = out?;
    wait_idle(app, id, Duration::from_secs(10)).await;
    super::refresh_tab(app, id).await;
    let page = super::inner(app, |g| g.tabs.get(id).map(|t| json!({ "url": t.nav.url, "title": t.nav.title, "loading": t.nav.loading })));
    if let Some(o) = out.as_object_mut() {
        o.insert("tab".into(), json!(id));
        if let Some(page) = page {
            o.insert("page".into(), page);
        }
    }
    add_events(app, mark, id, &mut out);
    Ok(out)
}

/// The emulated path: the agent script dispatches events itself.
async fn synthetic(wv: &Webview, op: &str, args: Value, why: &str) -> Result<Value, BrowserError> {
    let mut out = agent(wv, op, args).await?;
    if let Some(o) = out.as_object_mut() {
        o.insert("input".into(), json!("synthetic"));
        o.insert("inputReason".into(), json!(why));
    }
    Ok(out)
}

/// May real events be used on this tab right now?
async fn trusted_possible(app: &AppHandle, id: u32, wv: &Webview, keyboard: bool) -> Result<(), String> {
    if !super::inner(app, |g| g.tabs.get(id).is_some_and(|t| t.shown)) {
        return Err("the tab is not on screen".into());
    }
    if keyboard {
        native::keyboard_free(wv).await?;
    }
    Ok(())
}

/// What the page saw of a real event.
enum Seen {
    Arrived,
    /// A real click hit something other than the target.
    Elsewhere(String),
    /// The target saw nothing, but the page changed: repeating the action might do it twice.
    Unclear,
    Nothing,
}

async fn confirm_click(app: &AppHandle, id: u32, wv: &Webview) -> Seen {
    let start = Instant::now();
    let mut last = Value::Null;
    while start.elapsed() < CONFIRM_TIMEOUT {
        tokio::time::sleep(Duration::from_millis(40)).await;
        // An error means the document is going away.
        let Ok(p) = agent(wv, "probe", json!({})).await else { continue };
        if p["armed"] != json!(true) || p["clickOnTarget"] == json!(true) {
            return Seen::Arrived;
        }
        if p["downOnTarget"] != json!(true) {
            if let Some(other) = p["elsewhere"].as_str() {
                return Seen::Elsewhere(other.to_owned());
            }
        }
        last = p;
    }
    super::refresh_tab(app, id).await;
    if last["downOnTarget"] == json!(true) {
        Seen::Arrived
    } else if last.is_null() || last["mutated"] == json!(true) || loading(app, id) {
        Seen::Unclear
    } else {
        Seen::Nothing
    }
}

/// How long a flashed element is on screen before a real click may navigate away from it.
const FLASH_SEEN: Duration = Duration::from_millis(250);

/// Outlines the element the agent is about to use, so that the user sees what it was. Animation
/// only: the page's DOM, layout and hit testing stay as they are.
async fn flash(app: &AppHandle, id: u32, wv: &Webview, r#ref: &str) {
    // A stale or unknown ref is the action's to report.
    if agent(wv, "flash", json!({ "ref": r#ref })).await.is_ok() && super::inner(app, |g| g.tabs.get(id).is_some_and(|t| t.shown)) {
        tokio::time::sleep(FLASH_SEEN).await;
    }
}

async fn click(app: &AppHandle, id: u32, wv: &Webview, r#ref: String) -> Result<Value, BrowserError> {
    flash(app, id, wv, &r#ref).await;
    let args = json!({ "ref": r#ref });
    let prep = agent(wv, "prepareClick", args.clone()).await?;
    let why = match prep["eligible"].as_bool() {
        Some(true) => match trusted_possible(app, id, wv, false).await {
            Ok(()) => match native::click(wv, prep["x"].as_f64().unwrap_or(-1.0), prep["y"].as_f64().unwrap_or(-1.0)).await {
                Ok(()) => {
                    let seen = confirm_click(app, id, wv).await;
                    let _ = agent(wv, "disarm", json!({})).await;
                    let mut out = json!({ "clicked": r#ref, "input": "trusted" });
                    match seen {
                        Seen::Arrived => return Ok(out),
                        Seen::Unclear => {
                            out["warning"] = json!("The page did not confirm that the target got the click. Check with a snapshot before clicking again.");
                            return Ok(out);
                        }
                        Seen::Elsewhere(other) => {
                            return Err(BrowserError::Script(format!(
                                "The real click landed on <{other}> instead of the target (the page moved or covered it). Take a new snapshot before going on."
                            )))
                        }
                        Seen::Nothing => "the page showed no sign of the real click".to_owned(),
                    }
                }
                Err(e) => e,
            },
            Err(e) => e,
        },
        _ => prep["reason"].as_str().unwrap_or("this element is not clicked with real events").to_owned(),
    };
    let _ = agent(wv, "disarm", json!({})).await;
    synthetic(wv, "click", args, &why).await
}

/// Waits until the page saw `keyups` key releases (or, for 0, an `input` event). Returns the last
/// probe, `None` when the document went away (so the keys did something).
async fn confirm_keys(wv: &Webview, keyups: usize) -> Option<Value> {
    let start = Instant::now();
    let limit = CONFIRM_TIMEOUT + Duration::from_millis(10 * keyups as u64);
    let mut last = Value::Null;
    loop {
        tokio::time::sleep(Duration::from_millis(40)).await;
        if let Ok(p) = agent(wv, "probe", json!({})).await {
            if p["armed"] != json!(true) {
                return None;
            }
            let done = if keyups == 0 { p["input"].as_u64() > Some(0) } else { p["keyup"].as_u64() >= Some(keyups as u64) };
            if done {
                return Some(p);
            }
            last = p;
        }
        if start.elapsed() >= limit {
            return Some(last);
        }
    }
}

fn saw_nothing(probe: &Value) -> bool {
    ["keydown", "keyup", "input"].iter().all(|k| probe[*k].as_u64() == Some(0)) && probe["mutated"] != json!(true)
}

struct Typing {
    r#ref: String,
    text: String,
    submit: bool,
    clear: bool,
}

async fn type_text(app: &AppHandle, id: u32, wv: &Webview, t: Typing) -> Result<Value, BrowserError> {
    flash(app, id, wv, &t.r#ref).await;
    let emulate = json!({ "ref": t.r#ref, "text": t.text, "submit": t.submit, "clear": t.clear });
    if let Err(why) = trusted_possible(app, id, wv, true).await {
        return synthetic(wv, "type", emulate, &why).await;
    }
    let prep = agent(wv, "prepareType", json!({ "ref": t.r#ref, "clear": t.clear })).await?;
    if prep["eligible"] != json!(true) {
        let why = prep["reason"].as_str().unwrap_or("this field is not typed into with real events").to_owned();
        return synthetic(wv, "type", emulate, &why).await;
    }
    let single_line = prep["singleLine"] == json!(true);
    let plan = native::plan_text(wv, t.text.clone(), single_line).await;
    let backspace = || input::native_key("Backspace").into_iter().collect::<Vec<_>>();
    let nothing_to_type = matches!(&plan, TypePlan::Keys(k) if k.is_empty()) || matches!(&plan, TypePlan::Insert(s) if s.is_empty());
    let (sent, keyups, method) = if nothing_to_type {
        if t.clear && prep["hasText"] == json!(true) {
            (Some(native::send_keys(wv, backspace()).await), 1, "keys")
        } else {
            (None, 0, "keys")
        }
    } else {
        match plan {
            TypePlan::Keys(keys) => {
                let n = keys.len();
                (Some(native::send_keys(wv, keys).await), n, "keys")
            }
            TypePlan::Insert(text) => (Some(native::insert_text(wv, text).await), 0, "insert"),
        }
    };
    let mut probe = None;
    if let Some(sent) = sent {
        if let Err(why) = sent {
            return synthetic(wv, "type", emulate, &why).await;
        }
        probe = confirm_keys(wv, keyups).await;
        if probe.as_ref().is_some_and(saw_nothing) {
            let _ = agent(wv, "disarm", json!({})).await;
            return synthetic(wv, "type", emulate, "the page showed no sign of the real keystrokes").await;
        }
    }
    let mut out = json!({ "typed": t.text.chars().count(), "ref": t.r#ref, "input": "trusted", "method": method });
    if let Some(value) = probe.as_ref().and_then(|p| p["value"].as_str()) {
        out["value"] = json!(value);
    }
    if keyups > 0 && probe.as_ref().is_some_and(|p| p["keyup"].as_u64() < Some(keyups as u64)) {
        out["warning"] = json!("Not all keystrokes were confirmed by the page. Check the field with a snapshot.");
    }
    if t.submit {
        // The Return goes to the field that was typed into, or nowhere (a page can move the
        // focus while it is typed in); counted on a fresh probe.
        let armed = agent(wv, "preparePress", json!({ "key": "Enter", "focus": t.r#ref })).await?;
        let enter: Vec<_> = input::native_key("Enter").into_iter().collect();
        let sent = match armed["eligible"] == json!(true) {
            true => native::send_keys(wv, enter).await,
            false => Err("not a place for a real Return".into()),
        };
        match sent {
            Ok(()) => {
                if confirm_keys(wv, 1).await.as_ref().is_some_and(saw_nothing) {
                    out["warning"] = json!("The page did not confirm the Return key. Check with a snapshot whether it was submitted.");
                }
            }
            Err(why) => {
                agent(wv, "press", json!({ "key": "Enter", "focus": t.r#ref })).await?;
                out["submitInput"] = json!(format!("synthetic ({why})"));
            }
        }
    }
    let _ = agent(wv, "disarm", json!({})).await;
    Ok(out)
}

async fn press(app: &AppHandle, id: u32, wv: &Webview, key: String, focus: Option<String>) -> Result<Value, BrowserError> {
    // `focus`: every path below checks it in the page right before the key goes out.
    let args = json!({ "key": key, "focus": focus });
    let Some(native_key) = input::native_key(&key) else {
        return synthetic(wv, "press", args, "shortcuts and special keys are emulated, never sent as real keystrokes").await;
    };
    if let Err(why) = trusted_possible(app, id, wv, true).await {
        return synthetic(wv, "press", args, &why).await;
    }
    let prep = agent(wv, "preparePress", args.clone()).await?;
    if prep["eligible"] != json!(true) {
        let why = prep["reason"].as_str().unwrap_or("this element does not take real keys").to_owned();
        return synthetic(wv, "press", args, &why).await;
    }
    if let Err(why) = native::send_keys(wv, vec![native_key]).await {
        return synthetic(wv, "press", args, &why).await;
    }
    let probe = confirm_keys(wv, 1).await;
    let _ = agent(wv, "disarm", json!({})).await;
    if probe.as_ref().is_some_and(saw_nothing) {
        return synthetic(wv, "press", args, "the page showed no sign of the real keystroke").await;
    }
    Ok(json!({ "pressed": key, "target": prep["target"], "input": "trusted" }))
}

/// A screenshot of any tab. A view that is not on screen is rendered far outside the window for
/// the moment of the snapshot.
async fn capture(app: &AppHandle, id: u32, wv: &Webview) -> Result<Vec<u8>, BrowserError> {
    let state = app.state::<super::BrowserState>();
    let _one_at_a_time = state.capture_lock.lock().await;
    let hidden = super::inner(app, |g| match g.tabs.get_mut(id) {
        Some(t) if !t.shown => {
            t.held += 1;
            true
        }
        _ => false,
    });
    if !hidden {
        return screenshot_png(wv).await;
    }
    let frame = native::move_offscreen(wv).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let png = screenshot_png(wv).await;
    if let Some(frame) = frame {
        native::restore_from_offscreen(wv, frame).await;
    }
    super::inner(app, |g| {
        if let Some(t) = g.tabs.get_mut(id) {
            t.held = t.held.saturating_sub(1);
        }
    });
    super::sync_visibility(app);
    super::apply_bounds(app);
    png
}

async fn wait_for(wv: &Webview, text: Option<String>, selector: Option<String>, timeout_ms: Option<u64>) -> Result<Value, BrowserError> {
    if text.is_none() && selector.is_none() {
        return Err(BrowserError::Script("wait_for needs text or selector".into()));
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(10_000).clamp(100, 120_000));
    let start = Instant::now();
    loop {
        // Errors are expected while a page navigates (context destroyed); keep polling.
        if let Ok(v) = agent(wv, "check", json!({ "text": text, "selector": selector })).await {
            if !v["matched"].is_null() {
                let mut v = v;
                v["elapsed_ms"] = json!(start.elapsed().as_millis() as u64);
                return Ok(v);
            }
        }
        if start.elapsed() >= timeout {
            let what = match (&text, &selector) {
                (Some(t), Some(s)) => format!("text {t:?} or selector {s:?}"),
                (Some(t), None) => format!("text {t:?}"),
                (None, Some(s)) => format!("selector {s:?}"),
                _ => String::new(),
            };
            return Err(BrowserError::Timeout(format!("Timed out after {} ms waiting for {what}", timeout.as_millis())));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Calls one op of the agent script in the isolated world and unwraps its envelope.
pub(super) async fn agent(wv: &Webview, op: &str, args: Value) -> Result<Value, BrowserError> {
    let body = format!(
        "{AGENT_JS}\nconst p = JSON.parse(payload);\nreturn JSON.stringify(await window.__amarkAgent.run(p.op, p.args));"
    );
    let raw = call_js(wv, body, json!({ "op": op, "args": args }).to_string(), true).await?;
    let env: Value = serde_json::from_str(&raw).map_err(|e| BrowserError::Internal(format!("bad agent reply: {e}")))?;
    if env["ok"].as_bool() == Some(true) {
        return Ok(env["value"].clone());
    }
    let message = env["message"].as_str().unwrap_or("unknown error").to_string();
    Err(match env["kind"].as_str() {
        Some("stale_ref") => BrowserError::StaleRef(message),
        Some("timeout") => BrowserError::Timeout(message),
        _ => BrowserError::Script(message),
    })
}

async fn evaluate(wv: &Webview, expression: &str) -> Result<Value, BrowserError> {
    const TAIL: &str = "\n})();\nlet out;\ntry { out = JSON.stringify(__r === undefined ? null : __r); } catch (e) { out = JSON.stringify(String(__r)); }\nreturn out === undefined ? 'null' : out;";
    // First as an expression, then (on a syntax error) as a statement body with an explicit `return`.
    let as_expr = format!("const __r = await (async () => {{ return (\n{expression}\n);{TAIL}");
    let first = call_js(wv, as_expr, "null".into(), false).await;
    let raw = match first {
        Err(BrowserError::Script(m)) if m.contains("SyntaxError") || m.to_lowercase().contains("unexpected") => {
            let as_stmt = format!("const __r = await (async () => {{\n{expression}\n{TAIL}");
            call_js(wv, as_stmt, "null".into(), false).await?
        }
        other => other?,
    };
    serde_json::from_str(&raw).map_err(|e| BrowserError::Internal(format!("evaluate returned invalid JSON: {e}")))
}

async fn call_js(wv: &Webview, body: String, payload: String, isolated: bool) -> Result<String, BrowserError> {
    let (tx, rx) = oneshot::channel();
    native::call_js(wv, body, payload, isolated, move |r| {
        let _ = tx.send(r);
    });
    match tokio::time::timeout(CALL_TIMEOUT, rx).await {
        Err(_) => Err(BrowserError::Timeout("The page did not answer in time (it may be navigating or busy).".into())),
        Ok(Err(_)) => Err(BrowserError::Internal("script callback dropped".into())),
        Ok(Ok(Ok(s))) => Ok(s),
        Ok(Ok(Err(msg))) => Err(BrowserError::Script(msg)),
    }
}

/// A picture of the page as the page draws itself. "agent wants to click" beside an element is
/// AMark's, drawn while a card waits: it is taken out for the moment of the picture, so that it is
/// neither captured as part of a source nor handed to the agent as what the page shows.
pub(super) async fn screenshot_png(wv: &Webview) -> Result<Vec<u8>, BrowserError> {
    let hold = if MARKS.load(Ordering::Relaxed) > 0 { hide_hints(wv).await } else { None };
    let png = native_png(wv).await;
    release_hints(wv, hold).await;
    png
}

async fn native_png(wv: &Webview) -> Result<Vec<u8>, BrowserError> {
    let (tx, rx) = oneshot::channel();
    crate::snapshot::snapshot_webview_png(wv, move |r| {
        let _ = tx.send(r);
    });
    match tokio::time::timeout(Duration::from_secs(10), rx).await {
        Err(_) => Err(BrowserError::Timeout("screenshot timed out".into())),
        Ok(Err(_)) => Err(BrowserError::Internal("screenshot callback dropped".into())),
        Ok(Ok(Ok(png))) => Ok(png),
        Ok(Ok(Err(e))) => Err(BrowserError::Internal(format!("screenshot failed: {e}"))),
    }
}

fn png_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 24 || &png[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    Some((u32::from_be_bytes(png[16..20].try_into().ok()?), u32::from_be_bytes(png[20..24].try_into().ok()?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ops_deserialize_from_contract_shapes() {
        let op: BrowserOp = serde_json::from_value(json!({"op":"click","ref":"a1-e2"})).unwrap();
        assert!(matches!(op, BrowserOp::Click { r#ref } if r#ref == "a1-e2"));
        let op: BrowserOp = serde_json::from_value(json!({"op":"wait_for","text":"hi","timeout_ms":500})).unwrap();
        assert!(matches!(op, BrowserOp::WaitFor { timeout_ms: Some(500), .. }));
        let op: BrowserOp = serde_json::from_value(json!({"op":"get_state"})).unwrap();
        assert!(matches!(op, BrowserOp::GetState));
        let op: BrowserOp = serde_json::from_value(json!({"op":"open","url":"x","new_tab":true,"tab":3})).unwrap();
        assert!(matches!(op, BrowserOp::Open { new_tab: Some(true), .. }));
        let op: BrowserOp = serde_json::from_value(json!({"op":"type","ref":"r","text":"t","submit":true})).unwrap();
        assert!(matches!(op, BrowserOp::Type { submit: Some(true), clear: None, .. }));
        let op: BrowserOp = serde_json::from_value(json!({"op":"press","key":"Enter"})).unwrap();
        assert!(matches!(op, BrowserOp::Press { focus: None, .. }));
    }

    #[test]
    fn a_screenshot_is_of_one_document_or_it_is_not_given() {
        use super::super::tabs::Held;
        let held = |commits, url: &str| Held { commits, url: url.into() };
        let mail = (held(3, "https://mail.test/inbox"), false);
        assert!(capture_check(&mail, None).is_ok());
        assert!(capture_check(&mail, Some(&held(3, "https://mail.test/inbox"))).is_ok());
        // The view committed the page the address bar promised while the picture was taken.
        let moved = capture_check(&mail, Some(&held(4, "https://docs.test/"))).unwrap_err();
        assert!(matches!(moved, BrowserError::Navigation(m) if m.contains("withheld")));
        // Even back on the same address it is another document.
        assert!(capture_check(&mail, Some(&held(5, "https://mail.test/inbox"))).is_err());
        // Just committed and still loading: the view may still paint the page before.
        assert!(matches!(capture_check(&(held(4, "https://docs.test/"), true), None), Err(BrowserError::Timeout(_))));
    }

    #[test]
    fn a_real_event_is_only_repeated_when_the_page_saw_nothing_at_all() {
        let none = json!({"armed": true, "keydown": 0, "keyup": 0, "input": 0, "mutated": false});
        assert!(saw_nothing(&none));
        for (k, v) in [("keydown", json!(1)), ("input", json!(2)), ("mutated", json!(true))] {
            let mut p = none.clone();
            p[k] = v;
            assert!(!saw_nothing(&p), "{k}");
        }
        assert!(!saw_nothing(&Value::Null), "an unanswered probe proves nothing");
    }

    #[test]
    fn png_header_size() {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        b.extend_from_slice(&640u32.to_be_bytes());
        b.extend_from_slice(&480u32.to_be_bytes());
        assert_eq!(png_size(&b), Some((640, 480)));
        assert_eq!(png_size(b"nope"), None);
    }
}
