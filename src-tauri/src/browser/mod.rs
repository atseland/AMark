//! Browser panel: native child `WKWebView`s, one per tab, placed over the frontend's
//! `#browser-slot`; only the active tab's view is on screen.
//!
//! The frontend reports the slot's rectangle (`browser_set_bounds`) and whether the panel should be
//! visible (`browser_set_visible`; false while an HTML overlay covers it). Webviews are created
//! lazily (first navigation, agent `Open`, or showing a restored tab) and survive panel hiding, so
//! cookies, history and agent state persist. Navigation state is read from the `WKWebView`
//! properties by a light poller and pushed as `browser://state` when it changes, which also covers
//! SPA history changes (`pushState`) that no navigation delegate reports.
//!
//! None of these webviews gets IPC: their labels are in no capability, their pages are remote, and
//! `is_app_url` keeps app pages out of them.

pub mod activity;
pub mod automation;
pub mod background;
/// Dev verification hooks; not part of release builds.
#[cfg(debug_assertions)]
mod debug;
#[cfg(target_os = "macos")]
mod delegates;
pub mod downloads;
#[cfg(target_os = "macos")]
mod events;
pub mod failure;
pub mod input;
pub mod native;
pub mod tabs;

#[cfg_attr(not(debug_assertions), allow(unused_imports))]
pub use automation::BrowserOp;
pub(crate) use activity::AgentUse;

use crate::db::{store, Db};
use serde::{ser::SerializeStruct, Serialize, Serializer};
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tabs::Tabs;
use tauri::ipc::Invoke;
use tauri::webview::{NewWindowResponse, PermissionResponse, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl};

const LABEL_PREFIX: &str = "browser-";
const SEARCH_URL: &str = "https://duckduckgo.com/";
/// The single URL older versions remembered; read once to migrate.
const PREF_LAST_URL: &str = "browser_last_url";
const PREF_TABS: &str = "browser_tabs";
/// Where views that must not be on screen are put.
const OFFSCREEN_X: f64 = -100_000.0;
/// Notices stay until the user dismisses them; each tab keeps its latest ones.
const MAX_NOTICES_PER_TAB: usize = 8;
const MAX_FINISHED_DOWNLOADS: usize = 5;
const MAX_LOG: usize = 100;

pub fn label_of(tab: u32) -> String {
    format!("{LABEL_PREFIX}{tab}")
}

// ------------------------------------------------------------------ errors

#[derive(Debug, thiserror::Error)]
pub enum BrowserError {
    #[error("{0}")]
    NotOpen(String),
    #[error("{0}")]
    StaleRef(String),
    #[error("{0}")]
    Timeout(String),
    #[error("{0}")]
    Script(String),
    #[error("{0}")]
    Navigation(String),
    #[error("{0}")]
    Internal(String),
}

impl BrowserError {
    pub fn kind(&self) -> &'static str {
        match self {
            BrowserError::NotOpen(_) => "not_open",
            BrowserError::StaleRef(_) => "stale_ref",
            BrowserError::Timeout(_) => "timeout",
            BrowserError::Script(_) => "script",
            BrowserError::Navigation(_) => "navigation",
            BrowserError::Internal(_) => "internal",
        }
    }
}

impl Serialize for BrowserError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut st = s.serialize_struct("BrowserError", 2)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}

// ------------------------------------------------------------------- state

/// One tab as the frontend's tab strip shows it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabDto {
    pub id: u32,
    pub url: String,
    pub title: String,
    pub loading: bool,
    /// `data:` URL of the page's icon.
    pub favicon: Option<String>,
    /// The tab waits for the user to sign in.
    pub needs_auth: bool,
    /// The latest load failed. `url` and `title` above stay what the view holds; the panel shows
    /// this instead.
    pub failure: Option<FailureDto>,
    /// What the agent is doing with the tab.
    pub agent: Option<activity::AgentUse>,
}

/// A page that could not be loaded. For the app's own webview only: tool results never carry it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct FailureDto {
    pub url: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadStatus {
    /// Waits for the user to allow it.
    Waiting,
    #[default]
    Downloading,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadDto {
    pub id: u64,
    pub tab: u32,
    pub file_name: String,
    /// Where the file is (or will be).
    pub path: String,
    pub host: String,
    pub status: DownloadStatus,
    /// Why it waits or failed.
    pub detail: String,
    /// It started in a tab the agent had acted on and the user had not touched since.
    pub by_agent: bool,
    /// The site of the tab that started it: who may be told the file's name (not for the frontend).
    #[serde(skip)]
    pub site: String,
}

/// Something the browser refused or could not do in a tab, kept until the user dismisses it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoticeDto {
    pub id: u64,
    pub tab: u32,
    pub message: String,
    /// When it (last) happened, in milliseconds since 1970.
    pub at: u64,
}

/// A pending HTTP sign-in. Never carries what the user types.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthDto {
    pub id: u64,
    pub tab: u32,
    pub host: String,
    pub port: u16,
    pub realm: String,
    /// The password would travel unprotected.
    pub insecure: bool,
    /// The previous attempt was rejected.
    pub failed: bool,
}

/// What the frontend renders. Emitted as `browser://state`. The flat fields describe the active tab.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStateDto {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    /// The active tab's native webview exists.
    pub created: bool,
    /// The active tab's native webview is currently shown (panel visible, no overlay, has content).
    pub visible: bool,
    pub active_tab: u32,
    pub tabs: Vec<TabDto>,
    pub downloads: Vec<DownloadDto>,
    pub notices: Vec<NoticeDto>,
    /// The active tab's pending sign-in.
    pub auth: Option<AuthDto>,
}

/// Something that happened in a tab (a popup, a download, a refusal, a sign-in), for the agent's
/// tool results. An event belongs to the tab it happened in, and what a page chose (an address, a
/// file name) is kept apart from the plain description, so a result can leave it out for a caller
/// who may not read that tab's site (`mcp::policy::redact_pages`).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Event {
    seq: u64,
    pub tab: u32,
    /// The site the tab showed then (`mcp::policy::site_of`); never empty.
    pub site: String,
    /// What happened, in words that say nothing a page chose.
    pub what: String,
    /// What the page chose: a file name, a path, a host. Only for a reader of `site`.
    pub detail: Option<String>,
    /// A tab this event opened.
    pub opened: Option<u32>,
    /// The address `opened` was opened for. Shown in full only to a reader of *its* site.
    pub url: Option<String>,
}

impl Event {
    /// The shape tool results carry (before redaction).
    pub fn json(&self) -> Value {
        let mut o = json!({ "tab": self.tab, "site": self.site, "event": self.what });
        if let Some(d) = &self.detail {
            o["detail"] = json!(d);
        }
        if let Some(n) = self.opened {
            o["new_tab"] = json!(n);
        }
        if let Some(u) = &self.url {
            o["url"] = json!(u);
        }
        o
    }
}

/// The site of a page for the event log and the download list: never empty, so that nothing is
/// taken for "nothing to hide" by accident.
fn site_or_unknown(url: Option<&str>) -> String {
    url.and_then(crate::mcp::policy::site_of).unwrap_or_else(|| crate::mcp::policy::NO_SITE.to_owned())
}

#[derive(Default)]
struct Inner {
    /// Logical px rectangle of the slot inside the window.
    bounds: Option<(f64, f64, f64, f64)>,
    panel_visible: bool,
    tabs: Tabs,
    persisted: String,
    dto: BrowserStateDto,
    /// Origins the user (address bar) or an approved agent navigation has loaded this app session.
    /// Agent navigation to one of these, with a short query, needs no approval (mcp/policy.rs).
    visited: HashSet<String>,
    notices: Vec<NoticeDto>,
    downloads: Vec<DownloadDto>,
    auths: Vec<AuthDto>,
    /// What happened (popups, downloads, denials, sign-ins), for the agent's tool results.
    log: VecDeque<Event>,
    /// What the latest main-frame load of each tab came to (`background.rs` reads it).
    loads: std::collections::HashMap<u32, background::LoadInfo>,
    next_id: u64,
}

impl Inner {
    fn id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    /// The site a tab shows now; a tab that is gone or empty has the stand-in name.
    fn site_of_tab(&self, tab: u32) -> String {
        site_or_unknown(self.tabs.get(tab).map(tabs::Tab::page_url))
    }

    /// Records an event of `tab`. Add what the page chose with the returned entry's `detail`.
    fn log(&mut self, tab: u32, what: impl Into<String>) -> &mut Event {
        let site = self.site_of_tab(tab);
        self.log_for(tab, site, what)
    }

    fn log_for(&mut self, tab: u32, site: String, what: impl Into<String>) -> &mut Event {
        let seq = self.id();
        if self.log.len() >= MAX_LOG {
            self.log.pop_front();
        }
        self.log.push_back(Event { seq, tab, site, what: what.into(), detail: None, opened: None, url: None });
        self.log.back_mut().expect("just pushed")
    }

    /// The events after `mark` that belong to `tab`: its own, and those of tabs it opened since
    /// (and of tabs those opened). What other tabs did meanwhile is none of this caller's business.
    fn events_since(&self, mark: u64, tab: u32) -> Vec<Event> {
        let mut mine = HashSet::from([tab]);
        let mut out = Vec::new();
        for e in self.log.iter().filter(|e| e.seq > mark) {
            if !mine.contains(&e.tab) {
                continue;
            }
            mine.extend(e.opened);
            out.push(e.clone());
        }
        out
    }

    fn notice(&mut self, tab: u32, message: String) {
        let id = self.id();
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        self.notices.retain(|n| n.tab != tab || n.message != message);
        self.notices.push(NoticeDto { id, tab, message, at });
        while self.notices.iter().filter(|n| n.tab == tab).count() > MAX_NOTICES_PER_TAB {
            if let Some(oldest) = self.notices.iter().position(|n| n.tab == tab) {
                self.notices.remove(oldest);
            }
        }
    }

