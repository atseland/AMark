//! Reading a captured page again: the address is loaded in a background tab (with the browser's
//! sign-ins, past the HTTP cache, at the size the page was first read in), its text is captured as
//! a new source and compared with the old one.

use super::capture::{capturable, new_capture, screenshot_of};
use super::check::{compare, outcomes};
use super::{changed, grant, store, CapturedBy, MayRead, RecheckResult, RecheckStatus, Source};
use crate::browser::automation::{self, PageText};
use crate::browser::background::{self, LoadInfo};
use crate::mcp::policy::site_of;
use std::time::{Duration, Instant};
use tauri::AppHandle;

const LOAD_TIMEOUT: Duration = Duration::from_secs(25);
/// A text that is not the captured one is believed only after the loaded page has had this long to
/// draw itself (scripts that fill in the content after the load) ...
const SETTLE_AT_LEAST: Duration = Duration::from_secs(5);
/// ... and a page that keeps changing is read anyway after this long.
const SETTLE_AT_MOST: Duration = Duration::from_secs(12);
const SETTLE_STEP: Duration = Duration::from_millis(500);
/// Reads in a row that must agree for a page to have settled.
const SETTLE_SAME: u32 = 3;
/// Most sources one call re-checks.
pub const MAX_PER_CALL: usize = 100;

/// One source to re-check, and the quotes to look for (`None`: those on record).
pub struct Job {
    pub source_id: String,
    pub quotes: Option<Vec<String>>,
}

/// A re-check's result and, when the page loaded, the text it has now.
pub struct Checked {
    pub result: RecheckResult,
    pub new_text: Option<String>,
}

enum Seen {
    Page(Box<Source>, String),
    /// Why there is no page, and the site that was answering, if any did.
    Failed(RecheckStatus, String, Option<String>),
}

fn unreachable(why: impl Into<String>, landed: Option<&str>) -> Seen {
    Seen::Failed(RecheckStatus::Unreachable, why.into(), landed.and_then(site_of))
}

/// What a load that did not give a page means.
fn load_failure(info: &LoadInfo) -> Option<(RecheckStatus, String)> {
    if info.download {
        return Some((RecheckStatus::Unreachable, "the address now gives a file to download instead of a page".into()));
    }
    if let Some(s) = info.status.filter(|s| *s >= 400) {
        return Some((RecheckStatus::Gone, format!("HTTP {s}")));
    }
    if let Some((domain, code, message)) = &info.error {
        // NSURLErrorFileDoesNotExist
        let status = if domain == "NSURLErrorDomain" && *code == -1100 { RecheckStatus::Gone } else { RecheckStatus::Unreachable };
        return Some((status, message.clone()));
    }
    (info.timed_out && info.status.is_none()).then(|| (RecheckStatus::Unreachable, format!("the page did not answer within {} s", LOAD_TIMEOUT.as_secs())))
}

/// May the one asking read where a re-load of `asked` ended up?
fn may_land(asked: &str, landed: &str, may_read: &MayRead) -> Result<(), String> {
    let Some(site) = site_of(landed) else { return Ok(()) };
    if grant::covered(asked, landed, &site, may_read.as_ref()) {
        Ok(())
    } else {
        Err(format!("the page now leads to {site}, which the user has not let you read in this chat"))
    }
}

/// May `old` be read again for the one asking? Both what the capture holds (it is compared with, so
/// the grant of the site its text came from) and the address that is loaded. Asked before either
/// is touched.
fn may_reload(old: &Source, may_read: &MayRead) -> Result<(), String> {
    let refused = |site: &str| Err(format!("the user has not let you read {site} in this chat"));
    if !grant::readable(old, may_read.as_ref()) {
        return refused(&old.site);
    }
    // The stored address, never one a document names.
    match site_of(&old.url) {
        Some(site) if may_read(&site) => Ok(()),
        Some(site) => refused(&site),
        None => refused(&old.site),
    }
}

/// Has a page whose text differs from the capture shown enough to be believed?
fn settled(waited: Duration, reads_agreeing: u32, loading: bool) -> bool {
    waited >= SETTLE_AT_LEAST && reads_agreeing >= SETTLE_SAME && !loading
}

/// Reads the loaded page until its text is the captured one, or stops changing.
async fn settled_text(app: &AppHandle, tab: u32, old: &Source) -> Result<PageText, String> {
    let start = Instant::now();
    let mut last: Option<PageText> = None;
    let mut same = 1;
    loop {
        match automation::page_text(app, tab).await {
            Ok(p) => {
                if crate::fsutil::sha256_hex(p.text.as_bytes()) == old.text_sha256 {
                    return Ok(p);
                }
                let agrees = last.as_ref().is_some_and(|l| l.text == p.text && l.url == p.url);
                same = if agrees { same + 1 } else { 1 };
                if settled(start.elapsed(), same, automation::is_loading(app, tab)) && !p.text.trim().is_empty() {
                    return Ok(p);
                }
                last = Some(p);
            }
            // The document is being replaced (a redirect by script).
            Err(e) if start.elapsed() >= SETTLE_AT_MOST && last.is_none() => return Err(e.to_string()),
            Err(_) => {}
        }
        if start.elapsed() >= SETTLE_AT_MOST {
            return last.ok_or_else(|| "the page could not be read".into());
        }
        tokio::time::sleep(SETTLE_STEP).await;
    }
}

