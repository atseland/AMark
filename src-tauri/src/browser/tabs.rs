//! The browser's tabs as plain data: opening, closing, switching, persistence and the popup limit.
//! The native webviews live in `mod.rs` / `delegates.rs`; everything here is unit-testable.

use super::activity::Activity;
use super::failure::LoadFailure;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Url;

pub const MAX_TABS: usize = 20;
/// Most tabs one page may open (`window.open`, `target=_blank`) within [`POPUP_WINDOW`].
pub const POPUP_BURST: usize = 5;
pub const POPUP_WINDOW: Duration = Duration::from_secs(10);
const MAX_PERSISTED_URL: usize = 4000;
const MAX_PERSISTED_TITLE: usize = 200;

/// Navigation state read from the native view.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TabNav {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

/// How long after committing a document a view that is still loading may show the previous one.
const PAINT_HOLD: Duration = Duration::from_millis(1500);

/// The document a tab's view holds, as far as a capture is concerned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Held {
    pub commits: u64,
    pub url: String,
}

#[derive(Debug, Default)]
pub struct Tab {
    pub id: u32,
    /// The native webview exists.
    pub created: bool,
    /// A page has been requested; until then the HTML empty state stays in front.
    pub has_content: bool,
    /// The native view is currently shown on screen.
    pub shown: bool,
    /// Moved off screen while a snapshot of a hidden view is taken; visibility is left alone.
    pub held: u32,
    /// URL to open when the webview gets created (restored tabs load lazily).
    pub pending_url: Option<String>,
    /// URL of a navigation that has started but not committed yet.
    pub target: Option<(String, Instant)>,
    /// What the address bar shows. While a navigation has started and not committed, `nav.url` is
    /// where the tab is going, not the page in the view: see `doc`.
    pub nav: TabNav,
    /// Address of the document the view holds: what a read, a capture or an action meets. Set
    /// when the view commits a document, and from the address whenever nothing is loading.
    pub doc: String,
    /// How many documents the view has committed, and when the latest was.
    pub commits: u64,
    pub committed_at: Option<Instant>,
    /// The latest load never arrived: the panel shows that instead of the view.
    pub failure: Option<LoadFailure>,
    /// What the agent is doing with the tab.
    pub activity: Activity,
    /// `data:` URL of the page's icon, and the page URL it was fetched for.
    pub favicon: Option<String>,
    pub favicon_for: String,
    /// The agent acted on this tab and the user has not touched it since: downloads from it fall
    /// under the agent's navigation policy and file pickers are refused.
    pub agent_driven: bool,
    /// The URL of the last navigation the agent was allowed to make here.
    pub approved_nav: Option<String>,
    /// A tab of AMark's own (`background.rs`) and its view size: never shown, listed or saved.
    pub background: Option<(u32, u32)>,
    popups: Vec<Instant>,
}

impl Tab {
    fn blank(id: u32) -> Tab {
        Tab { id, ..Default::default() }
    }

    fn with_url(id: u32, url: &str, title: &str) -> Tab {
        let mut t = Tab::blank(id);
        t.pending_url = Some(url.to_owned());
        t.nav.url = url.to_owned();
        t.nav.title = title.to_owned();
        t
    }

    /// The page a read of this tab gives: the document in the view, whatever the address bar
    /// says; for a tab that has no view yet, the page it will load.
    pub fn page_url(&self) -> &str {
        if self.created {
            &self.doc
        } else {
            &self.nav.url
        }
    }

    /// The view committed a document.
    pub fn commit(&mut self, url: &str, now: Instant) {
        self.doc = url.to_owned();
        self.commits += 1;
        self.committed_at = Some(now);
    }

    /// Which document a capture taken now shows.
    pub fn held(&self) -> Held {
        Held { commits: self.commits, url: self.page_url().to_owned() }
    }

    /// A new document was committed a moment ago and is still loading: the view may still paint
    /// the one before it.
    pub fn settling(&self, now: Instant) -> bool {
        (self.nav.loading || self.target.is_some()) && self.committed_at.is_some_and(|at| now.duration_since(at) < PAINT_HOLD)
    }

    #[cfg(test)]
    pub fn is_blank(&self) -> bool {
        !self.has_content && self.pending_url.is_none()
    }