    fn compose(&self) -> BrowserStateDto {
        let active = self.tabs.active();
        let loading = |t: &tabs::Tab| t.failure.is_none() && (t.nav.loading || t.target.is_some());
        let now = Instant::now();
        // Over a failed load, "back" is the page the view still holds.
        let failed = active.failure.is_some();
        BrowserStateDto {
            url: active.nav.url.clone(),
            title: active.nav.title.clone(),
            loading: loading(active),
            progress: if active.nav.loading && !failed { active.nav.progress } else { 0.0 },
            can_go_back: active.nav.can_go_back || (failed && !is_blank(&active.nav.url)),
            can_go_forward: active.nav.can_go_forward && !failed,
            created: active.created,
            visible: active.shown,
            active_tab: active.id,
            tabs: self
                .tabs
                .iter()
                .filter(|t| t.background.is_none())
                .map(|t| TabDto {
                    id: t.id,
                    url: t.nav.url.clone(),
                    title: t.nav.title.clone(),
                    loading: loading(t),
                    favicon: t.favicon.clone(),
                    needs_auth: self.auths.iter().any(|a| a.tab == t.id),
                    failure: t.failure.as_ref().map(|f| FailureDto { url: f.url.clone(), reason: f.reason.clone() }),
                    agent: t.activity.current(now),
                })
                .collect(),
            downloads: self.downloads.clone(),
            notices: self.notices.iter().filter(|n| self.tabs.get(n.tab).is_some_and(|t| t.background.is_none())).cloned().collect(),
            auth: self.auths.iter().find(|a| a.tab == active.id).cloned(),
        }
    }
}

#[derive(Default)]
pub struct BrowserState {
    inner: Mutex<Inner>,
    create_lock: tokio::sync::Mutex<()>,
    /// One off-screen snapshot at a time.
    capture_lock: tokio::sync::Mutex<()>,
}

fn is_blank(url: &str) -> bool {
    url.is_empty() || url == "about:blank"
}

fn blank_url() -> Url {
    "about:blank".parse().expect("about:blank is a URL")
}

fn lock(m: &Mutex<Inner>) -> std::sync::MutexGuard<'_, Inner> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn inner<R>(app: &AppHandle, f: impl FnOnce(&mut Inner) -> R) -> R {
    let st = app.state::<BrowserState>();
    let mut g = lock(&st.inner);
    f(&mut g)
}

/// Registers state, the event monitor and the poller. Call once from `setup`, after the database is
/// managed.
pub fn init(app: &AppHandle) {
    let prefs = store::prefs_get(&app.state::<Db>()).ok().unwrap_or(Value::Null);
    let tabs = Tabs::restore(prefs.get(PREF_TABS), prefs.get(PREF_LAST_URL).and_then(Value::as_str));
    let state = BrowserState::default();
    {
        let mut g = lock(&state.inner);
        g.tabs = tabs;
        g.persisted = g.tabs.persist().to_string();
        g.dto = g.compose();
    }
    app.manage(state);

    #[cfg(target_os = "macos")]
    {
        let (handle, keys, out) = (app.clone(), app.clone(), app.clone());
        let _ = app.run_on_main_thread(move || events::install_monitor(move |tab| user_touched(&handle, tab), move |key, repeated| page_shortcut(&keys, key, repeated), move |back| leave_page(&out, back)));
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tick = 0u32;
        loop {
            let loading = inner(&handle, |g| g.tabs.iter().any(|t| t.nav.loading || t.target.is_some()));
            tokio::time::sleep(Duration::from_millis(if loading { 120 } else { 350 })).await;
            tick = tick.wrapping_add(1);
            // Background tabs change slowly (titles): read them less often.
            let ids: Vec<u32> = inner(&handle, |g| {
                let active = g.tabs.active_id();
                g.tabs.iter().filter(|t| t.created && (loading || tick % 3 == 0 || t.id == active)).map(|t| t.id).collect()
            });
            for id in ids {
                read_tab(&handle, id).await;
            }
            publish(&handle);
        }
    });
    #[cfg(debug_assertions)]
    debug::schedule_from_env(app);
}

/// ⌘T / ⌘W pressed while a page has the keyboard: they are about the tabs, never the page's (and
/// ⌘W is never the document's). The command runs in the app's webview like any menu command.
#[cfg(target_os = "macos")]
fn page_shortcut(app: &AppHandle, key: &str, repeated: bool) -> bool {
    let Some(command) = crate::window::browser_command(key) else { return false };
    // A held key does not close tab after tab.
    if !repeated {
        let _ = app.emit("amark://command", command);
    }
    true
}

/// F6 / Shift-F6 while a page has the keyboard: it goes back to the app's webview, which moves on
/// to the region after the pane (or back to the one before it).
#[cfg(target_os = "macos")]
fn leave_page(app: &AppHandle, back: bool) {
    if let Some(main) = app.get_webview(crate::MAIN_WINDOW) {
        let _ = main.set_focus();
    }
    let _ = app.emit("amark://command", if back { "leave_page_back" } else { "leave_page" });
}

/// Call on app exit, on the main thread.
pub fn shutdown() {
    #[cfg(target_os = "macos")]
    delegates::shutdown();
}

/// Records the origin of a page the user asked for (or the user approved for the agent).
pub fn mark_visited(app: &AppHandle, url: &Url) {
    if let Some(o) = crate::mcp::policy::origin_of(url) {
        inner(app, |g| g.visited.insert(o));
    }
}

pub fn visited_origins(app: &AppHandle) -> HashSet<String> {
    inner(app, |g| g.visited.clone())
}

/// URLs that belong to the app itself (its own webview origins and the Vite dev server). The
/// browser panel must never show them: a page there would run with the app's IPC permissions.
pub fn is_app_url(u: &Url, dev_url: Option<&Url>) -> bool {
    match u.scheme() {
        "tauri" | "ipc" | "asset" | "amark-img" | "amark-source" => true,
        "http" | "https" => {
            let host = u.host_str().unwrap_or("");
            matches!(host, "tauri.localhost" | "ipc.localhost" | "asset.localhost" | "amark-img.localhost" | "amark-source.localhost")
                || dev_url.is_some_and(|d| d.scheme() == u.scheme() && d.host_str() == u.host_str() && d.port_or_known_default() == u.port_or_known_default())
        }
        _ => false,
    }
}

/// Reads one tab's native state and merges it.
async fn read_tab(app: &AppHandle, id: u32) {
    let Some(wv) = app.get_webview(&label_of(id)) else { return };
    let (tx, rx) = tokio::sync::oneshot::channel();
    native::read_nav(&wv, move |n| {
        let _ = tx.send(n);
    });
    let nav = tokio::time::timeout(Duration::from_secs(2), rx).await.ok().and_then(Result::ok).flatten();
    let Some(n) = nav else { return };
    let icon = inner(app, |g| apply_nav(g.tabs.get_mut(id)?, n));
    if let Some(page) = icon {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { fetch_favicon(&app, id, page).await });
    }
}

/// Merges a native reading into a tab. Returns the page whose icon should now be fetched.
fn apply_nav(tab: &mut tabs::Tab, n: native::NativeNav) -> Option<String> {
    if !tab.created {
        return None;
    }
    // With nothing loading there is no provisional navigation: the address is the document's.
    // While something loads, WebKit reports the address the view is going to (and still the old
    // document's title); what the view holds then is what `Tab::commit` last recorded.
    if !n.loading {
        tab.doc = n.url.clone();
    }
    let mut url = n.url.clone();
    let mut pending = false;
    if let Some((t, since)) = tab.target.clone() {
        if n.url == t || (!n.loading && since.elapsed() > Duration::from_millis(1500)) {
            tab.target = None;
        } else {
            // Navigation requested but not committed yet: show where we are going.
            url = t;
            pending = true;
        }
    }
    if !tab.has_content && !is_blank(&url) {
        tab.has_content = true;
    }
    // The title is the committed document's: it goes with the address only on that document's site.
    let site = crate::mcp::policy::site_of;
    let title = if site(&url) == site(&tab.doc) { n.title } else { String::new() };
    tab.nav = tabs::TabNav {
        url,
        title,
        loading: n.loading,
        progress: n.progress,
        can_go_back: n.can_go_back,
        can_go_forward: n.can_go_forward,
    };
    if pending || tab.nav.loading || tab.favicon_for == tab.nav.url || tab.background.is_some() {
        return None;
    }
    let origin = |u: &str| Url::parse(u).ok().and_then(|u| crate::mcp::policy::origin_of(&u));
    if origin(&tab.favicon_for) != origin(&tab.nav.url) {
        tab.favicon = None;
    }
    tab.favicon_for = tab.nav.url.clone();
    origin(&tab.nav.url).map(|_| tab.nav.url.clone())
}

/// Reads the page's own (same origin) icon as a small `data:` URL, from the isolated world.
const FAVICON_JS: &str = r#"
const link = document.querySelector('link[rel~="icon"]');
const url = new URL(link && link.getAttribute('href') ? link.getAttribute('href') : '/favicon.ico', location.href);
if (url.protocol !== 'data:' && url.origin !== location.origin) return "";
const res = await fetch(url.href, { signal: AbortSignal.timeout(4000) });
if (!res.ok) return "";
const blob = await res.blob();
if (!blob.size || blob.size > 32768 || !/^image\//.test(blob.type)) return "";
return await new Promise((done) => { const r = new FileReader(); r.onload = () => done(String(r.result)); r.onerror = () => done(""); r.readAsDataURL(blob); });
"#;

async fn fetch_favicon(app: &AppHandle, id: u32, page: String) {
    let Some(wv) = app.get_webview(&label_of(id)) else { return };
    let (tx, rx) = tokio::sync::oneshot::channel();
    native::call_js(&wv, FAVICON_JS.into(), "null".into(), true, move |r| {
        let _ = tx.send(r);
    });
    let Ok(Ok(Ok(data))) = tokio::time::timeout(Duration::from_secs(6), rx).await else { return };
    if !data.starts_with("data:image/") || data.len() > 48_000 {
        return;
    }
    inner(app, |g| {
        if let Some(t) = g.tabs.get_mut(id).filter(|t| t.favicon_for == page) {
            t.favicon = Some(data);
        }
    });
    publish(app);
}

/// Emits `browser://state` when it changed and saves the tabs.
fn publish(app: &AppHandle) {
    let (changed, save) = inner(app, |g| {
        let next = g.compose();
        let changed = (next != g.dto).then(|| next.clone());
        g.dto = next;
        let mut save = None;
        if !g.dto.loading {
            let tabs = g.tabs.persist();
            let text = tabs.to_string();
            if text != g.persisted {
                g.persisted = text;
                save = Some(tabs);
            }
        }
        (changed, save)
    });
    if let Some(tabs) = save {
        let _ = store::prefs_set(&app.state::<Db>(), &json!({ PREF_TABS: tabs }));
    }
    if let Some(dto) = changed {
        let _ = app.emit("browser://state", &dto);
    }
}

/// Reads the native state of every tab, publishes changes and returns the result.
pub(crate) async fn refresh_state(app: &AppHandle) -> BrowserStateDto {
    let ids: Vec<u32> = inner(app, |g| g.tabs.iter().filter(|t| t.created).map(|t| t.id).collect());
    for id in ids {
        read_tab(app, id).await;
    }
    publish(app);
    inner(app, |g| g.compose())
}

/// Reads one tab's state (publishing changes).
pub(crate) async fn refresh_tab(app: &AppHandle, id: u32) {
    read_tab(app, id).await;
    publish(app);
}

/// Shows the active tab's view when the panel is up and hides all others. Runs on the main thread
/// so that calls from different tasks cannot interleave.
fn sync_visibility(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || sync_on_main(&handle));
}