async fn read_in(app: &AppHandle, tab: u32, old: &Source, by: CapturedBy, may_read: &MayRead) -> Seen {
    let info = match background::wait_loaded(app, tab, LOAD_TIMEOUT).await {
        Ok(i) => i,
        Err(why) => return unreachable(why, None),
    };
    // Where it ended up is checked first: even an error says something about that site.
    let now = crate::browser::tab_page(app, Some(tab)).await.map(|(_, u)| u).unwrap_or_default();
    if let Err(why) = may_land(&old.url, &now, may_read) {
        return Seen::Failed(RecheckStatus::NotAllowed, why, None);
    }
    if let Some((status, why)) = load_failure(&info) {
        return Seen::Failed(status, why, site_of(&now));
    }
    let page = match settled_text(app, tab, old).await {
        Ok(p) => p,
        Err(e) => return unreachable(e, Some(&now)),
    };
    if let Err(why) = may_land(&old.url, &page.url, may_read) {
        return Seen::Failed(RecheckStatus::NotAllowed, why, None);
    }
    if capturable(&page.url).is_err() || page.text.trim().is_empty() {
        let why = if info.timed_out { "the page did not finish loading and shows no text" } else { "the page loaded without any readable text" };
        return unreachable(why, Some(&page.url));
    }
    let shot = screenshot_of(app, tab, &page.url).await;
    // The screenshot took a moment: a page that moved meanwhile has none (see `screenshot_of`).
    let (text, landed) = (page.text.clone(), page.url.clone());
    let stored = new_capture(page, Some(old.url.clone()), by, shot).and_then(|c| store().add(c).map_err(|e| format!("could not store the new capture: {e}")));
    match stored {
        Ok(s) => Seen::Page(Box::new(s), text),
        Err(e) => unreachable(e, Some(&landed)),
    }
}

async fn load_again(app: &AppHandle, old: &Source, by: CapturedBy, may_read: &MayRead) -> Seen {
    let url = match capturable(&old.url) {
        Ok((u, _)) => u,
        Err(e) => return unreachable(e, None),
    };
    let tab = match background::open(app, &url, store().viewport(&old.id)).await {
        Ok(t) => t,
        Err(e) => return unreachable(format!("no background tab: {e}"), None),
    };
    let seen = read_in(app, tab, old, by, may_read).await;
    background::close(app, tab).await;
    seen
}

fn result(source_id: &str, status: RecheckStatus, new_source_id: Option<String>, detail: Option<String>) -> RecheckResult {
    RecheckResult { source_id: source_id.to_owned(), status, new_source_id, checked_at: chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(), detail, ..Default::default() }
}

async fn one(app: &AppHandle, job: &Job, by: CapturedBy, may_read: &MayRead) -> Checked {
    let id = job.source_id.as_str();
    let store = store();
    let unknown = || Checked { result: result(id, RecheckStatus::Unreachable, None, Some("this source is not captured on this machine".into())), new_text: None };
    let Some(old) = store.get(id) else { return unknown() };
    // Before the capture's text is read or anything is loaded.
    if let Err(why) = may_reload(&old, may_read) {
        return Checked { result: result(id, RecheckStatus::NotAllowed, None, Some(why)), new_text: None };
    }
    let Some(old_text) = store.text(id) else { return unknown() };
    let checked = match load_again(app, &old, by, may_read).await {
        Seen::Failed(status, why, landed_site) => Checked { result: RecheckResult { landed_site, ..result(id, status, None, Some(why)) }, new_text: None },
        Seen::Page(new, text) => {
            let on_record = store.quotes(id);
            let quotes = job.quotes.clone().unwrap_or_else(|| on_record.clone());
            // The stored texts are compared: both went through the same limits.
            let now = store.text(&new.id).unwrap_or(text);
            let (status, detail) = compare(&old_text, &now, &quotes);
            // What the new text says about each quote is kept with the result.
            let each = outcomes(&now, quotes.iter().chain(&on_record));
            Checked { result: RecheckResult { quotes: each, landed_site: Some(new.site.clone()), ..result(id, status, Some(new.id.clone()), detail) }, new_text: Some(now) }
        }
    };
    // "You may not" is about the one asking, not about the page: it replaces no earlier result.
    if checked.result.status != RecheckStatus::NotAllowed {
        if let Err(e) = store.set_last_check(&checked.result) {
            crate::diag::warn(&format!("could not save a re-check: {e}"));
        }
    }
    checked
}