    /// Records a popup attempt; false when this page opened too many in a short time.
    pub fn allow_popup(&mut self, now: Instant) -> bool {
        self.popups.retain(|t| now.duration_since(*t) < POPUP_WINDOW);
        if self.popups.len() >= POPUP_BURST {
            return false;
        }
        self.popups.push(now);
        true
    }
}

/// What closing a tab did.
#[derive(Debug)]
pub struct Closed {
    pub removed: Tab,
    /// The tab that is active now.
    pub active: u32,
}

/// Ordered list of tabs; there is always at least one and `active` always names one of them.
#[derive(Debug)]
pub struct Tabs {
    list: Vec<Tab>,
    active: u32,
    next: u32,
}

impl Default for Tabs {
    fn default() -> Self {
        Tabs { list: vec![Tab::blank(1)], active: 1, next: 2 }
    }
}

impl Tabs {
    pub fn iter(&self) -> impl Iterator<Item = &Tab> {
        self.list.iter()
    }

    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut Tab> {
        self.list.iter_mut()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.list.len()
    }

    pub fn active_id(&self) -> u32 {
        self.active
    }

    pub fn active(&self) -> &Tab {
        let i = self.list.iter().position(|t| t.id == self.active).unwrap_or(0);
        &self.list[i]
    }

    #[cfg(test)]
    pub fn active_mut(&mut self) -> &mut Tab {
        let i = self.list.iter().position(|t| t.id == self.active).unwrap_or(0);
        &mut self.list[i]
    }

    pub fn get(&self, id: u32) -> Option<&Tab> {
        self.list.iter().find(|t| t.id == id)
    }

    pub fn get_mut(&mut self, id: u32) -> Option<&mut Tab> {
        self.list.iter_mut().find(|t| t.id == id)
    }

    /// Adds a background tab (`background.rs`) with a view of `size`. The tab limit is the user's:
    /// these neither count nor are refused (AMark opens one at a time).
    pub fn open_background(&mut self, size: (u32, u32)) -> u32 {
        let id = self.next;
        self.next += 1;
        self.list.push(Tab { background: Some(size), ..Tab::blank(id) });
        id
    }

    /// Opens a tab after `opener` (or at the end) and returns its id.
    pub fn open(&mut self, opener: Option<u32>, activate: bool) -> Result<u32, String> {
        if self.list.iter().filter(|t| t.background.is_none()).count() >= MAX_TABS {
            return Err(format!("The browser already has {MAX_TABS} tabs open. Close one first."));
        }
        let id = self.next;
        self.next += 1;
        let at = opener.and_then(|o| self.list.iter().position(|t| t.id == o)).map_or(self.list.len(), |i| i + 1);
        self.list.insert(at, Tab::blank(id));
        if activate {
            self.active = id;
        }
        Ok(id)
    }

    /// Closes a tab. Closing the last one (background tabs do not count) leaves a fresh blank tab.
    pub fn close(&mut self, id: u32) -> Option<Closed> {
        let i = self.list.iter().position(|t| t.id == id)?;
        let removed = self.list.remove(i);
        let users = |t: &&Tab| t.background.is_none();
        if !self.list.iter().any(|t| t.background.is_none()) {
            let fresh = self.next;
            self.next += 1;
            self.list.insert(0, Tab::blank(fresh));
            self.active = fresh;
        } else if self.active == id {
            // The right neighbour, else the left one (as browsers do).
            let right = self.list[i.min(self.list.len())..].iter().find(users);
            if let Some(next) = right.or_else(|| self.list[..i.min(self.list.len())].iter().rev().find(users)) {
                self.active = next.id;
            }
        }
        Some(Closed { removed, active: self.active })
    }

    pub fn activate(&mut self, id: u32) -> bool {
        let known = self.get(id).is_some_and(|t| t.background.is_none());
        if known {
            self.active = id;
        }
        known
    }

    /// What is saved between app sessions: the pages of the tabs, in order, and the active one.
    pub fn persist(&self) -> Value {
        let mut tabs = Vec::new();
        let mut active = 0;
        for t in self.list.iter().filter(|t| t.background.is_none()) {
            // A page that failed to load keeps its address, so that it can be tried again.
            let (url, title) = match &t.failure {
                Some(f) => (f.url.as_str(), ""),
                None => (t.pending_url.as_deref().filter(|_| !t.created).unwrap_or(&t.nav.url), t.nav.title.as_str()),
            };
            if t.id == self.active {
                active = tabs.len();
            }
            match persistable_url(url) {
                Some(u) => tabs.push(json!({"url": u, "title": title.chars().take(MAX_PERSISTED_TITLE).collect::<String>()})),
                // The active tab keeps its place even when it has nothing worth saving.
                None if t.id == self.active => tabs.push(json!({"url": "", "title": ""})),
                None => {}
            }
        }
        json!({"tabs": tabs, "active": active})
    }