fn sync_on_main(app: &AppHandle) {
    let changes: Vec<(u32, bool)> = inner(app, |g| {
        let (panel, active) = (g.panel_visible, g.tabs.active_id());
        let mut out = Vec::new();
        for t in g.tabs.iter_mut().filter(|t| t.created && t.held == 0) {
            // Over a failed load the panel draws its own page.
            let want = panel && t.id == active && t.has_content && t.failure.is_none();
            if want != t.shown {
                t.shown = want;
                out.push((t.id, want));
            }
        }
        // Hide before showing, so two views are never stacked.
        out.sort_by_key(|c| c.1);
        out
    });
    let mut had_focus = false;
    for (id, show) in changes {
        let Some(wv) = app.get_webview(&label_of(id)) else { continue };
        if show {
            apply_bounds(app);
            let _ = wv.show();
            if had_focus {
                let _ = wv.set_focus();
                had_focus = false;
            }
        } else {
            #[cfg(target_os = "macos")]
            {
                had_focus |= events::has_focus(id);
            }
            let _ = wv.hide();
        }
    }
    if had_focus {
        // The view that had the keyboard is gone from the screen: hand it back to the app.
        if let Some(main) = app.get_webview(crate::MAIN_WINDOW) {
            let _ = main.set_focus();
        }
    }
    publish(app);
}

/// Puts the active tab's view over the slot.
fn apply_bounds(app: &AppHandle) {
    let (bounds, id) = inner(app, |g| {
        let t = g.tabs.active();
        (g.bounds, (t.created && t.held == 0).then_some(t.id))
    });
    let (Some((x, y, w, h)), Some(id)) = (bounds, id) else { return };
    if let Some(wv) = app.get_webview(&label_of(id)) {
        let _ = wv.set_bounds(Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(w.max(1.0), h.max(1.0)).into(),
        });
    }
}

// ----------------------------------------------------------------- creation

/// Makes sure a tab's native webview exists, loading `url` (or the tab's remembered page) when it
/// has to be created. Waits (up to 6 s) for the frontend to report bounds, which only happens once
/// the panel is on screen.
pub(crate) async fn ensure_webview(app: &AppHandle, id: u32, url: Option<Url>) -> Result<Webview, BrowserError> {
    if let Some(wv) = app.get_webview(&label_of(id)) {
        return Ok(wv);
    }
    let start = Instant::now();
    while inner(app, |g| g.bounds).is_none() {
        if start.elapsed() > Duration::from_secs(6) {
            return Err(BrowserError::NotOpen("The browser panel is not visible, so there is nowhere to show a page.".into()));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let state = app.state::<BrowserState>();
    let _guard = state.create_lock.lock().await;
    if let Some(wv) = app.get_webview(&label_of(id)) {
        return Ok(wv);
    }
    let pending = inner(app, |g| g.tabs.get(id).map(|t| t.pending_url.clone())).ok_or_else(|| no_such_tab(id))?;
    let url = url.or_else(|| pending.and_then(|u| u.parse().ok())).unwrap_or_else(blank_url);
    create_webview(app, id, url).await
}

fn no_such_tab(id: u32) -> BrowserError {
    BrowserError::NotOpen(format!("There is no tab {id}. browser_get_state lists the open tabs."))
}

async fn create_webview(app: &AppHandle, id: u32, url: Url) -> Result<Webview, BrowserError> {
    // Not `get_webview_window`: that is `None` as soon as the window holds a second webview.
    let main = app.get_window(crate::MAIN_WINDOW).ok_or_else(|| BrowserError::Internal("main window missing".into()))?;
    let ((x, y, w, h), on_screen) = inner(app, |g| {
        // A background tab needs no panel to have been shown: it brings its own size.
        if let Some((w, h)) = g.tabs.get(id).and_then(|t| t.background) {
            return Ok(((0.0, 0.0, f64::from(w), f64::from(h)), false));
        }
        let b = g.bounds.ok_or_else(|| BrowserError::NotOpen("no bounds yet".into()))?;
        Ok::<_, BrowserError>((b, g.panel_visible && g.tabs.active_id() == id && !is_blank(url.as_str())))
    })?;
    let blank = is_blank(url.as_str());
    let (a_new, a_load, a_title) = (app.clone(), app.clone(), app.clone());
    let dev_url = app.config().build.dev_url.clone();

    // The view starts empty: our delegates must be in place before the first real page loads.
    let builder = WebviewBuilder::new(label_of(id), WebviewUrl::External(blank_url()))
        .accept_first_mouse(true)
        .focused(false)
        .on_navigation(move |u| {
            if is_app_url(u, dev_url.as_ref()) {
                return false;
            }
            if matches!(u.scheme(), "http" | "https" | "about" | "file" | "data" | "blob") {
                true
            } else {
                // mailto:, tel:, custom app schemes: hand over to the system.
                let _ = open_external(u.as_str());
                false
            }
        })
        .on_new_window(move |u, _features| {
            // target=_blank and window.open become a new tab. This runs inside a WebKit callback
            // on the main thread, so the tab is created from a task.
            let h = a_new.clone();
            tauri::async_runtime::spawn(popup(h, id, u));
            NewWindowResponse::Deny
        })
        // Replaced by our own delegate (`delegates.rs`); these only make sure that without it
        // nothing is downloaded and nothing is granted.
        .on_download(|_, _| false)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_page_load(move |_wv, payload| {
            // `Started` is WebKit's "did commit": from here on the view holds this document.
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                inner(&a_load, |g| {
                    if let Some(t) = g.tabs.get_mut(id) {
                        t.commit(payload.url().as_str(), Instant::now());
                    }
                });
            }
            let h = a_load.clone();
            tauri::async_runtime::spawn(async move { refresh_tab(&h, id).await });
        })
        .on_document_title_changed(move |_wv, _title| {
            let h = a_title.clone();
            tauri::async_runtime::spawn(async move { refresh_tab(&h, id).await });
        });

    let wv = main
        .add_child(builder, LogicalPosition::new(if on_screen { x } else { OFFSCREEN_X }, y), LogicalSize::new(w.max(1.0), h.max(1.0)))
        .map_err(|e| BrowserError::Internal(format!("could not create the browser webview: {e}")))?;
    // Adding a child view makes AppKit lay the title bar out again.
    crate::window::place_traffic_lights(&main);

    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let installed = native::with_view(&wv, move |view| delegates::install(view, id, &handle)).await;
        if let Some(Err(e)) = installed {
            eprintln!("[amark] browser delegates not installed: {e}");
        }
    }

    let alive = inner(app, |g| {
        let Some(t) = g.tabs.get_mut(id) else { return false };
        t.created = true;
        t.shown = true; // add_child shows the view; sync_visibility corrects it
        t.pending_url = None;
        true
    });
    if !alive {
        // Closed while it was being created.
        discard_view(app, id);
        return Err(no_such_tab(id));
    }
    sync_visibility(app);
    if blank {
        publish(app);
    } else {
        navigate_tab(app, id, &url)?;
    }
    apply_bounds(app);
    Ok(wv)
}

pub(crate) fn navigate_tab(app: &AppHandle, id: u32, url: &Url) -> Result<(), BrowserError> {
    if is_app_url(url, app.config().build.dev_url.as_ref()) {
        return Err(BrowserError::Navigation("The browser panel cannot open AMark's own pages.".into()));
    }
    let wv = app.get_webview(&label_of(id)).ok_or_else(|| BrowserError::NotOpen("browser not open".into()))?;
    cancel_auth(app, id);
    inner(app, |g| {
        g.loads.remove(&id);
        let t = g.tabs.get_mut(id).ok_or_else(|| no_such_tab(id))?;
        t.has_content = true;
        t.failure = None;
        t.target = Some((url.to_string(), Instant::now()));
        t.nav.url = url.to_string();
        t.nav.loading = true;
        Ok::<_, BrowserError>(())
    })?;
    sync_visibility(app);
    publish(app);
    wv.navigate(url.clone()).map_err(|e| BrowserError::Navigation(e.to_string()))
}

// -------------------------------------------------------------------- tabs

/// Opens a new tab, loading `url` right away when the panel has been shown (else when the tab is).
pub(crate) async fn open_tab(app: &AppHandle, url: Option<Url>, activate: bool, opener: Option<u32>) -> Result<u32, BrowserError> {
    if let Some(u) = &url {
        if is_app_url(u, app.config().build.dev_url.as_ref()) {
            return Err(BrowserError::Navigation("The browser panel cannot open AMark's own pages.".into()));
        }
    }
    let (id, load) = inner(app, |g| {
        let id = g.tabs.open(opener, activate)?;
        let driven = opener.and_then(|o| g.tabs.get(o)).is_some_and(|t| t.agent_driven);
        if let Some(t) = g.tabs.get_mut(id) {
            t.agent_driven = driven;
            if let Some(u) = &url {
                t.pending_url = Some(u.to_string());
                t.nav.url = u.to_string();
            }
        }
        Ok::<_, String>((id, url.is_some() && g.bounds.is_some()))
    })
    .map_err(BrowserError::Navigation)?;
    sync_visibility(app);
    publish(app);
    if load {
        ensure_webview(app, id, None).await?;
    }
    Ok(id)
}

/// A page asked for a new window. Boxed with an explicit `Send`: creating the new tab's view
/// installs this very handler again, which the compiler cannot reason through.
fn popup(app: AppHandle, opener: u32, url: Url) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move { open_popup(&app, opener, url).await })
}

