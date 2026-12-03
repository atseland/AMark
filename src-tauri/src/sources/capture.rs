//! Capturing the page of a browser tab: the readable text the agent would read, the address, the
//! title and a screenshot.

use super::{changed, store, CapturedBy, MayRead, NewCapture, Source};
use crate::browser::automation::{self, PageText};
use crate::mcp::policy::site_of;
use tauri::{AppHandle, Url};

/// Only addresses of pages: a web page or a local file shown in the browser panel.
pub(super) fn capturable(url: &str) -> Result<(Url, String), String> {
    let mut u = Url::parse(url).map_err(|_| "the tab has no page to capture".to_owned())?;
    if !matches!(u.scheme(), "http" | "https" | "file") {
        return Err(format!("only web pages and local files can be captured, not a {}: page", u.scheme()));
    }
    // A user name or password in the address is never stored.
    if !u.username().is_empty() || u.password().is_some() {
        let _ = u.set_username("");
        let _ = u.set_password(None);
    }
    if crate::private_data::is_private_page(u.as_str()) {
        return Err("this page is part of AMark's own private data, or of an agent's own folder, and is not captured".to_owned());
    }
    let site = site_of(u.as_str()).ok_or_else(|| "the tab has no page to capture".to_owned())?;
    Ok((u, site))
}

/// The same document (the part after `#` aside).
fn same_page(a: &str, b: &str) -> bool {
    a.split('#').next() == b.split('#').next()
}

pub(super) fn not_allowed(site: &str) -> String {
    format!("The page is on {site}, which the user has not let you read in this chat, so it was not captured.")
}

/// The screenshot of tab `id`, only if the tab still shows the page the text was read from.
pub(super) async fn screenshot_of(app: &AppHandle, id: u32, page: &str) -> Option<Vec<u8>> {
    let png = match automation::page_png(app, id).await {
        Ok(p) => p,
        Err(e) => {
            crate::diag::warn(&format!("a capture has no screenshot: {e}"));
            return None;
        }
    };
    let (_, now) = crate::browser::tab_page(app, Some(id)).await?;
    same_page(&now, page).then_some(png)
}

pub(super) fn new_capture(page: PageText, requested: Option<String>, by: CapturedBy, screenshot: Option<Vec<u8>>) -> Result<NewCapture, String> {
    let (final_url, site) = capturable(&page.url)?;
    if page.text.trim().is_empty() {
        return Err("the page has no readable text (it may still be loading, or draw everything as pictures)".into());
    }
    Ok(NewCapture {
        url: requested.unwrap_or_else(|| final_url.to_string()),
        final_url: final_url.to_string(),
        title: page.title,
        site,
        captured_by: by,
        text: page.text,
        screenshot,
        viewport: (page.width > 0 && page.height > 0).then_some((page.width, page.height)),
    })
}

/// Captures the page of `tab` (default: the active one). `may_read` is asked about the page's site
/// before anything is read and again about the page the text came from.
pub async fn capture_tab(app: &AppHandle, tab: Option<u32>, by: CapturedBy, may_read: MayRead) -> Result<Source, String> {
    capture_tab_for(app, tab, by, may_read, None).await
}

/// [`capture_tab`] for the chat `session`: the tab's mark while it reads is that chat's.
pub async fn capture_tab_for(app: &AppHandle, tab: Option<u32>, by: CapturedBy, may_read: MayRead, session: Option<&str>) -> Result<Source, String> {
    let (id, url) = crate::browser::tab_page(app, tab)
        .await
        .ok_or_else(|| format!("There is no tab {}. browser_get_state lists the open tabs.", tab.map_or_else(|| "open".to_owned(), |t| t.to_string())))?;
    let (_, site) = capturable(&url)?;
    if !may_read(&site) {
        return Err(not_allowed(&site));
    }
    let _using = (by == CapturedBy::Agent).then(|| crate::browser::agent_uses(app, id, crate::browser::AgentUse::Reading, session));
    automation::settle_load(app, id).await;
    if let Some(waiting) = crate::browser::auth_pending(app, id) {
        return Err(format!("The page cannot be captured yet: {waiting}."));
    }
    let page = automation::page_text(app, id).await.map_err(|e| format!("the page could not be read: {e}"))?;
    // The page may have moved while it was read.
    let (_, site) = capturable(&page.url)?;
    if !may_read(&site) {
        return Err(not_allowed(&site));
    }
    if automation::is_loading(app, id) {
        crate::diag::warn("capturing a page that has not finished loading");
    }
    let shot = screenshot_of(app, id, &page.url).await;
    let source = store().add(new_capture(page, None, by, shot)?).map_err(|e| format!("could not store the capture: {e}"))?;
    changed(app, std::slice::from_ref(&source.id));
    Ok(source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pages_are_captured_and_credentials_never_stored() {
        assert_eq!(capturable("https://example.org:8443/a?b#c").unwrap().1, "https://example.org:8443");
        assert_eq!(capturable("file:///tmp/a.html").unwrap().1, "file://");
        let (u, _) = capturable("http://user:secret@example.org/x").unwrap();
        assert_eq!(u.as_str(), "http://example.org/x");
        for bad in ["", "about:blank", "data:text/html,x", "blob:https://example.org/1", "tauri://localhost/", "javascript:1", "not a url"] {
            assert!(capturable(bad).is_err(), "{bad}");
        }
        // A browser tab showing a file of AMark's own data (a stored page among them) is not captured.
        let own = Url::from_file_path(crate::guard::data_dir().join("sources/src_0000000000000000/text.txt")).unwrap();
        assert!(capturable(own.as_str()).unwrap_err().contains("private data"));
        assert!(same_page("https://a.test/x#a", "https://a.test/x#b"));
        assert!(!same_page("https://a.test/x?q=1", "https://a.test/x?q=2"));
    }

    fn page(url: &str, text: &str) -> PageText {
        PageText { url: url.into(), title: "T".into(), text: text.into(), width: 800, height: 600 }
    }

    #[test]
    fn a_page_without_text_is_no_capture() {
        assert!(new_capture(page("https://a.test/", " \n "), None, CapturedBy::User, None).is_err());
        let c = new_capture(page("https://a.test/landed", "x"), Some("https://a.test/asked".into()), CapturedBy::Agent, None).unwrap();
        assert_eq!((c.url.as_str(), c.final_url.as_str(), c.site.as_str(), c.viewport), ("https://a.test/asked", "https://a.test/landed", "https://a.test", Some((800, 600))));
    }
}
