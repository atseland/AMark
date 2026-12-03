//! Whose grant it takes to be told something about captured pages.
//!
//! What a capture holds is the **content site**'s: the site of the final address, the page that
//! answered. That need not be the address that was asked for (a re-check of `a` that is redirected
//! to `b` stores `b`'s text). So everything the agent is told needs the read grant of the content
//! site of every capture whose text went into it: the capture itself and, where the latest re-check
//! is part of the answer, what that re-check read.

use super::{RecheckResult, Source, Store};
use crate::mcp::policy::{same_site_upgrade, site_of};
use tauri::Url;

/// The site named where nothing on record says whose answer something was.
pub const UNKNOWN_SITE: &str = "a site that is no longer on record";

/// One site an answer comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Need {
    pub site: String,
    /// The page, for the card that asks the user.
    pub url: String,
    /// The address that was asked for when that page answered.
    asked: String,
}

impl Need {
    /// May the one asking be told? The site's own grant, or the grant of the asked address when the
    /// page that answered is only that site's other name (`http` -> `https`, `www.`), which counts
    /// as everywhere (`mcp::policy::same_site_upgrade`).
    pub fn granted(&self, may_read: &dyn Fn(&str) -> bool) -> bool {
        covered(&self.asked, &self.url, &self.site, may_read)
    }
}

/// [`Need::granted`] for a load of `asked` that ended on `landed` (of `site`).
pub fn covered(asked: &str, landed: &str, site: &str, may_read: &dyn Fn(&str) -> bool) -> bool {
    if may_read(site) {
        return true;
    }
    match (Url::parse(asked), Url::parse(landed)) {
        (Ok(a), Ok(l)) => same_site_upgrade(&a, &l) && site_of(a.as_str()).is_some_and(|s| may_read(&s)),
        _ => false,
    }
}

/// What it takes to be told what `source` holds.
pub fn capture(source: &Source) -> Need {
    Need { site: source.site.clone(), url: source.final_url.clone(), asked: source.url.clone() }
}

/// May the one asking be told what `source` holds?
pub fn readable(source: &Source, may_read: &dyn Fn(&str) -> bool) -> bool {
    capture(source).granted(may_read)
}

/// What it takes to be told anything that came out of `r`, the latest re-check of `old`: its
/// verdict, its detail ("HTTP 404", "1 of 2 passages gone") and what became of a quote.
pub fn recheck(store: &Store, old: &Source, r: &RecheckResult) -> Vec<Need> {
    let mut needs = Vec::new();
    if let Some(site) = &r.landed_site {
        needs.push(Need { site: site.clone(), url: site.clone(), asked: old.url.clone() });
    }
    match &r.new_source_id {
        Some(id) => match store.get(id) {
            Some(new) => needs.push(capture(&new)),
            // The capture it made is gone, and nothing else says where it was from.
            None if r.landed_site.is_none() => needs.push(Need { site: UNKNOWN_SITE.into(), url: String::new(), asked: String::new() }),
            None => {}
        },
        // No page was captured and none answered (the network failed): the asked site's silence.
        None if r.landed_site.is_none() => {
            let site = site_of(&old.url).unwrap_or_else(|| old.site.clone());
            needs.push(Need { site, url: old.url.clone(), asked: old.url.clone() });
        }
        None => {}
    }
    needs
}

/// The first site of the latest re-check that the one asking may not read: its outcome is then
/// not theirs to hear.
pub fn recheck_withheld(store: &Store, old: &Source, r: &RecheckResult, may_read: &dyn Fn(&str) -> bool) -> Option<String> {
    recheck(store, old, r).into_iter().find(|n| !n.granted(may_read)).map(|n| n.site)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sources::{CapturedBy, NewCapture, RecheckStatus};

    fn add(store: &Store, url: &str, final_url: &str, text: &str) -> Source {
        let site = site_of(final_url).unwrap();
        store.add(NewCapture { url: url.into(), final_url: final_url.into(), title: "t".into(), site, captured_by: CapturedBy::User, text: text.into(), screenshot: None, viewport: None }).unwrap()
    }

    fn only(sites: &'static [&'static str]) -> impl Fn(&str) -> bool {
        move |s| sites.contains(&s)
    }

    #[test]
    fn a_capture_needs_the_grant_of_the_site_that_answered() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::at(d.path());
        let moved = add(&store, "https://a.test/x", "https://b.test/inbox", "signed-in text");
        assert!(!readable(&moved, &only(&["https://a.test"])));
        assert!(readable(&moved, &only(&["https://b.test"])));
        let upgraded = add(&store, "http://a.test/x", "https://www.a.test/x", "the same site");
        assert!(readable(&upgraded, &only(&["http://a.test"])), "its other name");
        assert!(!readable(&upgraded, &only(&["https://b.test"])));
    }

    #[test]
    fn a_re_check_needs_the_grant_of_every_site_that_answered_it() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::at(d.path());
        let old = add(&store, "https://a.test/x", "https://a.test/x", "what a said");
        let new = add(&store, "https://a.test/x", "https://b.test/y", "what b says");
        let a = only(&["https://a.test"]);
        let both = only(&["https://a.test", "https://b.test"]);
        let r = |new_source_id: Option<&str>, landed: Option<&str>| RecheckResult { source_id: old.id.clone(), status: RecheckStatus::ChangedQuoteOk, new_source_id: new_source_id.map(str::to_owned), landed_site: landed.map(str::to_owned), checked_at: "t".into(), ..Default::default() };
        // A new capture from another site.
        for check in [r(Some(&new.id), Some("https://b.test")), r(Some(&new.id), None)] {
            assert_eq!(recheck_withheld(&store, &old, &check, &a).as_deref(), Some("https://b.test"));
            assert!(recheck_withheld(&store, &old, &check, &both).is_none());
        }
        // "Gone" says something about the site that said it.
        assert_eq!(recheck_withheld(&store, &old, &r(None, Some("https://b.test")), &a).as_deref(), Some("https://b.test"));
        assert!(recheck_withheld(&store, &old, &r(None, Some("https://a.test")), &a).is_none());
        assert!(recheck_withheld(&store, &old, &r(None, None), &a).is_none(), "nothing answered");
        // The new capture deleted: where it landed is still on record; without that, nobody knows.
        assert!(store.delete(&new.id).unwrap());
        assert!(recheck_withheld(&store, &old, &r(Some(&new.id), Some("https://b.test")), &a).is_some());
        assert!(recheck_withheld(&store, &old, &r(Some(&new.id), Some("https://b.test")), &both).is_none());
        assert_eq!(recheck_withheld(&store, &old, &r(Some(&new.id), None), &a).as_deref(), Some(UNKNOWN_SITE));
    }
}