async fn open_popup(app: &AppHandle, opener: u32, url: Url) {
    let refuse = |app: &AppHandle, why: &str| {
        inner(app, |g| {
            g.notice(opener, format!("Blocked a new window: {why}."));
            g.log(opener, format!("the page tried to open a new window; blocked: {why}"));
        });
        publish(app);
    };
    if is_app_url(&url, app.config().build.dev_url.as_ref()) {
        return refuse(app, "AMark's own pages cannot be opened here");
    }
    match url.scheme() {
        "http" | "https" | "blob" => {}
        "mailto" | "tel" => {
            let _ = open_external(url.as_str());
            return;
        }
        "about" => return refuse(app, "the page asked for an empty window it would write into, which tabs do not support"),
        _ => return refuse(app, "this kind of address cannot open in a new tab"),
    }
    if inner(app, |g| g.tabs.get(opener).is_some_and(|t| t.background.is_some())) {
        return;
    }
    let (allowed, activate) = inner(app, |g| {
        let active = g.tabs.active_id();
        (g.tabs.get_mut(opener).is_some_and(|t| t.allow_popup(Instant::now())), active == opener)
    });
    if !allowed {
        return refuse(app, "this page opens too many windows");
    }
    match open_tab(app, Some(url.clone()), activate, Some(opener)).await {
        Ok(id) => {
            inner(app, |g| {
                let e = g.log(opener, if activate { "the page opened a new tab (now the active tab)" } else { "the page opened a new tab" });
                e.opened = Some(id);
                e.url = Some(url.to_string());
            });
        }
        Err(e) => refuse(app, &e.to_string()),
    }
}

/// Destroys a tab's native view, answering whatever it still waits for.
fn discard_view(app: &AppHandle, id: u32) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        {
            if events::has_focus(id) {
                if let Some(main) = handle.get_webview(crate::MAIN_WINDOW) {
                    let _ = main.set_focus();
                }
            }
            delegates::remove(id);
        }
        if let Some(wv) = handle.get_webview(&label_of(id)) {
            let _ = wv.close();
        }
    });
}

pub(crate) async fn close_tab(app: &AppHandle, id: u32) -> Result<(), BrowserError> {
    let closed = inner(app, |g| {
        let closed = g.tabs.close(id)?;
        g.auths.retain(|a| a.tab != id);
        g.notices.retain(|n| n.tab != id);
        for d in g.downloads.iter_mut().filter(|d| d.tab == id && d.status == DownloadStatus::Waiting) {
            d.status = DownloadStatus::Cancelled;
        }
        Some(closed)
    })
    .ok_or_else(|| no_such_tab(id))?;
    inner(app, |g| g.loads.remove(&id));
    if closed.removed.created {
        discard_view(app, id);
    }
    show_tab(app, closed.active).await
}

pub(crate) async fn activate_tab(app: &AppHandle, id: u32) -> Result<(), BrowserError> {
    if !inner(app, |g| g.tabs.activate(id)) {
        return Err(no_such_tab(id));
    }
    show_tab(app, id).await
}

/// After the active tab changed: update the views, and load a restored page that is now on screen.
async fn show_tab(app: &AppHandle, id: u32) -> Result<(), BrowserError> {
    sync_visibility(app);
    publish(app);
    let load = inner(app, |g| g.panel_visible && g.bounds.is_some() && g.tabs.get(id).is_some_and(|t| !t.created && t.pending_url.is_some()));
    if load {
        ensure_webview(app, id, None).await?;
    }
    Ok(())
}

// ------------------------------------------------- agent bookkeeping, events

/// The agent is about to act on a tab.
pub(crate) fn agent_drives(app: &AppHandle, id: u32, approved_nav: Option<&Url>) {
    inner(app, |g| {
        if let Some(t) = g.tabs.get_mut(id) {
            t.agent_driven = true;
            if let Some(u) = approved_nav {
                t.approved_nav = Some(u.to_string());
            }
        }
    });
}

/// The user clicked or typed in a tab, or used the panel's buttons for it: it is theirs again.
fn user_touched(app: &AppHandle, id: u32) {
    inner(app, |g| {
        if let Some(t) = g.tabs.get_mut(id) {
            t.agent_driven = false;
            t.approved_nav = None;
        }
    });
}

/// A mark in the event log, for [`events_since`].
pub(crate) fn event_mark(app: &AppHandle) -> u64 {
    inner(app, |g| g.next_id)
}

/// What happened since `mark` in `tab` and in the tabs it opened since.
pub(crate) fn events_since(app: &AppHandle, mark: u64, tab: u32) -> Vec<Event> {
    inner(app, |g| g.events_since(mark, tab))
}

pub(crate) fn auth_pending(app: &AppHandle, id: u32) -> Option<String> {
    inner(app, |g| {
        g.auths.iter().find(|a| a.tab == id).map(|a| format!("{} asks for a user name and password; only the user can enter them, in the browser panel", a.host))
    })
}

/// A tool's name without the `mcp__amark__` prefix.
fn short_tool(name: &str) -> &str {
    name.strip_prefix("mcp__amark__").unwrap_or(name)
}

impl Inner {
    /// The tab a browser call means when its approval is asked for: the one it names, else the one
    /// that is active *now*. `None`: not a browser call, a call that opens its own new tab, or a
    /// tab that does not exist (the tool says so itself).
    fn target_tab(&self, tool: &str, args: &Map<String, Value>) -> Option<u32> {
        if !tool.starts_with("browser_") || args.get("new_tab").and_then(Value::as_bool) == Some(true) {
            return None;
        }
        let named = args.get("tab").and_then(Value::as_u64).and_then(|t| u32::try_from(t).ok());
        let id = named.unwrap_or_else(|| self.tabs.active_id());
        self.tabs.get(id).map(|_| id)
    }
}

/// The tab a browser call means (`tab`, else the active one) and the address of the page a read
/// of it gives, fresh from the view: the document the view holds. While a navigation has started
/// and not committed that is *not* the address bar's (review A1): a read or a capture then still
/// meets the old page. `None`: there is no such tab.
pub async fn tab_page(app: &AppHandle, tab: Option<u32>) -> Option<(u32, String)> {
    let id = tab.unwrap_or_else(|| active_id(app));
    if app.get_webview(&label_of(id)).is_some() {
        read_tab(app, id).await;
    }
    inner(app, |g| g.tabs.get(id).map(|t| (id, t.page_url().to_owned())))
}

/// Which document a capture of the tab taken now shows, and whether the view may still paint the
/// one before it.
pub(crate) fn held(app: &AppHandle, tab: u32) -> Option<(tabs::Held, bool)> {
    inner(app, |g| g.tabs.get(tab).map(|t| (t.held(), t.settling(Instant::now()))))
}

/// The tab an approval for a browser call is about, settled when the approval is asked for: the
/// card names it (`title`, `url`), and the approval carries `target` to the call, which then runs
/// there or not at all (`agent::approvals::Target::check`). There is no table of pending targets
/// to expire or to be overwritten by another chat's identical request.
pub struct ApprovalTarget {
    pub target: crate::agent::approvals::Target,
    pub title: String,
    pub url: String,
}

/// The title and address of the page a tab's view holds, as last read. (The title is empty while
/// the address bar is on its way to another site.)
pub fn tab_info(app: &AppHandle, tab: u32) -> Option<(String, String)> {
    inner(app, |g| g.tabs.get(tab).map(|t| (t.nav.title.clone(), t.page_url().to_owned())))
}

pub async fn approval_target(app: &AppHandle, tool_name: &str, input: &Value) -> Option<ApprovalTarget> {
    let args = input.as_object()?;
    let tab = inner(app, |g| g.target_tab(short_tool(tool_name), args))?;
    // Fresh from the view: the site is part of what the user approves.
    let (_, url) = tab_page(app, Some(tab)).await?;
    let (title, _) = tab_info(app, tab)?;
    Some(ApprovalTarget { target: crate::agent::approvals::Target { tab, site: crate::mcp::policy::site_of(&url), element: None }, title, url })
}

/// The turn of the chat `session` ended: the marks that only linger after its calls go; other
/// chats' marks stay (see `activity`).
pub(crate) fn turn_ended(app: &AppHandle, session: &str) {
    if app.try_state::<BrowserState>().is_none() {
        return;
    }
    inner(app, |g| {
        for t in g.tabs.iter_mut() {
            t.activity.turn_ended(session);
        }
    });
    publish(app);
}

/// Marks a tab as in use by the agent for as long as the returned value lives.
pub(crate) struct Using {
    app: AppHandle,
    tab: u32,
    what: AgentUse,
    /// The chat that uses the tab (its session id), if a chat does.
    by: Option<String>,
}

/// `by`: the session id of the chat that uses the tab, so that only the end of its turn takes the mark.
pub(crate) fn agent_uses(app: &AppHandle, tab: u32, what: AgentUse, by: Option<&str>) -> Using {
    inner(app, |g| {
        if let Some(t) = g.tabs.get_mut(tab) {
            t.activity.begin(what);
        }
    });
    publish(app);
    Using { app: app.clone(), tab, what, by: by.map(str::to_owned) }
}

impl Drop for Using {
    fn drop(&mut self) {
        inner(&self.app, |g| {
            if let Some(t) = g.tabs.get_mut(self.tab) {
                t.activity.end(self.what, Instant::now(), self.by.as_deref());
            }
        });
        publish(&self.app);
    }
}

// ----------------------------------------- callbacks from the native delegates

/// What to do with a download that is about to start.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) enum DownloadPlan {
    Save { id: u64, path: PathBuf },
    Ask { id: u64 },
    Refuse,
}