    /// Rebuilds the tabs from `saved` (see [`Tabs::persist`]), or from the single URL older versions
    /// stored. Pages are not loaded here: each tab loads when it is first shown.
    pub fn restore(saved: Option<&Value>, legacy_url: Option<&str>) -> Tabs {
        let mut tabs = Tabs { list: Vec::new(), active: 0, next: 1 };
        let entries = saved.and_then(|v| v.get("tabs")).and_then(Value::as_array);
        let active = saved.and_then(|v| v.get("active")).and_then(Value::as_u64).unwrap_or(0) as usize;
        match entries {
            Some(list) => {
                for (i, e) in list.iter().take(MAX_TABS).enumerate() {
                    let url = e.get("url").and_then(Value::as_str).and_then(persistable_url);
                    let title = e.get("title").and_then(Value::as_str).unwrap_or("");
                    let id = tabs.next;
                    tabs.next += 1;
                    tabs.list.push(match url {
                        Some(u) => Tab::with_url(id, &u, title),
                        None => Tab::blank(id),
                    });
                    if i == active {
                        tabs.active = id;
                    }
                }
            }
            None => {
                if let Some(u) = legacy_url.and_then(persistable_url) {
                    tabs.list.push(Tab::with_url(1, &u, ""));
                    tabs.next = 2;
                }
            }
        }
        if tabs.list.is_empty() {
            return Tabs::default();
        }
        if tabs.get(tabs.active).is_none() {
            tabs.active = tabs.list[0].id;
        }
        tabs
    }
}

