//! What a re-check found, and what that means for a citation.

use super::quote;
use super::store::Store;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RecheckStatus {
    /// The same text.
    #[default]
    Unchanged,
    /// The text changed; every quote that was looked for is still there.
    ChangedQuoteOk,
    /// The text changed and a quote is no longer there.
    ChangedQuoteMissing,
    /// The server says the page is not there (an HTTP error).
    Gone,
    /// The page could not be loaded (network, time-out, a sign-in, ...).
    Unreachable,
    /// The agent may not read the site.
    NotAllowed,
}

impl RecheckStatus {
    pub fn word(self) -> &'static str {
        match self {
            RecheckStatus::Unchanged => "unchanged",
            RecheckStatus::ChangedQuoteOk => "changed_quote_ok",
            RecheckStatus::ChangedQuoteMissing => "changed_quote_missing",
            RecheckStatus::Gone => "gone",
            RecheckStatus::Unreachable => "unreachable",
            RecheckStatus::NotAllowed => "not_allowed",
        }
    }
}

/// Whether a quote was on the page a re-check read.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct QuoteOutcome {
    pub quote: String,
    pub found: bool,
}

/// Most quotes whose outcome one re-check records.
const MAX_OUTCOMES: usize = 500;

/// What `new_text`, the page as a re-check read it, says about each of `quotes`. Recorded with the
/// re-check: the capture of the new text can be deleted, and what it said about a quote must not
/// then be guessed from what the page as a whole did.
pub fn outcomes<'a>(new_text: &str, quotes: impl IntoIterator<Item = &'a String>) -> Vec<QuoteOutcome> {
    let page = quote::normalize(new_text);
    let mut seen = std::collections::HashSet::new();
    quotes
        .into_iter()
        .filter(|q| q.len() <= quote::MAX_QUOTE_BYTES && seen.insert(q.as_str()))
        .take(MAX_OUTCOMES)
        .map(|q| QuoteOutcome { quote: q.clone(), found: quote::check_in(&page, q).found() })
        .collect()
}

/// `RecheckResult` in `src/features/sources/ipc.ts`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct RecheckResult {
    pub source_id: String,
    pub status: RecheckStatus,
    /// The source captured by the re-check (the text now), when the page loaded.
    pub new_source_id: Option<String>,
    /// RFC 3339.
    pub checked_at: String,
    /// Human-readable detail (HTTP status, error).
    pub detail: Option<String>,
    /// For a page that changed: what the new text says about each quote that was looked for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quotes: Vec<QuoteOutcome>,
    /// The site the load ended on, which need not be the one asked: everything in this result is
    /// that site's answer, and is told only to someone who may read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landed_site: Option<String>,
}

impl RecheckResult {
    /// What this re-check recorded about `quoted`, if it looked for it.
    pub fn found(&self, quoted: &str) -> Option<bool> {
        self.quotes.iter().find(|q| q.quote == quoted).map(|q| q.found)
    }
}

/// Compares the text a page has now with what was captured, looking for `quotes`. Only quotes
/// that were in the captured text can go missing: one that never was there says nothing about a
/// change.
pub fn compare(old_text: &str, new_text: &str, quotes: &[String]) -> (RecheckStatus, Option<String>) {
    if old_text == new_text {
        return (RecheckStatus::Unchanged, None);
    }
    let (old, new) = (quote::normalize(old_text), quote::normalize(new_text));
    let looked_for: Vec<&String> = quotes.iter().filter(|q| quote::check_in(&old, q).found()).collect();
    let missing = looked_for.iter().filter(|q| !quote::check_in(&new, q).found()).count();
    match (looked_for.len(), missing) {
        (0, _) => (RecheckStatus::ChangedQuoteOk, Some("the page changed; no quote from it is on record, so none was looked for".into())),
        (n, 0) => (RecheckStatus::ChangedQuoteOk, Some(format!("the page changed; {} still there", quotes_are(n)))),
        (n, m) => (RecheckStatus::ChangedQuoteMissing, Some(format!("the page changed; {m} of {n} quoted passages no longer there"))),
    }
}

fn quotes_are(n: usize) -> String {
    if n == 1 {
        "the quoted passage is".into()
    } else {
        format!("all {n} quoted passages are")
    }
}