fn download_dir(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().download_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// A name in the download folder no file and no running download uses.
fn free_path(g: &Inner, dir: &std::path::Path, name: &str) -> Option<PathBuf> {
    let reserved: HashSet<PathBuf> = g.downloads.iter().filter(|d| d.status == DownloadStatus::Downloading).map(|d| PathBuf::from(&d.path)).collect();
    downloads::unique_path(dir, name, &reserved)
}

fn file_name_of(path: &std::path::Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn trim_downloads(g: &mut Inner) {
    let finished = |d: &DownloadDto| !matches!(d.status, DownloadStatus::Waiting | DownloadStatus::Downloading);
    while g.downloads.iter().filter(|d| finished(d)).count() > MAX_FINISHED_DOWNLOADS {
        if let Some(i) = g.downloads.iter().position(finished) {
            g.downloads.remove(i);
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn download_plan(app: &AppHandle, tab: u32, requested: Option<&Url>, responded: Option<&Url>, suggested: &str) -> DownloadPlan {
    // A page read in the background never leaves a file behind.
    let background = inner(app, |g| {
        let background = g.tabs.get(tab).is_some_and(|t| t.background.is_some());
        if background {
            g.loads.entry(tab).or_default().download = true;
        }
        background
    });
    if background {
        return DownloadPlan::Refuse;
    }
    let autonomy = autonomy_of(app);
    let dir = download_dir(app);
    let plan = inner(app, |g| {
        let active = g.downloads.iter().filter(|d| matches!(d.status, DownloadStatus::Waiting | DownloadStatus::Downloading)).count();
        let name = downloads::sanitize_filename(suggested);
        let path = dir.as_deref().and_then(|dir| free_path(g, dir, &name));
        let Some(path) = path.filter(|_| active < downloads::MAX_ACTIVE) else {
            g.notice(tab, format!("Could not download {name}."));
            g.log(tab, "a download was refused (too many downloads, or no Downloads folder)").detail = Some(name);
            return DownloadPlan::Refuse;
        };
        let t = g.tabs.get(tab);
        let by_agent = t.is_some_and(|t| t.agent_driven);
        let origin = downloads::Origin {
            agent_driven: by_agent,
            approved_nav: t.and_then(|t| t.approved_nav.as_deref()),
            requested,
            responded,
        };
        let decision = downloads::decide(&origin, autonomy, &g.visited);
        let source = responded.or(requested);
        let host = source.map(downloads::source_name).unwrap_or_default();
        // The tab's page, else (a tab that only ever downloaded) where the file comes from.
        let site = site_or_unknown(t.map(tabs::Tab::page_url).filter(|u| crate::mcp::policy::site_of(u).is_some()).or(source.map(Url::as_str)));
        let id = g.id();
        let (status, detail) = match &decision {
            crate::mcp::policy::NavDecision::Allow => (DownloadStatus::Downloading, String::new()),
            crate::mcp::policy::NavDecision::Ask(why) => (DownloadStatus::Waiting, why.clone()),
        };
        let file_name = file_name_of(&path);
        match status {
            DownloadStatus::Waiting => {
                g.log_for(tab, site.clone(), "a download waits for the user to allow it in the browser panel").detail = Some(format!("{file_name} from {host}: {detail}"));
            }
            _ => g.log_for(tab, site.clone(), "a download started").detail = Some(format!("{} (from {host})", path.display())),
        }
        g.downloads.push(DownloadDto { id, tab, file_name, path: path.display().to_string(), host, status, detail, by_agent, site });
        trim_downloads(g);
        match status {
            DownloadStatus::Waiting => DownloadPlan::Ask { id },
            _ => DownloadPlan::Save { id, path },
        }
    });
    publish(app);
    plan
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn download_finished(app: &AppHandle, id: u64, error: Option<String>) {
    inner(app, |g| {
        let Some(d) = g.downloads.iter_mut().find(|d| d.id == id) else { return };
        d.status = if error.is_some() { DownloadStatus::Failed } else { DownloadStatus::Done };
        d.detail = error.clone().unwrap_or_default();
        let (tab, site) = (d.tab, d.site.clone());
        let (what, detail) = match &error {
            None => ("a download finished", d.path.clone()),
            Some(e) => ("a download failed", format!("{}: {e}", d.file_name)),
        };
        g.log_for(tab, site, what).detail = Some(detail);
        trim_downloads(g);
    });
    publish(app);
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn permission_denied(app: &AppHandle, tab: u32, what: &str, host: &str) {
    inner(app, |g| {
        g.notice(tab, format!("Blocked {host} from using {what}. AMark's browser does not grant permissions."));
        g.log(tab, format!("the page was denied the use of {what}")).detail = Some(format!("asked by {host}"));
    });
    publish(app);
}

/// May a file picker open for this tab? Not when the agent's actions caused it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn file_panel_allowed(app: &AppHandle, tab: u32) -> bool {
    let allowed = inner(app, |g| {
        if g.tabs.get(tab).is_some_and(|t| t.background.is_some()) {
            return false;
        }
        let driven = g.tabs.get(tab).is_some_and(|t| t.agent_driven);
        if driven {
            g.notice(tab, "Cancelled a file chooser the agent opened. To choose a file, click the page yourself.".into());
            g.log(tab, "a file chooser was cancelled: only the user can choose files");
        }
        !driven
    });
    publish(app);
    allowed
}

/// The main frame of a tab got a response (an HTTP status for web pages).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn main_response(app: &AppHandle, tab: u32, status: Option<u16>) {
    inner(app, |g| {
        if g.tabs.get(tab).is_some() {
            g.loads.insert(tab, background::LoadInfo { status, ..Default::default() });
        }
    });
}

/// A load of a tab's main frame failed. `provisional`: no page arrived at all (the view still holds
/// what it held), and `failing` is the address that was being loaded.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn load_failed(app: &AppHandle, tab: u32, domain: String, code: i64, message: String, provisional: bool, failing: Option<String>) {
    if failure::is_cancellation(&domain, code) {
        return;
    }
    let reason = failure::describe(&domain, code, &message);
    let dev_url = app.config().build.dev_url.clone();
    let shown = inner(app, |g| {
        if g.tabs.get(tab).is_none() {
            return false;
        }
        g.loads.entry(tab).or_default().error = Some((domain, code, message));
        if g.tabs.get(tab).is_some_and(|t| t.background.is_some()) {
            return false;
        }
        if provisional {
            g.fail_tab(tab, failing, reason, dev_url.as_ref())
        } else {
            g.notice(tab, format!("The page did not finish loading: {reason}"));
            g.log(tab, "the page did not finish loading").detail = Some(reason);
            false
        }
    });
    if shown {
        sync_visibility(app);
    }
    publish(app);
    // The view's own address is the one before the load again.
    let app = app.clone();
    tauri::async_runtime::spawn(async move { refresh_tab(&app, tab).await });
}

/// A tab starts to load something (whoever asked): an earlier failure is history.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn load_started(app: &AppHandle, tab: u32) {
    if inner(app, |g| g.tabs.get_mut(tab).and_then(|t| t.failure.take()).is_some()) {
        sync_visibility(app);
        publish(app);
    }
}

impl Inner {
    /// Records that `tab` shows nothing of the address it was asked to load. True when it did.
    fn fail_tab(&mut self, tab: u32, failing: Option<String>, reason: String, dev_url: Option<&Url>) -> bool {
        let Some(t) = self.tabs.get_mut(tab) else { return false };
        let asked = t.target.as_ref().map(|(u, _)| u.clone());
        let url = failing.or(asked).unwrap_or_else(|| t.nav.url.clone());
        if is_blank(&url) || Url::parse(&url).is_ok_and(|u| is_app_url(&u, dev_url)) {
            return false;
        }
        t.target = None;
        t.nav.loading = false;
        t.pending_url = None;
        t.failure = Some(failure::LoadFailure { url: url.clone(), reason: reason.clone() });
        // The address is the failed page's: only a reader of *its* site is told it.
        let site = site_or_unknown(Some(&url));
        self.log_for(tab, site, "a page could not be loaded").detail = Some(format!("{url}: {reason}"));
        true
    }
}

/// Is a sign-in challenge from the server of the page itself (not of something embedded in it)?
pub fn same_server(page: Option<&Url>, protocol: &str, host: &str, port: u16) -> bool {
    page.is_some_and(|p| {
        p.host_str().is_some_and(|h| h.trim_matches(['[', ']']).eq_ignore_ascii_case(host.trim_matches(['[', ']'])))
            && p.port_or_known_default() == Some(port)
            && (protocol.is_empty() || p.scheme().eq_ignore_ascii_case(protocol))
    })
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn auth_requested(app: &AppHandle, id: u64, tab: u32, host: &str, port: u16, realm: &str, insecure: bool, failed: bool) {
    inner(app, |g| {
        g.auths.push(AuthDto { id, tab, host: host.to_owned(), port, realm: realm.chars().take(120).collect(), insecure, failed });
        g.log(tab, "the page's server asks for a user name and password; only the user can enter them, in the browser panel").detail = Some(format!("asked by {host}"));
    });
    publish(app);
}

fn cancel_auth(app: &AppHandle, tab: u32) {
    if !inner(app, |g| g.auths.iter().any(|a| a.tab == tab)) {
        return;
    }
    inner(app, |g| g.auths.retain(|a| a.tab != tab));
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(move || {
            delegates::cancel_auth(tab);
        });
    }
}

fn autonomy_of(app: &AppHandle) -> crate::mcp::policy::Autonomy {
    store::prefs_get(&app.state::<Db>())
        .ok()
        .map(|p| crate::mcp::policy::Autonomy::parse(p.get(crate::mcp::policy::PREF_AUTONOMY).and_then(Value::as_str)))
        .unwrap_or_default()
}

// ------------------------------------------------------------ url handling

/// Turns address-bar input into a URL: explicit URLs as typed, bare hosts get https (http for
/// local addresses), anything else becomes a DuckDuckGo search.
pub fn normalize_input(raw: &str) -> Result<Url, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("Enter a URL or a search".into());
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("file://") || lower == "about:blank" {
        return Url::parse(s).map_err(|e| format!("Invalid URL: {e}"));
    }
    if !s.chars().any(char::is_whitespace) {
        let host = s.split(['/', '?', '#']).next().unwrap_or(s);
        let hostname = host.rsplit_once(':').filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty()).map_or(host, |(h, _)| h);
        let local = hostname == "localhost" || hostname.ends_with(".localhost") || hostname.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_loopback() || ip.is_private());
        let has_scheme = lower.split_once(':').is_some_and(|(sch, rest)| {
            !sch.is_empty() && sch.chars().all(|c| c.is_ascii_alphabetic()) && !rest.starts_with(|c: char| c.is_ascii_digit()) && sch.len() > 1
        });
        if has_scheme && !local {
            // e.g. "mailto:x", "javascript:..." — never navigate the page there; search instead.
        } else if local {
            return Url::parse(&format!("http://{s}")).map_err(|e| format!("Invalid URL: {e}"));
        } else if hostname.contains('.') && !hostname.starts_with('.') && !hostname.ends_with('.') && hostname.parse::<std::net::Ipv4Addr>().is_ok() | hostname.chars().any(|c| c.is_ascii_alphabetic()) {
            return Url::parse(&format!("https://{s}")).map_err(|e| format!("Invalid URL: {e}"));
        }
    }
    Url::parse_with_params(SEARCH_URL, &[("q", s)]).map_err(|e| e.to_string())
}

pub(crate) fn open_external(url: &str) -> Result<(), String> {
    let ok = url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:") || url.starts_with("tel:");
    if !ok {
        return Err("Only web and mail links can be opened externally".into());
    }
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(not(target_os = "macos"))]
    let cmd = "xdg-open";
    std::process::Command::new(cmd).arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- commands

