//! Server-side approval policy for MCP tool calls. The Claude client is not trusted to enforce it
//! (a prompt-injected or modified client can call any tool), so `mcp::dispatch` checks it too.
//!
//! Browser navigation is the exfiltration channel of a prompt injection (a URL can carry data), so
//! `browser_open` / `browser_navigate` are not blanket pre-approved:
//! - `agent_browser_autonomy = "trusted"`: any navigation is allowed;
//! - `"ask_new_sites"` (default): allowed only to an origin already visited in the browser during
//!   this app session AND with a short path / query / fragment; everything else asks the user.

use serde_json::{Map, Value};
use std::collections::HashSet;
use tauri::Url;

pub const PREF_AUTONOMY: &str = "agent_browser_autonomy";
/// Longest query + fragment (including their `?` / `#`) an automatic navigation may carry.
pub const MAX_NAV_TAIL: usize = 64;
/// Longest path an automatic navigation may carry.
pub const MAX_NAV_PATH: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Autonomy {
    #[default]
    AskNewSites,
    Trusted,
}

impl Autonomy {
    pub fn parse(v: Option<&str>) -> Autonomy {
        match v {
            Some("trusted") => Autonomy::Trusted,
            _ => Autonomy::AskNewSites,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavDecision {
    Allow,
    /// The user must approve; the string says why (shown with the full URL).
    Ask(String),
}

/// `scheme://host[:port]` of an http(s) URL, lowercase.
pub fn origin_of(url: &Url) -> Option<String> {
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// Length of `?query` + `#fragment` as they appear in the URL.
pub fn tail_len(url: &Url) -> usize {
    url.query().map_or(0, |q| q.len() + 1) + url.fragment().map_or(0, |f| f.len() + 1)
}

pub fn nav_decision(autonomy: Autonomy, visited: &HashSet<String>, url: &Url) -> NavDecision {
    if url.as_str() == "about:blank" || autonomy == Autonomy::Trusted {
        return NavDecision::Allow;
    }
    let Some(origin) = origin_of(url) else {
        return NavDecision::Ask(format!("this is not a web page ({}:)", url.scheme()));
    };
    if !visited.contains(&origin) {
        return NavDecision::Ask(format!("{origin} has not been opened in the browser panel since AMark started"));
    }
    if tail_len(url) > MAX_NAV_TAIL {
        return NavDecision::Ask(format!("the address carries a long query or fragment ({} characters), which can be used to send data out", tail_len(url)));
    }
    if url.path().len() > MAX_NAV_PATH {
        return NavDecision::Ask(format!("the address has a very long path ({} characters), which can be used to send data out", url.path().len()));
    }
    NavDecision::Allow
}

/// Tools decided by their `source` argument (`Policy::Source`): the only one is `insert_image`.
pub fn is_source_tool(name: &str) -> bool {
    name.strip_prefix("mcp__amark__").unwrap_or(name) == "insert_image"
}

/// True when a `Source` tool call needs the user: its source is a web address. A local file passes
/// (only image files are ever copied, see `images::save_bytes`).
pub fn source_needs_approval(tool: &str, args: &Map<String, Value>) -> bool {
    if !is_source_tool(tool) {
        return false;
    }
    let src = args.get("source").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
    src.starts_with("http://") || src.starts_with("https://") || (src.contains("://") && !src.starts_with("file://"))
}

// ---- which pages the agent may read ----
//
// The browser panel is the user's browser: its tabs share one cookie store, so a page there may be
// the user's mail, bank or work account. A prompt-injected agent that can read every tab can read
// all of that, and navigation alone does not protect it (a hostile page can send the tab it is in
// to a signed-in site, and the agent may open any site the user typed into the address bar).
// So reading is granted per *site* (origin), per chat: the user allows it on an approval card,
// either by approving the agent's own request to open that site or when the agent first asks to
// read a page of it. "Allow" lasts until the agent finishes its turn, "Always in this chat" until
// the chat is deleted, AMark quits or the user withdraws it. `agent_browser_autonomy = "trusted"`
// turns the question off.

/// Stand-in site of an empty or closed tab where a site must be named (events, downloads). Only
/// `trusted` autonomy reads it: nothing is granted for it.
pub const NO_SITE: &str = "an empty tab";

/// Prefix of the permission rule that lets a chat read one site.
pub const SITE_RULE_PREFIX: &str = "site:";

pub fn site_rule(site: &str) -> String {
    format!("{SITE_RULE_PREFIX}{site}")
}

/// The site a page belongs to: the origin of a web page, the origin inside a `blob:` URL, one
/// shared name for local files, the scheme for anything else. `None` for an empty tab (nothing to read).
pub fn site_of(url: &str) -> Option<String> {
    let url = url.trim();
    if url.is_empty() || url == "about:blank" {
        return None;
    }
    let Ok(u) = Url::parse(url) else { return Some("an unknown page".into()) };
    Some(match u.scheme() {
        "http" | "https" => u.origin().ascii_serialization(),
        // `blob:https://site/id`: the page that made it.
        "blob" => {
            let o = u.origin();
            if o.is_tuple() { o.ascii_serialization() } else { "blob:".into() }
        }
        "file" => "file://".into(),
        other => format!("{other}:"),
    })
}

/// Tools that hand page content to the agent (or act on the page) without an approval of their
/// own. The other page tools (`browser_click`, `browser_type`, `browser_evaluate`, ...) always ask
/// for the exact call, on a card that names the tab.
pub fn reads_page(tool: &str) -> bool {
    matches!(tool.strip_prefix("mcp__amark__").unwrap_or(tool), "browser_snapshot" | "browser_screenshot" | "browser_wait_for" | "browser_hover" | "browser_scroll" | "capture_source")
}

/// Did a navigation the user approved for `approved` simply land on the same site's other name
/// (`http` -> `https`, with or without `www.`)? Then the page is what the user allowed. Any other
/// redirect target is a site the user was not asked about.
pub fn same_site_upgrade(approved: &Url, landed: &Url) -> bool {
    let host = |u: &Url| u.host_str().map(|h| h.strip_prefix("www.").unwrap_or(h).to_ascii_lowercase());
    let scheme_ok = approved.scheme() == landed.scheme() || (approved.scheme() == "http" && landed.scheme() == "https");
    let port_ok = approved.port_or_known_default() == landed.port_or_known_default() || (approved.port().is_none() && landed.port().is_none());
    matches!(landed.scheme(), "http" | "https") && scheme_ok && port_ok && host(approved).is_some() && host(approved) == host(landed)
}

/// One entry of `events` (see `browser::Event::json`): what a page chose (`detail`) only for a
/// reader of the tab's site, an address (`url`) in full only for a reader of the address's own
/// site. Returns `None` for an entry that is not in that shape (dropped), else whether it changed.
fn redact_event(e: &mut Value, may_read: &dyn Fn(&str) -> bool) -> Option<bool> {
    let o = e.as_object_mut()?;
    let site = o.get("site").and_then(Value::as_str)?.to_owned();
    let mut cut = false;
    if !may_read(&site) && o.remove("detail").is_some() {
        cut = true;
    }
    if let Some(url) = o.get("url").and_then(Value::as_str).map(str::to_owned) {
        let target = site_of(&url).unwrap_or_else(|| NO_SITE.to_owned());
        if !may_read(&target) && url != target {
            o.insert("url".into(), Value::String(target));
            cut = true;
        }
    }
    if cut {
        o.insert("restricted".into(), Value::Bool(true));
    }
    Some(cut)
}

/// One entry of `downloads`: the file's name, where it is and where it came from only for a
/// reader of the site of the tab that started it. An entry without a site is treated as restricted.
fn redact_download(d: &mut Value, may_read: &dyn Fn(&str) -> bool) -> Option<bool> {
    let o = d.as_object_mut()?;
    if o.get("site").and_then(Value::as_str).is_some_and(may_read) {
        return Some(false);
    }
    o.retain(|k, _| matches!(k.as_str(), "tab" | "site" | "status"));
    o.insert("restricted".into(), Value::Bool(true));
    Some(true)
}

/// Hides what a browser tool result says about pages the agent may not read: their address is cut
/// down to the site and the title is removed (both can hold private text: a mailbox name, a token
/// in a link). Applies to the result's own page, its `page`, every entry of `tabs`, and to what
/// `events` and `downloads` say that such a page chose (an address, a file name).
pub fn redact_pages(v: &mut Value, may_read: &dyn Fn(&str) -> bool) -> bool {
    fn one(o: &mut Map<String, Value>, may_read: &dyn Fn(&str) -> bool) -> bool {
        let Some(site) = o.get("url").and_then(Value::as_str).and_then(site_of) else { return false };
        if may_read(&site) {
            return false;
        }
        o.insert("url".into(), Value::String(site));
        if o.contains_key("title") {
            o.insert("title".into(), Value::String(String::new()));
        }
        o.insert("restricted".into(), Value::Bool(true));
        true
    }
    let Some(o) = v.as_object_mut() else { return false };
    let mut any = one(o, may_read);
    if let Some(page) = o.get_mut("page").and_then(Value::as_object_mut) {
        any |= one(page, may_read);
    }
    if let Some(tabs) = o.get_mut("tabs").and_then(Value::as_array_mut) {
        for t in tabs.iter_mut().filter_map(Value::as_object_mut) {
            any |= one(t, may_read);
        }
    }
    for (key, f) in [("events", redact_event as fn(&mut Value, &dyn Fn(&str) -> bool) -> Option<bool>), ("downloads", redact_download)] {
        if let Some(list) = o.get_mut(key).and_then(Value::as_array_mut) {
            // An entry in an unknown shape is not passed on.
            list.retain_mut(|e| f(e, may_read).map(|cut| any |= cut).is_some());
        } else {
            // Not a list: nothing this function can vouch for.
            o.remove(key);
        }
    }
    if any {
        o.insert("note".into(), Value::String("Entries marked restricted are about pages on sites the user has not let you read in this chat: only the site is shown. browser_snapshot or browser_screenshot on such a tab asks the user.".into()));
    }
    any
}

pub fn is_nav_tool(name: &str) -> bool {
    matches!(name, "browser_open" | "browser_navigate")
}

/// The URL a navigation tool would load. `Ok(None)`: it loads nothing new (no url, or a history
/// action: back / forward / reload revisit a page this webview already showed).
pub fn nav_target(tool: &str, args: &Map<String, Value>) -> Result<Option<Url>, String> {
    if !is_nav_tool(tool) {
        return Ok(None);
    }
    match args.get("url").and_then(Value::as_str).map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => crate::browser::normalize_input(u).map(Some),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }
    fn visited(list: &[&str]) -> HashSet<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn new_origin_asks_visited_origin_is_allowed() {
        let v = visited(&["https://example.com"]);
        assert_eq!(nav_decision(Autonomy::AskNewSites, &v, &u("https://example.com/docs/a")), NavDecision::Allow);
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u("https://evil.test/")), NavDecision::Ask(_)));
        // scheme, subdomain and port are part of the origin
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u("http://example.com/")), NavDecision::Ask(_)));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u("https://www.example.com/")), NavDecision::Ask(_)));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u("https://example.com:8443/")), NavDecision::Ask(_)));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u("https://example.com.evil.test/")), NavDecision::Ask(_)));
    }

    #[test]
    fn long_query_or_fragment_asks_even_on_a_visited_origin() {
        let v = visited(&["https://example.com"]);
        let short = format!("https://example.com/?q={}", "a".repeat(MAX_NAV_TAIL - 3));
        assert_eq!(tail_len(&u(&short)), MAX_NAV_TAIL);
        assert_eq!(nav_decision(Autonomy::AskNewSites, &v, &u(&short)), NavDecision::Allow);
        let long = format!("https://example.com/?q={}", "a".repeat(MAX_NAV_TAIL - 2));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u(&long)), NavDecision::Ask(_)));
        let frag = format!("https://example.com/#{}", "b".repeat(MAX_NAV_TAIL));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u(&frag)), NavDecision::Ask(_)));
        // query + fragment together count
        let both = format!("https://example.com/?q={}#{}", "a".repeat(40), "b".repeat(40));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u(&both)), NavDecision::Ask(_)));
        let path = format!("https://example.com/{}", "p".repeat(MAX_NAV_PATH + 1));
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &v, &u(&path)), NavDecision::Ask(_)));
    }

    #[test]
    fn trusted_allows_everything_but_local_files_and_odd_schemes_ask_otherwise() {
        let none = visited(&[]);
        assert_eq!(nav_decision(Autonomy::Trusted, &none, &u("https://anything.test/?x=1")), NavDecision::Allow);
        assert!(matches!(nav_decision(Autonomy::AskNewSites, &none, &u("file:///etc/passwd")), NavDecision::Ask(_)));
        assert_eq!(nav_decision(Autonomy::AskNewSites, &none, &u("about:blank")), NavDecision::Allow);
    }

    #[test]
    fn a_site_is_the_origin_and_empty_tabs_have_none() {
        assert_eq!(site_of(""), None);
        assert_eq!(site_of("about:blank"), None);
        assert_eq!(site_of("https://Mail.Example.com/inbox?x=1#y").as_deref(), Some("https://mail.example.com"));
        assert_eq!(site_of("http://example.com:8080/a").as_deref(), Some("http://example.com:8080"));
        assert_ne!(site_of("https://example.com/"), site_of("https://www.example.com/"), "a subdomain is another site");
        assert_ne!(site_of("https://example.com/"), site_of("http://example.com/"));
        assert_eq!(site_of("blob:https://example.com/0b6f").as_deref(), Some("https://example.com"));
        assert_eq!(site_of("file:///Users/me/secret.html").as_deref(), Some("file://"));
        assert_eq!(site_of("data:text/html,hi").as_deref(), Some("data:"));
        assert!(site_of("::not a url").is_some(), "an unreadable address is never an empty tab");
    }

    #[test]
    fn the_tools_that_read_without_their_own_approval() {
        for t in ["browser_snapshot", "browser_screenshot", "browser_wait_for", "browser_hover", "browser_scroll", "mcp__amark__browser_snapshot"] {
            assert!(reads_page(t), "{t}");
        }
        for t in ["browser_click", "browser_evaluate", "browser_open", "browser_navigate", "browser_get_state", "read_document"] {
            assert!(!reads_page(t), "{t}");
        }
    }

    #[test]
    fn only_the_same_sites_other_name_counts_as_the_approved_page() {
        let ok = |a: &str, b: &str| same_site_upgrade(&u(a), &u(b));
        assert!(ok("http://example.com/", "https://example.com/start"));
        assert!(ok("https://example.com/", "https://www.example.com/"));
        assert!(ok("http://www.example.com/", "https://example.com/"));
        assert!(ok("https://example.com/a", "https://example.com/b"));
        // A redirect to another site is not what the user approved.
        assert!(!ok("https://evil.test/r", "https://mail.example.com/"));
        assert!(!ok("https://example.com/", "https://mail.example.com/"));
        assert!(!ok("https://example.com/", "http://example.com/"), "never down to http");
        assert!(!ok("https://example.com/", "https://example.com:8443/"));
        assert!(!ok("https://example.com/", "https://example.com.evil.test/"));
        assert!(!ok("https://example.com/", "file:///etc/passwd"));
    }

    #[test]
    fn results_show_only_the_site_of_pages_the_agent_may_not_read() {
        let mut v = serde_json::json!({
            "tab": 1, "url": "https://docs.example.com/guide?x=1", "title": "Guide",
            "page": {"url": "https://mail.example.com/inbox/secret-token", "title": "Inbox (3) me@example.com", "loading": false},
            "tabs": [
                {"tab": 1, "url": "https://docs.example.com/guide?x=1", "title": "Guide", "active": true},
                {"tab": 2, "url": "https://mail.example.com/inbox/secret-token", "title": "Inbox (3) me@example.com", "active": false},
                {"tab": 3, "url": "", "title": "", "active": false},
            ],
        });
        let changed = redact_pages(&mut v, &|site| site == "https://docs.example.com");
        assert!(changed);
        let text = v.to_string();
        assert!(!text.contains("secret-token") && !text.contains("Inbox") && !text.contains("me@example.com"), "{text}");
        assert_eq!(v["url"], "https://docs.example.com/guide?x=1");
        assert_eq!(v["page"], serde_json::json!({"url": "https://mail.example.com", "title": "", "loading": false, "restricted": true}));
        assert_eq!(v["tabs"][1], serde_json::json!({"tab": 2, "url": "https://mail.example.com", "title": "", "active": false, "restricted": true}));
        assert_eq!(v["tabs"][2]["restricted"], Value::Null, "an empty tab has nothing to hide");
        assert!(v["note"].as_str().unwrap().contains("restricted"));
        // Nothing to hide: the result is left alone.
        let mut all = serde_json::json!({"url": "https://a.test/x", "title": "A"});
        assert!(!redact_pages(&mut all, &|_| true));
        assert!(all.get("note").is_none());
    }

    #[test]
    fn events_and_downloads_say_only_the_site_of_pages_the_agent_may_not_read() {
        let docs = |site: &str| site == "https://docs.example.com";
        let mut v = serde_json::json!({
            "tab": 1, "url": "https://docs.example.com/guide", "title": "Guide",
            "events": [
                // The operation's tab opened a tab on a site the chat may not read: site only.
                {"tab": 1, "site": "https://docs.example.com", "event": "the page opened a new tab", "new_tab": 4, "url": "https://mail.example.com/reset?token=SECRET"},
                // ... and one on its own site: in full.
                {"tab": 1, "site": "https://docs.example.com", "event": "the page opened a new tab", "new_tab": 5, "url": "https://docs.example.com/print?p=2"},
                {"tab": 1, "site": "https://docs.example.com", "event": "a download started", "detail": "/Users/me/Downloads/guide.pdf (from docs.example.com)"},
                // An event of a tab it opened, on the other site: no file name, no path.
                {"tab": 4, "site": "https://mail.example.com", "event": "a download started", "detail": "/Users/me/Downloads/statement-4711.pdf (from mail.example.com)"},
                {"tab": 4, "site": "https://mail.example.com", "event": "a file chooser was cancelled: only the user can choose files"},
                {"tab": 4, "site": "an empty tab", "event": "a download finished", "detail": "/Users/me/Downloads/other.pdf"},
                // The old shape (a sentence with an address in it) is never passed on.
                "tab 2 opened a new tab 3: https://mail.example.com/inbox?session=SECRET",
                {"event": "no site", "detail": "SECRET"},
            ],
            "downloads": [
                {"tab": 1, "site": "https://docs.example.com", "file": "guide.pdf", "path": "/Users/me/Downloads/guide.pdf", "from": "docs.example.com", "status": "done"},
                {"tab": 2, "site": "https://mail.example.com", "file": "statement-4711.pdf", "path": "/Users/me/Downloads/statement-4711.pdf", "from": "cdn.bank.example", "status": "done"},
                {"file": "nosite-SECRET.pdf", "status": "done"},
                "SECRET.pdf",
            ],
        });
        assert!(redact_pages(&mut v, &docs));
        let text = v.to_string();
        for private in ["SECRET", "statement", "other.pdf", "cdn.bank", "token", "session"] {
            assert!(!text.contains(private), "{private} in {text}");
        }
        assert_eq!(
            v["events"],
            serde_json::json!([
                {"tab": 1, "site": "https://docs.example.com", "event": "the page opened a new tab", "new_tab": 4, "url": "https://mail.example.com", "restricted": true},
                {"tab": 1, "site": "https://docs.example.com", "event": "the page opened a new tab", "new_tab": 5, "url": "https://docs.example.com/print?p=2"},
                {"tab": 1, "site": "https://docs.example.com", "event": "a download started", "detail": "/Users/me/Downloads/guide.pdf (from docs.example.com)"},
                {"tab": 4, "site": "https://mail.example.com", "event": "a download started", "restricted": true},
                {"tab": 4, "site": "https://mail.example.com", "event": "a file chooser was cancelled: only the user can choose files"},
                {"tab": 4, "site": "an empty tab", "event": "a download finished", "restricted": true},
            ])
        );
        assert_eq!(
            v["downloads"],
            serde_json::json!([
                {"tab": 1, "site": "https://docs.example.com", "file": "guide.pdf", "path": "/Users/me/Downloads/guide.pdf", "from": "docs.example.com", "status": "done"},
                {"tab": 2, "site": "https://mail.example.com", "status": "done", "restricted": true},
                {"status": "done", "restricted": true},
            ])
        );
        assert!(v["note"].as_str().unwrap().contains("restricted"));

        // A caller with no grant at all (no chat, or a chat that was given nothing).
        let mut none = serde_json::json!({"events": [{"tab": 1, "site": "https://a.test", "event": "the page opened a new tab", "new_tab": 2, "url": "https://a.test/x?y=SECRET", "detail": "SECRET"}], "downloads": "SECRET"});
        assert!(redact_pages(&mut none, &|_| false));
        assert!(!none.to_string().contains("SECRET"), "{none}");
        assert_eq!(none["events"][0]["url"], "https://a.test");
        // Everything readable (trusted autonomy): untouched.
        let mut all = serde_json::json!({"events": [{"tab": 1, "site": "https://a.test", "event": "e", "url": "https://b.test/x", "detail": "d"}], "downloads": [{"site": "an empty tab", "file": "f"}]});
        let before = all.clone();
        assert!(!redact_pages(&mut all, &|_| true));
        assert_eq!(all, before);
    }

    #[test]
    fn autonomy_parse_defaults_to_asking() {
        assert_eq!(Autonomy::parse(None), Autonomy::AskNewSites);
        assert_eq!(Autonomy::parse(Some("garbage")), Autonomy::AskNewSites);
        assert_eq!(Autonomy::parse(Some("trusted")), Autonomy::Trusted);
    }

    #[test]
    fn nav_target_resolves_like_the_address_bar() {
        let a = |v: serde_json::Value| v.as_object().unwrap().clone();
        assert_eq!(nav_target("browser_navigate", &a(serde_json::json!({"url": "example.com/x"}))).unwrap().unwrap().as_str(), "https://example.com/x");
        assert!(nav_target("browser_navigate", &a(serde_json::json!({"action": "back"}))).unwrap().is_none());
        assert!(nav_target("browser_open", &a(serde_json::json!({}))).unwrap().is_none());
        // search text goes to the search engine: a long phrase is a long query
        let t = nav_target("browser_open", &a(serde_json::json!({"url": "a long search phrase that could carry stolen data"}))).unwrap().unwrap();
        assert_eq!(origin_of(&t).as_deref(), Some("https://duckduckgo.com"));
        assert!(nav_target("browser_click", &a(serde_json::json!({"ref": "a"}))).unwrap().is_none());
    }
}