/// `CitationStatus` in `src/features/sources/ipc.ts`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CitationStatus {
    /// The quote is in the captured text (and was still there at the latest re-check, if any).
    Verified,
    /// The quote is not in the captured text.
    Missing,
    /// The source is not captured on this machine, or the page changed and nothing on record says
    /// whether it still holds this quote.
    Unknown,
    /// At the latest re-check the page had changed and no longer holds the quote.
    Changed,
    /// At the latest re-check the page was gone.
    Gone,
}

impl CitationStatus {
    pub fn word(self) -> &'static str {
        match self {
            CitationStatus::Verified => "verified",
            CitationStatus::Missing => "missing",
            CitationStatus::Unknown => "unknown",
            CitationStatus::Changed => "changed",
            CitationStatus::Gone => "gone",
        }
    }
}

/// The status of one citation from what is stored: the capture and the latest re-check.
pub fn citation_status(store: &Store, source_id: &str, quoted: &str) -> (CitationStatus, Option<RecheckResult>) {
    let Some(text) = store.text(source_id) else { return (CitationStatus::Unknown, None) };
    let last = store.last_check(source_id);
    if !quote::check_quote(&text, quoted).found() {
        return (CitationStatus::Missing, last);
    }
    let status = match &last {
        Some(r) if r.status == RecheckStatus::Gone => CitationStatus::Gone,
        Some(r) if matches!(r.status, RecheckStatus::ChangedQuoteOk | RecheckStatus::ChangedQuoteMissing) => {
            // The re-check's own verdict is about the page as a whole, never about one quote: ask
            // the new text, else what was recorded about this quote. Without either, nothing is said.
            let new = r.new_source_id.as_deref().and_then(|id| store.text(id));
            match new.map(|new| quote::check_quote(&new, quoted).found()).or_else(|| r.found(quoted)) {
                Some(true) => CitationStatus::Verified,
                Some(false) => CitationStatus::Changed,
                None => CitationStatus::Unknown,
            }
        }
        _ => CitationStatus::Verified,
    };
    (status, last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::store::tests::capture;

    fn q(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn comparing_the_page_now_with_the_capture() {
        let old = "Version 1.0 shipped in March 2019. Licensed freely.";
        assert_eq!(compare(old, old, &q(&["shipped in March 2019"])).0, RecheckStatus::Unchanged);
        let (s, d) = compare(old, "NEW: Version 1.0 shipped in March 2019. Licensed freely.", &q(&["shipped in March 2019"]));
        assert_eq!(s, RecheckStatus::ChangedQuoteOk);
        assert!(d.unwrap().contains("the quoted passage is still there"));
        let (s, d) = compare(old, "Version 1.0 shipped in April 2019. Licensed freely.", &q(&["shipped in March 2019", "Licensed freely."]));
        assert_eq!(s, RecheckStatus::ChangedQuoteMissing);
        assert!(d.unwrap().contains("1 of 2"));
        // A quote that was never on the page cannot go missing.
        assert_eq!(compare(old, "something else entirely", &q(&["never was on the page"])).0, RecheckStatus::ChangedQuoteOk);
        assert!(compare(old, "something else entirely", &[]).1.unwrap().contains("no quote"));
        // Only typography changed: the text differs, the quote is still there.
        assert_eq!(compare("it\u{2019}s a very good day", "it's a very good day", &q(&["it\u{2019}s a very good"])).0, RecheckStatus::ChangedQuoteOk);
    }

    #[test]
    fn a_citations_status_follows_the_capture_and_the_latest_check() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let old = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019. Licensed freely.")).unwrap();
        let new = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019. Licence changed.")).unwrap();
        let status = |quote: &str| citation_status(&s, &old.id, quote).0;
        assert_eq!(status("shipped in March 2019"), CitationStatus::Verified);
        assert_eq!(status("shipped in April 2019"), CitationStatus::Missing);
        assert_eq!(status("March"), CitationStatus::Missing, "too short verifies nothing");
        assert_eq!(citation_status(&s, "src_0000000000000000", "shipped in March 2019").0, CitationStatus::Unknown);
        let check = |st: RecheckStatus, id: Option<&str>| s.set_last_check(&RecheckResult { source_id: old.id.clone(), status: st, new_source_id: id.map(str::to_owned), checked_at: "t".into(), ..Default::default() }).unwrap();
        check(RecheckStatus::ChangedQuoteMissing, Some(&new.id));
        assert_eq!(status("shipped in March 2019"), CitationStatus::Verified, "this quote survived");
        assert_eq!(status("Licensed freely."), CitationStatus::Changed);
        check(RecheckStatus::ChangedQuoteMissing, None);
        assert_eq!(status("shipped in March 2019"), CitationStatus::Unknown, "no evidence about this quote");
        check(RecheckStatus::Gone, None);
        assert_eq!(status("shipped in March 2019"), CitationStatus::Gone);
        assert_eq!(status("never on the page, ever"), CitationStatus::Missing);
        for st in [RecheckStatus::Unchanged, RecheckStatus::Unreachable, RecheckStatus::NotAllowed] {
            check(st, None);
            assert_eq!(status("shipped in March 2019"), CitationStatus::Verified, "{st:?}");
        }
    }

    #[test]
    fn a_deleted_re_check_capture_turns_nothing_green() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let old = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019. Licensed freely.")).unwrap();
        let new = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019. Licence changed.")).unwrap();
        // The re-check looked for one quote only; the page as a whole said "ok" for it.
        s.set_last_check(&RecheckResult { source_id: old.id.clone(), status: RecheckStatus::ChangedQuoteOk, new_source_id: Some(new.id.clone()), checked_at: "t".into(), ..Default::default() }).unwrap();
        let status = |quote: &str| citation_status(&s, &old.id, quote).0;
        assert_eq!(status("Licensed freely."), CitationStatus::Changed);
        assert!(s.delete(&new.id).unwrap());
        assert_eq!(status("Licensed freely."), CitationStatus::Unknown, "nothing says this quote is still on the page");
        assert_eq!(status("shipped in March 2019"), CitationStatus::Unknown);
    }

    #[test]
    fn what_a_re_check_recorded_about_a_quote_outlives_its_capture() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::at(d.path());
        let old = s.add(capture("https://example.org/a", "Version 1.0 shipped in March 2019. Licensed freely.")).unwrap();
        let text = "Version 1.0 shipped in March 2019. Licence changed.";
        let new = s.add(capture("https://example.org/a", text)).unwrap();
        let looked_for = q(&["shipped in March 2019", "Licensed freely.", "shipped in March 2019"]);
        let recorded = outcomes(text, &looked_for);
        assert_eq!(recorded.iter().map(|o| o.found).collect::<Vec<_>>(), vec![true, false], "each quote once");
        s.set_last_check(&RecheckResult { source_id: old.id.clone(), status: RecheckStatus::ChangedQuoteMissing, new_source_id: Some(new.id.clone()), checked_at: "t".into(), quotes: recorded, ..Default::default() }).unwrap();
        assert!(s.delete(&new.id).unwrap());
        let status = |quote: &str| citation_status(&s, &old.id, quote).0;
        assert_eq!(status("shipped in March 2019"), CitationStatus::Verified);
        assert_eq!(status("Licensed freely."), CitationStatus::Changed);
        assert_eq!(status("Version 1.0 shipped"), CitationStatus::Unknown, "not looked for");
    }

    #[test]
    fn results_serialise_as_the_contract_says() {
        let r = RecheckResult { source_id: "src_1".into(), status: RecheckStatus::ChangedQuoteOk, new_source_id: None, checked_at: "t".into(), ..Default::default() };
        assert_eq!(serde_json::to_value(&r).unwrap(), serde_json::json!({"source_id": "src_1", "status": "changed_quote_ok", "new_source_id": null, "checked_at": "t", "detail": null}));
        for s in [RecheckStatus::Unchanged, RecheckStatus::ChangedQuoteOk, RecheckStatus::ChangedQuoteMissing, RecheckStatus::Gone, RecheckStatus::Unreachable, RecheckStatus::NotAllowed] {
            assert_eq!(serde_json::to_value(s).unwrap(), s.word());
        }
        for s in [CitationStatus::Verified, CitationStatus::Missing, CitationStatus::Unknown, CitationStatus::Changed, CitationStatus::Gone] {
            assert_eq!(serde_json::to_value(s).unwrap(), s.word());
        }
    }
}