/// Re-checks the sources, one page at a time (also across calls). The work runs to its end even if
/// the caller stops waiting, so a background tab never stays behind.
pub async fn run(app: &AppHandle, jobs: Vec<Job>, by: CapturedBy, may_read: MayRead) -> Result<Vec<Checked>, String> {
    if jobs.len() > MAX_PER_CALL {
        return Err(format!("at most {MAX_PER_CALL} sources are re-checked at a time ({} were asked for)", jobs.len()));
    }
    let app = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let mut out = Vec::with_capacity(jobs.len());
        for job in &jobs {
            let _turn = ONE_AT_A_TIME.lock().await;
            let checked = one(&app, job, by, &may_read).await;
            let mut ids = vec![job.source_id.clone()];
            ids.extend(checked.result.new_source_id.clone().filter(|n| *n != job.source_id));
            changed(&app, &ids);
            out.push(checked);
        }
        out
    });
    task.await.map_err(|e| format!("the re-check failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn what_a_failed_load_means() {
        let info = |status, error: Option<(&str, i64)>, download, timed_out| LoadInfo { status, error: error.map(|(d, c)| (d.to_owned(), c, "why".to_owned())), download, timed_out };
        for s in [400, 401, 403, 404, 410, 500, 503] {
            assert_eq!(load_failure(&info(Some(s), None, false, false)).unwrap(), (RecheckStatus::Gone, format!("HTTP {s}")));
        }
        assert!(load_failure(&info(Some(200), None, false, false)).is_none());
        assert!(load_failure(&info(Some(200), None, false, true)).is_none(), "an answered page that keeps loading is read");
        assert!(load_failure(&info(None, None, false, false)).is_none(), "a local file");
        for code in [-1001, -1003, -1004, -1202] {
            assert_eq!(load_failure(&info(None, Some(("NSURLErrorDomain", code)), false, false)).unwrap().0, RecheckStatus::Unreachable);
        }
        assert_eq!(load_failure(&info(None, Some(("NSURLErrorDomain", -1100)), false, false)).unwrap().0, RecheckStatus::Gone);
        assert_eq!(load_failure(&info(None, None, false, true)).unwrap().0, RecheckStatus::Unreachable);
        assert_eq!(load_failure(&info(Some(200), None, true, false)).unwrap().0, RecheckStatus::Unreachable);
    }

    #[test]
    fn a_differing_text_is_not_believed_at_once() {
        let s = |secs, same, loading| settled(Duration::from_secs(secs), same, loading);
        assert!(!s(1, 10, false), "a script may still fill the page in");
        assert!(!s(6, 1, false), "still changing");
        assert!(!s(6, 3, true));
        assert!(s(5, 3, false));
    }

    #[test]
    fn a_reload_may_only_end_where_the_asker_may_read() {
        let only: MayRead = Arc::new(|s| s == "http://a.test" || s == "https://c.test");
        assert!(may_land("http://a.test/x", "http://a.test/y", &only).is_ok());
        assert!(may_land("http://a.test/x", "https://www.a.test/x", &only).is_ok(), "the same site's other name");
        assert!(may_land("http://a.test/x", "https://c.test/x", &only).is_ok());
        let e = may_land("http://a.test/x", "https://mail.test/inbox?token=1", &only).unwrap_err();
        assert!(e.contains("https://mail.test") && !e.contains("inbox") && !e.contains("token"), "{e}");
        assert!(may_land("https://b.test/", "https://www.b.test/", &only).is_err());
        assert!(may_land("http://a.test/", "about:blank", &only).is_ok(), "nothing loaded");
    }

    #[test]
    fn a_capture_is_re_read_only_with_the_grant_of_its_content_and_of_its_address() {
        // An earlier re-check of a.test was redirected: asked at a, the text is b's.
        let moved = Source { id: "src_0000000000000000".into(), url: "https://a.test/x".into(), final_url: "https://b.test/inbox".into(), title: "t".into(), site: "https://b.test".into(), captured_at: "t".into(), captured_by: CapturedBy::User, text_sha256: "x".into(), text_len: 1, has_screenshot: false };
        let with = |sites: &'static [&'static str]| -> MayRead { Arc::new(move |s: &str| sites.contains(&s)) };
        let e = may_reload(&moved, &with(&["https://a.test"])).unwrap_err();
        assert!(e.contains("https://b.test") && !e.contains("inbox"), "{e}");
        assert!(may_reload(&moved, &with(&["https://b.test"])).unwrap_err().contains("https://a.test"), "loading a is a visit to a");
        assert!(may_reload(&moved, &with(&["https://a.test", "https://b.test"])).is_ok());
    }
}