/// A URL worth saving (web pages and local files), without any user name or password in it.
pub fn persistable_url(raw: &str) -> Option<String> {
    let mut u = Url::parse(raw).ok()?;
    if !matches!(u.scheme(), "http" | "https" | "file") {
        return None;
    }
    if !u.username().is_empty() || u.password().is_some() {
        let _ = u.set_username("");
        let _ = u.set_password(None);
    }
    let s = u.to_string();
    (s.len() <= MAX_PERSISTED_URL).then_some(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(t: &Tabs) -> Vec<u32> {
        t.iter().map(|t| t.id).collect()
    }

    #[test]
    fn open_after_the_opener_and_switch() {
        let mut t = Tabs::default();
        let b = t.open(None, true).unwrap();
        let c = t.open(None, false).unwrap();
        assert_eq!(t.active_id(), b);
        let d = t.open(Some(1), true).unwrap();
        assert_eq!(ids(&t), vec![1, d, b, c]);
        assert_eq!(t.active_id(), d);
        assert!(t.activate(c));
        assert!(!t.activate(99));
        assert_eq!(t.active_id(), c);
    }

    #[test]
    fn closing_picks_the_right_neighbour_and_never_leaves_none() {
        let mut t = Tabs::default();
        let b = t.open(None, false).unwrap();
        let c = t.open(None, false).unwrap();
        t.activate(b);
        assert_eq!(t.close(b).unwrap().active, c, "right neighbour");
        assert_eq!(t.close(c).unwrap().active, 1, "left neighbour at the end");
        let closed = t.close(1).unwrap();
        assert_eq!(closed.removed.id, 1);
        assert_eq!(t.len(), 1);
        assert!(closed.active > c, "a new id, never a reused one");
        assert!(t.active().is_blank());
        assert!(t.close(1).is_none());
    }

    #[test]
    fn closing_a_background_tab_keeps_the_active_one() {
        let mut t = Tabs::default();
        let b = t.open(None, false).unwrap();
        assert_eq!(t.close(b).unwrap().active, 1);
    }

    #[test]
    fn a_background_tab_is_never_active_saved_or_the_only_one() {
        let mut t = Tabs::default();
        let bg = t.open_background((800, 600));
        t.get_mut(bg).unwrap().nav.url = "https://secret.test/".into();
        t.get_mut(bg).unwrap().created = true;
        assert!(!t.activate(bg));
        assert!(!t.persist().to_string().contains("secret.test"));
        // Closing the user's last tab leaves a fresh one, not the background tab.
        let closed = t.close(1).unwrap();
        assert_ne!(closed.active, bg);
        assert!(t.active().background.is_none() && t.active().is_blank());
        // With the active tab at the end next to a background tab, the left neighbour is chosen.
        let b = t.open(None, true).unwrap();
        let first = closed.active;
        let bg2 = t.open_background((800, 600));
        assert_eq!(t.close(b).unwrap().active, first);
        t.close(bg).unwrap();
        t.close(bg2).unwrap();
        assert_eq!(ids(&t), vec![first]);
    }

    #[test]
    fn the_number_of_tabs_is_capped() {
        let mut t = Tabs::default();
        for _ in 1..MAX_TABS {
            t.open(None, false).unwrap();
        }
        assert!(t.open(None, false).unwrap_err().contains("20"));
        let bg = t.open_background((800, 600));
        assert!(t.open(None, false).is_err());
        t.close(bg).unwrap();
    }

    #[test]
    fn popups_are_rate_limited_per_tab() {
        let mut tab = Tab::blank(1);
        let start = Instant::now();
        for _ in 0..POPUP_BURST {
            assert!(tab.allow_popup(start));
        }
        assert!(!tab.allow_popup(start + Duration::from_secs(1)));
        assert!(tab.allow_popup(start + POPUP_WINDOW + Duration::from_secs(1)));
    }

    #[test]
    fn persist_and_restore_round_trip() {
        let mut t = Tabs::default();
        t.active_mut().nav = TabNav { url: "https://a.test/x".into(), title: "A".into(), ..Default::default() };
        t.active_mut().created = true;
        let b = t.open(None, true).unwrap();
        let tb = t.get_mut(b).unwrap();
        tb.nav = TabNav { url: "http://user:secret@b.test/".into(), title: "B".into(), ..Default::default() };
        tb.created = true;
        t.open(None, false).unwrap(); // blank, not saved
        let saved = t.persist();
        assert!(!saved.to_string().contains("secret"), "no credentials on disk");
        assert_eq!(saved["tabs"].as_array().unwrap().len(), 2);
        assert_eq!(saved["active"], 1);
        let r = Tabs::restore(Some(&saved), None);
        assert_eq!(r.len(), 2);
        assert_eq!(r.active().nav.url, "http://b.test/");
        assert_eq!(r.active().pending_url.as_deref(), Some("http://b.test/"));
        assert!(!r.active().created);
        // A restored, never shown tab is saved again as it was.
        assert_eq!(Tabs::restore(Some(&r.persist()), None).len(), 2);
    }

    #[test]
    fn a_page_that_failed_to_load_keeps_its_address() {
        let mut t = Tabs::default();
        let tab = t.active_mut();
        tab.created = true;
        // The view holds the page that was there before; the address that failed is what is saved.
        tab.nav = TabNav { url: "https://before.test/".into(), title: "Before".into(), ..Default::default() };
        tab.failure = Some(LoadFailure { url: "http://user:secret@down.test/x".into(), reason: "no".into() });
        let saved = t.persist();
        assert_eq!(saved["tabs"][0], json!({"url": "http://down.test/x", "title": ""}));
        let r = Tabs::restore(Some(&saved), None);
        assert_eq!(r.active().pending_url.as_deref(), Some("http://down.test/x"));
    }

    #[test]
    fn a_blank_active_tab_keeps_its_place() {
        let mut t = Tabs::default();
        t.active_mut().nav.url = "https://a.test/".into();
        t.open(None, true).unwrap();
        let r = Tabs::restore(Some(&t.persist()), None);
        assert_eq!(r.len(), 2);
        assert!(r.active().is_blank());
    }

    #[test]
    fn restore_migrates_the_single_url_and_survives_garbage() {
        let r = Tabs::restore(None, Some("https://old.test/page"));
        assert_eq!(r.len(), 1);
        assert_eq!(r.active().pending_url.as_deref(), Some("https://old.test/page"));
        assert!(Tabs::restore(None, Some("about:blank")).active().is_blank());
        assert!(Tabs::restore(Some(&json!("nonsense")), None).active().is_blank());
        let bad = json!({"tabs": [{"url": "javascript:alert(1)"}, {"url": "tauri://localhost/"}], "active": 9});
        let r = Tabs::restore(Some(&bad), Some("https://old.test/"));
        assert!(r.iter().all(Tab::is_blank), "only web and file pages come back");
        assert_eq!(r.active_id(), 1);
    }
}