/// The app's commands answer only the app's own webview. Browser tabs are remote pages, which
/// Tauri already refuses; this does not depend on how a page's URL is classified.
pub fn app_webview_only(handler: impl Fn(Invoke) -> bool + Send + Sync + 'static) -> impl Fn(Invoke) -> bool + Send + Sync + 'static {
    move |invoke: Invoke| {
        if invoke.message.webview_ref().label() != crate::MAIN_WINDOW {
            invoke.resolver.reject("this webview has no access to AMark");
            return true;
        }
        handler(invoke)
    }
}

type CmdResult<T> = Result<T, BrowserError>;

fn active_id(app: &AppHandle) -> u32 {
    inner(app, |g| g.tabs.active_id())
}

fn active_view(app: &AppHandle) -> Option<Webview> {
    app.get_webview(&label_of(active_id(app)))
}

#[tauri::command]
pub async fn browser_state(app: AppHandle) -> BrowserStateDto {
    refresh_state(&app).await
}

/// Sync on purpose: sync commands run in order on the main thread, so a burst of bounds updates
/// during a divider drag can never be applied out of order.
#[tauri::command]
pub fn browser_set_bounds(app: AppHandle, x: f64, y: f64, width: f64, height: f64) {
    if !(x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite()) || width < 1.0 || height < 1.0 {
        return;
    }
    let load = inner(&app, |g| {
        g.bounds = Some((x, y, width, height));
        let t = g.tabs.active();
        (g.panel_visible && !t.created && t.pending_url.is_some()).then_some(t.id)
    });
    apply_bounds(&app);
    if let Some(id) = load {
        tauri::async_runtime::spawn(async move {
            let _ = ensure_webview(&app, id, None).await;
        });
    }
}

/// Frontend: should the native view be on screen? False while hidden or covered by an HTML overlay.
#[tauri::command]
pub async fn browser_set_visible(app: AppHandle, visible: bool) -> CmdResult<()> {
    inner(&app, |g| g.panel_visible = visible);
    show_tab(&app, active_id(&app)).await
}

/// `tab`: the tab to load it in (one the caller has just opened for it); without it the active one.
/// A caller that means a certain tab names it: which tab is active can change under it.
#[tauri::command]
pub async fn browser_navigate(app: AppHandle, input: String, tab: Option<u32>) -> CmdResult<()> {
    let url = normalize_input(&input).map_err(BrowserError::Navigation)?;
    if is_app_url(&url, app.config().build.dev_url.as_ref()) {
        return Err(BrowserError::Navigation("The browser panel cannot open AMark's own pages.".into()));
    }
    // The user typed it: its site counts as visited for the agent's navigation policy.
    let id = match tab {
        Some(id) if inner(&app, |g| g.tabs.get(id).is_none()) => return Err(no_such_tab(id)),
        Some(id) => id,
        None => active_id(&app),
    };
    mark_visited(&app, &url);
    user_touched(&app, id);
    if app.get_webview(&label_of(id)).is_some() {
        navigate_tab(&app, id, &url)
    } else {
        ensure_webview(&app, id, Some(url)).await.map(|_| ())
    }
}

/// Where a link written in a document leads, and whether following it needs the user's yes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LinkDestination {
    /// The address as it will be loaded.
    pub url: String,
    /// The host that answers (with its port, if not the usual one): not what the link's text says,
    /// and not a name before an `@`.
    pub host: String,
    /// Why the user is asked first; `None` where the agent could have gone by itself.
    pub ask: Option<String>,
}

/// A link in a document is text that an agent, or whoever wrote the file, chose: the Formatted view
/// shows its words, not its address. Following one is therefore judged like a navigation of the
/// agent (`mcp::policy::nav_decision`): a site not opened in the panel before, or an address that
/// can carry data, needs the user's yes with the destination in sight. Only web addresses: a link
/// is never turned into a search.
pub fn link_destination(href: &str, autonomy: crate::mcp::policy::Autonomy, visited: &HashSet<String>, dev_url: Option<&Url>) -> Result<LinkDestination, String> {
    let url = Url::parse(href.trim()).map_err(|e| format!("Invalid URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Only web links open in the browser panel.".into());
    }
    if is_app_url(&url, dev_url) {
        return Err("The browser panel cannot open AMark's own pages.".into());
    }
    let ask = match crate::mcp::policy::nav_decision(autonomy, visited, &url) {
        crate::mcp::policy::NavDecision::Allow => None,
        crate::mcp::policy::NavDecision::Ask(why) => Some(why),
    };
    Ok(LinkDestination { host: downloads::source_name(&url), url: url.into(), ask })
}

fn link_destination_of(app: &AppHandle, href: &str) -> CmdResult<LinkDestination> {
    link_destination(href, autonomy_of(app), &visited_origins(app), app.config().build.dev_url.as_ref()).map_err(BrowserError::Navigation)
}

/// What following a document's link would open, for the question the frontend asks first.
#[tauri::command]
pub fn browser_link_destination(app: AppHandle, href: String) -> CmdResult<LinkDestination> {
    link_destination_of(&app, &href)
}

/// Follows a link of a document in the active tab (⌥Enter, Format > Follow Link). Unlike an
/// address the user typed (`browser_navigate`), this never makes the site "visited": a keystroke
/// on text the agent may have written must not open a way out that the agent can then use without
/// a card. `confirmed`: the user said yes to the destination; without it only what
/// [`link_destination`] allows is opened. The tab counts as driven by the agent until the user
/// touches the page, so a download the link starts is judged like one of the agent.
#[tauri::command]
pub async fn browser_follow_link(app: AppHandle, href: String, confirmed: bool) -> CmdResult<()> {
    let dest = link_destination_of(&app, &href)?;
    if dest.ask.is_some() && !confirmed {
        return Err(BrowserError::Navigation(format!("Following this link to {} needs your confirmation.", dest.host)));
    }
    let url = Url::parse(&dest.url).map_err(|e| BrowserError::Navigation(e.to_string()))?;
    let id = active_id(&app);
    agent_drives(&app, id, Some(&url));
    if app.get_webview(&label_of(id)).is_some() {
        navigate_tab(&app, id, &url)
    } else {
        ensure_webview(&app, id, Some(url)).await.map(|_| ())
    }
}

#[tauri::command]
pub fn browser_back(app: AppHandle) {
    history_cmd(&app, native::HistoryAction::Back);
}
#[tauri::command]
pub fn browser_forward(app: AppHandle) {
    history_cmd(&app, native::HistoryAction::Forward);
}
#[tauri::command]
pub fn browser_reload(app: AppHandle) {
    history_cmd(&app, native::HistoryAction::Reload);
}
#[tauri::command]
pub fn browser_stop(app: AppHandle) {
    history_cmd(&app, native::HistoryAction::Stop);
}

fn history_cmd(app: &AppHandle, action: native::HistoryAction) {
    let id = active_id(app);
    user_touched(app, id);
    if let Some(failure) = inner(app, |g| g.tabs.get(id).and_then(|t| t.failure.clone())) {
        match action {
            // "Try again": the address that failed, not the page the view still holds.
            native::HistoryAction::Reload => {
                if let Ok(url) = failure.url.parse() {
                    let _ = navigate_tab(app, id, &url);
                }
                return;
            }
            // Back from the failure is back to that page.
            native::HistoryAction::Back if inner(app, |g| g.tabs.get(id).is_some_and(|t| !is_blank(&t.nav.url))) => {
                load_started(app, id);
                return;
            }
            native::HistoryAction::Back => {}
            native::HistoryAction::Forward | native::HistoryAction::Stop => return,
        }
    }
    if let Some(wv) = active_view(app) {
        native::history(&wv, action);
    }
}

#[tauri::command]
pub async fn browser_tab_new(app: AppHandle) -> CmdResult<u32> {
    open_tab(&app, None, true, None).await
}

#[tauri::command]
pub async fn browser_tab_close(app: AppHandle, tab: u32) -> CmdResult<()> {
    close_tab(&app, tab).await
}

#[tauri::command]
pub async fn browser_tab_activate(app: AppHandle, tab: u32) -> CmdResult<()> {
    activate_tab(&app, tab).await
}

#[derive(Debug, Serialize)]
pub struct FindDto {
    pub found: bool,
    pub count: Option<u64>,
    /// 1-based position of the selected match.
    pub current: Option<u64>,
}

/// Find in the active page. `fresh`: the query changed, so the search starts again.
#[tauri::command]
pub async fn browser_find(app: AppHandle, query: String, backwards: bool, fresh: bool) -> CmdResult<FindDto> {
    let wv = active_view(&app).ok_or_else(|| BrowserError::NotOpen("browser not open".into()))?;
    if fresh {
        automation::agent(&wv, "findReset", json!({ "clear": query.is_empty() })).await?;
    }
    if query.is_empty() {
        return Ok(FindDto { found: false, count: None, current: None });
    }
    let found = native::find(&wv, query.clone(), backwards).await.map_err(BrowserError::Internal)?;
    let n = automation::agent(&wv, "findCount", json!({ "query": query })).await.unwrap_or(Value::Null);
    let count = n["count"].as_u64().filter(|c| *c > 0 || !found);
    Ok(FindDto { found, count, current: n["current"].as_u64() })
}

