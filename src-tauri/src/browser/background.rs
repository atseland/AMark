//! Tabs of AMark's own: a page loaded out of sight to be read again (the source re-check, M5c).
//!
//! Such a tab shares the browser's cookies (a signed-in page loads signed in) but is nobody's to
//! use: it is not in the tab strip or in what the agent sees, it is never shown or made active, it
//! is not saved between sessions, it downloads nothing and opens no window. Whoever opens it
//! closes it.

use super::{native, BrowserError};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Url};

/// View size when neither the caller nor the panel says one.
const DEFAULT_SIZE: (u32, u32) = (1200, 900);

/// What the main frame's latest load came to, as the navigation delegate saw it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LoadInfo {
    /// HTTP status of the response, for a web page.
    pub status: Option<u16>,
    /// The load failed: error domain, code and the system's description.
    pub error: Option<(String, i64, String)>,
    /// The address gave a file to download, not a page.
    pub download: bool,
    /// Nothing conclusive within the time given.
    pub timed_out: bool,
}

impl LoadInfo {
    fn settled_badly(&self) -> bool {
        self.error.is_some() || self.download || self.status.is_some_and(|s| s >= 400)
    }
}

fn view_size(wanted: Option<(u32, u32)>, panel: Option<(f64, f64)>) -> (u32, u32) {
    let (w, h) = wanted.or_else(|| panel.map(|(w, h)| (w as u32, h as u32))).unwrap_or(DEFAULT_SIZE);
    (w.clamp(320, 2560), h.clamp(400, 2000))
}

/// Opens a background tab and starts loading `url` in it, bypassing the HTTP cache. `size`: the
/// size of the view (a responsive page reads differently in another one).
pub(crate) async fn open(app: &AppHandle, url: &Url, size: Option<(u32, u32)>) -> Result<u32, BrowserError> {
    if super::is_app_url(url, app.config().build.dev_url.as_ref()) {
        return Err(BrowserError::Navigation("The browser panel cannot open AMark's own pages.".into()));
    }
    let id = super::inner(app, |g| {
        let size = view_size(size, g.bounds.map(|b| (b.2, b.3)));
        g.tabs.open_background(size)
    });
    if let Err(e) = load(app, id, url).await {
        close(app, id).await;
        return Err(e);
    }
    Ok(id)
}

async fn load(app: &AppHandle, id: u32, url: &Url) -> Result<(), BrowserError> {
    let state = app.state::<super::BrowserState>();
    let wv = {
        let _guard = state.create_lock.lock().await;
        super::create_webview(app, id, super::blank_url()).await?
    };
    super::inner(app, |g| {
        g.loads.remove(&id);
        let t = g.tabs.get_mut(id).ok_or_else(|| super::no_such_tab(id))?;
        t.has_content = true;
        t.target = Some((url.to_string(), Instant::now()));
        t.nav.url = url.to_string();
        t.nav.loading = true;
        Ok::<_, BrowserError>(())
    })?;
    native::load_fresh(&wv, url.as_str());
    Ok(())
}

/// Waits until the tab's load has come to something: loaded, failed, or `max` passed. `Err`: the
/// server asks for a user name and password, or the tab is gone.
pub(crate) async fn wait_loaded(app: &AppHandle, id: u32, max: Duration) -> Result<LoadInfo, String> {
    let start = Instant::now();
    loop {
        tokio::time::sleep(Duration::from_millis(150)).await;
        super::refresh_tab(app, id).await;
        if super::auth_pending(app, id).is_some() {
            return Err("the server asks for a user name and password; open the page in the browser panel and sign in first".into());
        }
        let (info, loading) = super::inner(app, |g| (g.loads.get(&id).cloned().unwrap_or_default(), g.tabs.get(id).map(|t| t.nav.loading || t.target.is_some())));
        let Some(loading) = loading else { return Err("the background tab was closed".into()) };
        // Without a response (a local file) a quiet tab counts after a moment.
        if info.settled_badly() || (!loading && (info.status.is_some() || start.elapsed() > Duration::from_secs(3))) {
            return Ok(info);
        }
        if start.elapsed() >= max {
            return Ok(LoadInfo { timed_out: true, ..info });
        }
    }
}

/// Closes a background tab (nothing for any other tab).
pub(crate) async fn close(app: &AppHandle, id: u32) {
    if super::inner(app, |g| g.tabs.get(id).is_some_and(|t| t.background.is_some())) {
        let _ = super::close_tab(app, id).await;
    }
    super::inner(app, |g| {
        g.loads.remove(&id);
        g.notices.retain(|n| n.tab != id);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_view_is_the_one_asked_for_else_the_panels_else_a_default_within_bounds() {
        assert_eq!(view_size(Some((800, 600)), Some((500.0, 700.0))), (800, 600));
        assert_eq!(view_size(None, Some((500.4, 700.9))), (500, 700));
        assert_eq!(view_size(None, None), DEFAULT_SIZE);
        assert_eq!(view_size(Some((1, 99999)), None), (320, 2000));
    }

    #[test]
    fn a_load_that_failed_is_not_waited_for() {
        assert!(!LoadInfo::default().settled_badly());
        assert!(!LoadInfo { status: Some(200), ..Default::default() }.settled_badly());
        assert!(LoadInfo { status: Some(404), ..Default::default() }.settled_badly());
        assert!(LoadInfo { download: true, ..Default::default() }.settled_badly());
        assert!(LoadInfo { error: Some(("NSURLErrorDomain".into(), -1004, "no".into())), ..Default::default() }.settled_badly());
    }
}