#[tauri::command]
pub async fn browser_download_respond(app: AppHandle, id: u64, allow: bool) -> CmdResult<()> {
    let dir = download_dir(&app);
    let path = inner(&app, |g| {
        let i = g.downloads.iter().position(|d| d.id == id && d.status == DownloadStatus::Waiting)?;
        let name = g.downloads[i].file_name.clone();
        let path = if allow { dir.as_deref().and_then(|dir| free_path(g, dir, &name)) } else { None };
        let d = &mut g.downloads[i];
        d.detail = String::new();
        match &path {
            Some(p) => {
                d.status = DownloadStatus::Downloading;
                d.path = p.display().to_string();
                d.file_name = file_name_of(p);
            }
            None => d.status = DownloadStatus::Cancelled,
        }
        let (tab, site) = (d.tab, d.site.clone());
        let (what, detail) = if path.is_some() { ("the user allowed a download", d.path.clone()) } else { ("the user did not allow a download", d.file_name.clone()) };
        g.log_for(tab, site, what).detail = Some(detail);
        Some(path)
    });
    publish(&app);
    let Some(path) = path else { return Ok(()) };
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(move || {
            delegates::answer_download(id, path);
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = path;
    Ok(())
}

#[tauri::command]
pub fn browser_download_dismiss(app: AppHandle, id: u64) {
    inner(&app, |g| g.downloads.retain(|d| d.id != id || matches!(d.status, DownloadStatus::Waiting | DownloadStatus::Downloading)));
    publish(&app);
}

#[tauri::command]
pub fn browser_notice_dismiss(app: AppHandle, id: u64) {
    inner(&app, |g| g.notices.retain(|n| n.id != id));
    publish(&app);
}

/// The user's answer to a sign-in prompt; no `username` cancels. The values go straight to WebKit:
/// they are not logged, stored or visible to the agent.
#[tauri::command]
pub fn browser_auth_respond(app: AppHandle, id: u64, username: Option<String>, password: Option<String>) {
    inner(&app, |g| {
        let signed = username.is_some();
        if let Some(tab) = g.auths.iter().find(|a| a.id == id).map(|a| a.tab) {
            g.auths.retain(|a| a.id != id);
            g.log(tab, if signed { "the user entered a sign-in" } else { "the user cancelled a sign-in" });
        }
    });
    #[cfg(target_os = "macos")]
    {
        let credential = username.map(|u| (u, password.unwrap_or_default()));
        let _ = app.run_on_main_thread(move || {
            delegates::answer_auth(id, credential);
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = password;
    publish(&app);
}

#[tauri::command]
pub fn browser_open_external(app: AppHandle, url: Option<String>) -> CmdResult<()> {
    let url = url.unwrap_or_else(|| inner(&app, |g| g.tabs.active().nav.url.clone()));
    open_external(&url).map_err(BrowserError::Navigation)
}

/// PNG data URL of the page, shown in the panel while an HTML overlay hides the native view.
#[tauri::command]
pub async fn browser_snapshot_image(app: AppHandle) -> CmdResult<String> {
    use base64::Engine;
    let wv = active_view(&app).ok_or_else(|| BrowserError::NotOpen("browser not open".into()))?;
    let png = automation::screenshot_png(&wv).await?;
    Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)))
}

/// Is the keyboard focus inside the native browser view? (Used for Mod-L and Mod-F.)
#[tauri::command]
pub async fn browser_has_focus(app: AppHandle) -> bool {
    let Some(wv) = active_view(&app) else { return false };
    let (tx, rx) = tokio::sync::oneshot::channel();
    native::has_focus(&wv, move |f| {
        let _ = tx.send(f);
    });
    tokio::time::timeout(Duration::from_secs(1), rx).await.ok().and_then(Result::ok).unwrap_or(false)
}

/// Gives the keyboard to the page of the active tab, when it is on screen ("Focus page", Enter in
/// the address bar, after closing the find bar, or after ⌘W closed the tab that had it): its
/// `WKWebView` becomes the window's first responder. True when it did.
#[tauri::command]
pub async fn browser_focus_page(app: AppHandle) -> bool {
    let id = active_id(&app);
    if !inner(&app, |g| g.tabs.get(id).is_some_and(|t| t.shown)) {
        return false;
    }
    let Some(wv) = app.get_webview(&label_of(id)) else { return false };
    let (tx, rx) = tokio::sync::oneshot::channel();
    native::focus(&wv, move |f| {
        let _ = tx.send(f);
    });
    tokio::time::timeout(Duration::from_secs(1), rx).await.ok().and_then(Result::ok).unwrap_or(false)
}

/// Moves keyboard focus back to the app's own webview (address bar focus, closing the panel).
#[tauri::command]
pub fn browser_focus_main(app: AppHandle) {
    if let Some(wv) = app.get_webview(crate::MAIN_WINDOW) {
        let _ = wv.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(s: &str) -> String {
        normalize_input(s).unwrap().to_string()
    }

    #[test]
    fn explicit_urls_are_kept() {
        assert_eq!(n("https://example.com/a?b=1"), "https://example.com/a?b=1");
        assert_eq!(n("http://example.com"), "http://example.com/");
        assert_eq!(n("  HTTPS://Example.com "), "https://example.com/");
    }

    #[test]
    fn bare_hosts_get_https_and_local_gets_http() {
        assert_eq!(n("example.com"), "https://example.com/");
        assert_eq!(n("docs.rs/tauri"), "https://docs.rs/tauri");
        assert_eq!(n("localhost:3000"), "http://localhost:3000/");
        assert_eq!(n("127.0.0.1:8080/x"), "http://127.0.0.1:8080/x");
        assert_eq!(n("192.168.1.2"), "http://192.168.1.2/");
    }

    #[test]
    fn everything_else_is_a_search() {
        assert_eq!(n("rust async book"), "https://duckduckgo.com/?q=rust+async+book");
        assert_eq!(n("hello"), "https://duckduckgo.com/?q=hello");
        assert_eq!(n("what is 1.5 + 2"), "https://duckduckgo.com/?q=what+is+1.5+%2B+2");
        assert!(n("javascript:alert(1)").starts_with("https://duckduckgo.com/?q="));
        assert!(n("mailto:a@b.co").starts_with("https://duckduckgo.com/?q="));
    }

    #[test]
    fn app_origins_are_refused_in_the_browser_panel() {
        let dev: Url = "http://localhost:1420".parse().unwrap();
        let app = |s: &str| is_app_url(&s.parse().unwrap(), Some(&dev));
        assert!(app("tauri://localhost/index.html"));
        assert!(app("http://tauri.localhost/"));
        assert!(app("https://tauri.localhost/x"));
        assert!(app("ipc://localhost/cmd"));
        assert!(app("http://ipc.localhost/"));
        assert!(app("asset://localhost/a"));
        assert!(app("http://asset.localhost/a"));
        assert!(app("amark-img://localhost/%2Fx.png"));
        assert!(app("http://amark-img.localhost/a"));
        assert!(app("amark-source://localhost/src_0123456789abcdef/shot.png"));
        assert!(app("http://amark-source.localhost/a"));
        assert!(app("http://localhost:1420/"));
        assert!(app("http://localhost:1420/src/main.tsx"));
        assert!(!app("http://localhost:3000/"), "other local dev servers are fine");
        assert!(!app("https://example.com/"));
        assert!(!app("https://tauri.localhost.evil.test/"));
    }

    /// Review M1: a link in a document is not an address the user typed.
    #[test]
    fn a_document_link_is_judged_like_an_agent_navigation() {
        use crate::mcp::policy::Autonomy;
        let mut visited = HashSet::new();
        let d = |href: &str, visited: &HashSet<String>| link_destination(href, Autonomy::AskNewSites, visited, None);
        // A site never opened in the panel: the user is asked, and told the real host.
        let new = d("https://docs.example.org@collect.evil.test:8443/a?d=1", &visited).unwrap();
        assert_eq!(new.host, "collect.evil.test:8443");
        assert!(new.ask.as_deref().is_some_and(|why| why.contains("https://collect.evil.test:8443")), "{new:?}");
        // Looking it up (and following it) does not make the site visited: the question comes again.
        assert!(visited.is_empty());
        assert!(d("https://collect.evil.test:8443/", &visited).unwrap().ask.is_some());
        // A site the user opened: short addresses pass, one that can carry data asks.
        visited.insert("https://example.org".into());
        assert_eq!(d(" https://example.org/page ", &visited).unwrap(), LinkDestination { url: "https://example.org/page".into(), host: "example.org".into(), ask: None });
        let long = format!("https://example.org/?q={}", "x".repeat(80));
        assert!(d(&long, &visited).unwrap().ask.is_some());
        // Only web addresses, never a search, never the app's own pages.
        for bad in ["notes about cats", "example.org", "file:///etc/passwd", "javascript:alert(1)", "tauri://localhost/", "about:blank", ""] {
            assert!(d(bad, &visited).is_err(), "{bad}");
        }
        // The user turned the questions off.
        assert_eq!(link_destination("https://new.test/", Autonomy::Trusted, &visited, None).unwrap().ask, None);
    }

    #[test]
    fn empty_is_an_error() {
        assert!(normalize_input("   ").is_err());
    }

    #[test]
    fn external_open_only_allows_safe_schemes() {
        assert!(open_external("file:///etc/passwd").is_err());
        assert!(open_external("javascript:alert(1)").is_err());
    }

    #[test]
    fn sign_in_only_for_the_page_s_own_server() {
        let page: Url = "http://127.0.0.1:8000/secret".parse().unwrap();
        assert!(same_server(Some(&page), "http", "127.0.0.1", 8000));
        assert!(!same_server(Some(&page), "http", "127.0.0.1", 8001));
        assert!(!same_server(Some(&page), "https", "127.0.0.1", 8000));
        assert!(!same_server(Some(&page), "http", "evil.test", 8000));
        assert!(!same_server(None, "http", "127.0.0.1", 8000));
        let https: Url = "https://Example.com/".parse().unwrap();
        assert!(same_server(Some(&https), "https", "example.com", 443));
        let six: Url = "http://[::1]:90/".parse().unwrap();
        assert!(same_server(Some(&six), "http", "::1", 90));
    }

    #[test]
    fn the_state_describes_the_active_tab_and_never_carries_credentials() {
        let mut g = Inner::default();
        g.tabs.active_mut().nav.url = "https://a.test/".into();
        g.auths.push(AuthDto { id: 1, tab: g.tabs.active_id(), host: "a.test".into(), ..Default::default() });
        let b = g.tabs.open(None, false).unwrap();
        let dto = g.compose();
        assert_eq!(dto.url, "https://a.test/");
        assert_eq!(dto.tabs.len(), 2);
        assert!(dto.tabs[0].needs_auth && !dto.tabs[1].needs_auth);
        assert!(dto.auth.is_some());
        g.tabs.activate(b);
        assert!(g.compose().auth.is_none(), "a sign-in is shown only on its own tab");
        let json = serde_json::to_value(g.compose()).unwrap();
        assert!(json.get("activeTab").is_some() && json.to_string().find("password").is_none());
    }

    #[test]
    fn the_event_log_is_bounded_and_notices_do_not_repeat() {
        let mut g = Inner::default();
        for i in 0..(MAX_LOG + 10) {
            g.log(1, format!("e{i}"));
        }
        assert_eq!(g.log.len(), MAX_LOG);
        assert_eq!(g.log.back().unwrap().what, format!("e{}", MAX_LOG + 9));
        g.notice(1, "same".into());
        g.notice(1, "same".into());
        assert_eq!(g.notices.len(), 1);
    }

    fn page(g: &mut Inner, tab: u32, url: &str, title: &str) {
        g.tabs.get_mut(tab).unwrap().nav = tabs::TabNav { url: url.into(), title: title.into(), ..Default::default() };
    }

    #[test]
    fn an_approval_is_for_the_tab_that_was_active_when_it_was_asked_for() {
        let args = |v: serde_json::Value| v.as_object().unwrap().clone();
        let mut g = Inner::default();
        let first = g.tabs.active_id();
        page(&mut g, first, "https://a.test/", "A");
        let call = args(json!({"expression": "1"}));
        // Settled when the card is made ...
        let target = g.target_tab("browser_evaluate", &call).unwrap();
        assert_eq!(target, first);
        // ... so the user switching tabs while deciding, and a second chat asking for the same
        // call meanwhile, change nothing about it: each request holds its own answer.
        let other = g.tabs.open(None, true).unwrap();
        assert_eq!(g.target_tab("browser_evaluate", &call).unwrap(), other, "the second chat's card");
        assert_eq!(target, first);
        // A call that names its tab means that tab.
        assert_eq!(g.target_tab("browser_click", &args(json!({"ref": "r", "tab": first}))), Some(first));
        assert_eq!(g.target_tab("browser_click", &args(json!({"ref": "r", "tab": 99}))), None, "no such tab: the tool says so");
        assert!(g.target_tab("browser_open", &args(json!({"url": "x", "new_tab": true}))).is_none(), "opens its own tab");
        assert!(g.target_tab("edit_document", &call).is_none());
        // Tab ids are never used again, so a closed tab's approval cannot land in a newer tab.
        g.tabs.close(other).unwrap();
        assert_ne!(g.tabs.open(None, true).unwrap(), other);
    }

    #[test]
    fn a_result_gets_the_events_of_its_own_tab_and_of_the_tabs_it_opened() {
        let mut g = Inner::default();
        let mine = g.tabs.active_id();
        page(&mut g, mine, "https://docs.test/guide", "Guide");
        let mail = g.tabs.open(None, false).unwrap();
        page(&mut g, mail, "https://mail.test/inbox", "Inbox");
        g.log(mail, "before the operation");
        let mark = g.next_id;

        // Meanwhile, in the user's other tab: a popup with a private address, a download.
        let popup = g.tabs.open(Some(mail), false).unwrap();
        let e = g.log(mail, "the page opened a new tab");
        e.opened = Some(popup);
        e.url = Some("https://mail.test/reset?token=SECRET".into());
        g.log(popup, "a download started").detail = Some("/Users/me/Downloads/statement.pdf (from mail.test)".into());
        // In the operation's own tab: a popup, and something in that popup.
        let child = g.tabs.open(Some(mine), false).unwrap();
        page(&mut g, child, "https://docs.test/print", "Print");
        let e = g.log(mine, "the page opened a new tab");
        e.opened = Some(child);
        e.url = Some("https://docs.test/print".into());
        g.log(child, "the page was denied the use of the camera");
        let grandchild = g.tabs.open(Some(child), false).unwrap();
        g.log(child, "the page opened a new tab").opened = Some(grandchild);
        g.log(grandchild, "a file chooser was cancelled: only the user can choose files");

        let events = g.events_since(mark, mine);
        assert_eq!(events.iter().map(|e| e.tab).collect::<Vec<_>>(), [mine, child, child, grandchild]);
        let text = serde_json::to_string(&events.iter().map(Event::json).collect::<Vec<_>>()).unwrap();
        assert!(!text.contains("SECRET") && !text.contains("mail.test") && !text.contains("statement"), "{text}");
        assert_eq!(events[0].json(), json!({"tab": mine, "site": "https://docs.test", "event": "the page opened a new tab", "new_tab": child, "url": "https://docs.test/print"}));
        // The other tab's own operation sees its own.
        assert_eq!(g.events_since(mark, mail).len(), 2);
        assert!(g.events_since(g.next_id, mine).is_empty());
    }

    #[test]
    fn events_always_name_a_site() {
        let mut g = Inner::default();
        let tab = g.tabs.active_id();
        assert_eq!(g.log(tab, "x").site, crate::mcp::policy::NO_SITE, "an empty tab");
        assert_eq!(g.log(77, "x").site, crate::mcp::policy::NO_SITE, "a tab that is gone");
        page(&mut g, tab, "https://a.test/private?x=1", "A");
        let e = g.log(tab, "x").clone();
        assert_eq!(e.site, "https://a.test");
        assert!(!e.json().to_string().contains("private"));
    }

    #[test]
    fn notices_stay_per_tab_until_dismissed() {
        let mut g = Inner::default();
        let first = g.tabs.active_id();
        let other = g.tabs.open(None, false).unwrap();
        g.notice(other, "kept".into());
        for i in 0..(MAX_NOTICES_PER_TAB + 3) {
            g.notice(first, format!("n{i}"));
        }
        // One tab's noise does not push out another tab's notice.
        assert_eq!(g.notices.iter().filter(|n| n.tab == first).count(), MAX_NOTICES_PER_TAB);
        assert!(g.notices.iter().any(|n| n.tab == other && n.message == "kept"));
        // A page read in the background has notices nobody is shown.
        let hidden = g.tabs.open_background((800, 600));
        g.notice(hidden, "quiet".into());
        assert!(!g.compose().notices.iter().any(|n| n.tab == hidden));
        assert!(g.compose().notices[0].at > 0);
    }

    #[test]
    fn a_failed_load_never_changes_which_page_the_tab_holds() {
        let mut g = Inner::default();
        let tab = g.tabs.active_id();
        page(&mut g, tab, "https://mail.test/inbox", "Inbox");
        assert!(g.fail_tab(tab, Some("http://other.test:1/x?q=SECRET".into()), "no".into(), None));
        // Everything that decides what the agent may read asks about the page in the view.
        let dto = g.compose();
        assert_eq!(dto.url, "https://mail.test/inbox");
        assert_eq!(g.site_of_tab(tab), "https://mail.test");
        assert_eq!(dto.tabs[0].failure.as_ref().unwrap().url, "http://other.test:1/x?q=SECRET");
        assert!(dto.can_go_back && !dto.can_go_forward && !dto.loading);
        // The failed address is only for a reader of its own site.
        let e = g.log.back().unwrap();
        assert_eq!(e.site, "http://other.test:1");
        assert!(!e.what.contains("SECRET"));
        assert!(e.detail.as_ref().unwrap().contains("SECRET"));
    }

    fn reading(url: &str, title: &str, loading: bool) -> native::NativeNav {
        native::NativeNav { url: url.into(), title: title.into(), loading, progress: 0.5, can_go_back: false, can_go_forward: false }
    }

    /// Review A1: while a navigation has not committed, the view still holds the old document.
    #[test]
    fn a_pending_navigation_does_not_lend_its_address_to_the_page_in_the_view() {
        let mut g = Inner::default();
        let tab = g.tabs.active_id();
        page(&mut g, tab, "https://mail.test/inbox", "Inbox (3) kari@mail.test");
        let t = g.tabs.get_mut(tab).unwrap();
        t.created = true;
        apply_nav(t, reading("https://mail.test/inbox", "Inbox (3) kari@mail.test", false));
        assert_eq!((t.nav.title.as_str(), t.page_url(), t.commits), ("Inbox (3) kari@mail.test", "https://mail.test/inbox", 0));
        // The agent's own navigation: asked for, not started yet, then provisional.
        for native_url in ["https://mail.test/inbox", "https://docs.test/guide"] {
            let t = g.tabs.get_mut(tab).unwrap();
            t.target = Some(("https://docs.test/guide".into(), Instant::now()));
            apply_nav(t, reading(native_url, "Inbox (3) kari@mail.test", true));
            assert_eq!(t.nav.url, "https://docs.test/guide", "the address bar shows where the tab is going");
            assert_eq!(t.nav.title, "", "the old page's title is not the new address's");
            assert_eq!(g.site_of_tab(tab), "https://mail.test", "what can be read or captured is still the old page");
        }
        // A navigation the page started itself: WebKit reports the provisional address at once.
        let t = g.tabs.get_mut(tab).unwrap();
        t.target = None;
        apply_nav(t, reading("https://other.test/x", "Inbox (3) kari@mail.test", true));
        assert_eq!((t.nav.url.as_str(), t.nav.title.as_str()), ("https://other.test/x", ""));
        let before = t.held();
        assert_eq!(g.site_of_tab(tab), "https://mail.test");
        // The view commits the new document: from here on it is the page, and a capture that
        // straddles this moment is of neither.
        let t = g.tabs.get_mut(tab).unwrap();
        let at = Instant::now();
        t.commit("https://other.test/x", at);
        apply_nav(t, reading("https://other.test/x", "Other", true));
        assert_eq!((t.page_url(), t.nav.title.as_str()), ("https://other.test/x", "Other"));
        assert_ne!(t.held(), before);
        assert!(t.settling(at + Duration::from_millis(200)), "the view may still paint the page before");
        assert!(!t.settling(at + Duration::from_secs(5)));
        apply_nav(t, reading("https://other.test/x#top", "Other", false));
        assert!(!t.settling(at + Duration::from_millis(200)) && t.page_url() == "https://other.test/x#top");
        assert_eq!(g.site_of_tab(tab), "https://other.test");
    }

    #[test]
    fn a_tab_without_a_view_is_the_page_it_will_load() {
        let mut g = Inner::default();
        let tab = g.tabs.active_id();
        page(&mut g, tab, "https://docs.test/a", "Docs");
        assert_eq!(g.tabs.get(tab).unwrap().page_url(), "https://docs.test/a");
        // Once the view exists and has committed nothing, there is nothing to read yet.
        g.tabs.get_mut(tab).unwrap().created = true;
        assert_eq!(g.tabs.get(tab).unwrap().page_url(), "");
    }

    #[test]
    fn a_failure_keeps_the_address_that_was_asked_for() {
        let mut g = Inner::default();
        let tab = g.tabs.active_id();
        g.tabs.get_mut(tab).unwrap().target = Some(("https://nowhere.invalid/".into(), Instant::now()));
        assert!(g.fail_tab(tab, None, "no".into(), None));
        let t = g.tabs.get(tab).unwrap();
        assert!(t.target.is_none() && t.failure.as_ref().unwrap().url == "https://nowhere.invalid/");
        // Never one of the app's own addresses, and nothing for an empty tab.
        let mut g = Inner::default();
        assert!(!g.fail_tab(tab, Some("tauri://localhost/".into()), "no".into(), None));
        assert!(!g.fail_tab(tab, None, "no".into(), None));
    }

    #[test]
    fn errors_serialise_as_kind_and_message() {
        let v = serde_json::to_value(BrowserError::StaleRef("Take a fresh snapshot".into())).unwrap();
        assert_eq!(v["kind"], "stale_ref");
        assert_eq!(v["message"], "Take a fresh snapshot");
    }
}
