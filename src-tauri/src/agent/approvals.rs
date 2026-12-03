//! Decision logic for `mcp__amark__approve` (the `--permission-prompt-tool`).
//!
//! Claude calls the tool with `{tool_name, input, tool_use_id}` before any tool that is not
//! pre-allowed; the tool answers with a JSON text: `{"behavior":"allow","updatedInput":{..}}` or
//! `{"behavior":"deny","message":".."}`.

use crate::sync::LockExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::sync::oneshot;

/// An approval card nobody answers expires after this long. It is only a safety net (a forgotten
/// run must end some day): the user may well answer hours later.
pub const APPROVAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(12 * 60 * 60);

/// The tool-call timeout AMark asks Claude Code to use for its MCP server (`"timeout"` in the MCP
/// config). Claude Code's default budget for one HTTP request is 60 s, and the server sends the
/// response headers only when the tool has answered (MCP 2026-07-28), so without this an approval
/// left open for a minute ended in "The operation timed out". It is longer than `APPROVAL_TIMEOUT`
/// so AMark, not the client, decides when a request expires and can say so.
pub const CLIENT_TOOL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(APPROVAL_TIMEOUT.as_secs() + 10 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    Once,
    /// "Allow ... until the agent finishes": the card's turn-long scope.
    Turn,
    Session,
    Deny,
    /// Not a user choice: the wait ended (stop, process exit, the client gave up).
    Cancelled,
    /// Not a user choice: nobody answered within `APPROVAL_TIMEOUT`.
    Expired,
}

impl Choice {
    pub fn parse(s: &str) -> Option<Choice> {
        match s {
            "once" => Some(Choice::Once),
            "turn" => Some(Choice::Turn),
            "session" => Some(Choice::Session),
            "deny" => Some(Choice::Deny),
            _ => None,
        }
    }
    /// Status stored on the approval item.
    pub fn status(self) -> &'static str {
        match self {
            // The permission the answer recorded says how long it lasts.
            Choice::Once | Choice::Turn => "allowed",
            Choice::Session => "session",
            Choice::Deny => "denied",
            Choice::Cancelled => "cancelled",
            Choice::Expired => "expired",
        }
    }
}

/// Compact JSON with object keys sorted, so equal inputs always give the same text.
pub fn canonical_json(v: &Value) -> String {
    fn sort(v: &Value) -> Value {
        match v {
            Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                Value::Object(keys.into_iter().map(|k| (k.clone(), sort(&m[k]))).collect())
            }
            Value::Array(a) => Value::Array(a.iter().map(sort).collect()),
            other => other.clone(),
        }
    }
    sort(v).to_string()
}

/// Where an approved browser call runs: the tab its approval card named and the site that tab
/// showed then. It travels with the approval itself (never looked up again by tool and input), so
/// a card answered hours later, after the user switched tabs or while another chat asks for the
/// same call, still means the tab it named.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub tab: u32,
    /// `mcp::policy::site_of` of the tab's page when the card was shown; `None` for an empty tab.
    pub site: Option<String>,
    /// What on that page the call goes to, as the card described it (a click, typing, a choice:
    /// the element behind the ref; a key press: the element that had the keyboard).
    pub element: Option<Bound>,
}

/// The element an approval is for: which one (`ref`, in document `doc`; an empty ref is "nothing
/// has the focus") and everything the card said about it (`print`). The call runs only while all
/// three still hold (reviews A2 and A3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bound {
    pub doc: String,
    pub r#ref: String,
    pub print: String,
    /// A choice in a menu: the option the card showed, by its exact value and label.
    pub option: Option<crate::browser::automation::Picked>,
}

impl Target {
    /// Is the approved call still about what the card showed? `now` is the tab's page at the
    /// moment the call is about to run, `None` when the tab no longer exists. `replaces_page`: the
    /// call loads a new address into the tab, so the page it leaves does not matter.
    pub fn check(&self, tool: &str, now: Option<&str>, replaces_page: bool) -> Result<(), String> {
        let tab = self.tab;
        let Some(url) = now else {
            return Err(format!(
                "{tool} was approved for tab {tab}, and that tab has been closed since, so it was not run. It was not run in another tab. browser_get_state lists the open tabs; call the tool again to ask the user."
            ));
        };
        let site = crate::mcp::policy::site_of(url);
        if !replaces_page && site != self.site {
            let name = |s: &Option<String>| s.clone().unwrap_or_else(|| "an empty tab".to_owned());
            return Err(format!(
                "{tool} was approved for tab {tab} while it showed {}, and the tab is on {} now, so it was not run. Call the tool again to ask the user about the page that is there now.",
                name(&self.site),
                name(&site)
            ));
        }
        Ok(())
    }

    /// Is the element the call would meet now (`None`: the page could not say, or the ref is
    /// stale) the one the card described? An approval that described none has nothing to hold.
    pub fn check_element(&self, tool: &str, now: Option<&Bound>) -> Result<(), String> {
        let Some(was) = &self.element else { return Ok(()) };
        let tab = self.tab;
        let again = "Take a new snapshot and call the tool again to ask the user about what is there now.";
        let key = tool.ends_with("browser_press");
        match now {
            Some(now) if now == was => Ok(()),
            Some(now) if now.doc != was.doc => Err(format!("{tool} was approved for the page tab {tab} showed then, and the tab has loaded another page since, so it was not run. {again}")),
            Some(now) if now.r#ref == was.r#ref && now.print == was.print && now.option != was.option => Err(format!(
                "{tool} was approved for one option of the menu in tab {tab}, and the page has changed its list since: the same words now lead to another option, so nothing was chosen. {again}"
            )),
            Some(now) if key && now.r#ref != was.r#ref => Err(format!("{tool} was approved while another element of tab {tab} had the keyboard focus, and the focus has moved since, so no key was sent. {again}")),
            Some(_) => Err(format!("{tool} was approved for an element of tab {tab} as it was described then, and the page has changed it since (its name, its text or where it leads), so it was not run. {again}")),
            None if key => Err(format!("AMark could not check that the keyboard focus of tab {tab} is still where it was when {tool} was approved, so no key was sent. {again}")),
            None => Err(format!("The element {tool} was approved for is no longer on the page of tab {tab} as it was described, so it was not run. {again}")),
        }
    }
}

/// A set of rules one answer records, and what they cover in words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    pub label: String,
    pub keys: Vec<String>,
}

/// What the answers on one card can give beyond running the call it is about.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Offer {
    /// "Always in this chat". `None`: not offered (elevated risk, a scope of one exact call, or a
    /// target that cannot be named), and such an answer counts as "Allow".
    pub always: Option<Scope>,
    /// What "Allow" also gives until the agent's turn ends (reading a site).
    pub turn: Option<Scope>,
    /// "Allow ... until the agent finishes", a button of its own (read-only commands, changes to
    /// files in the chat's folder). `None`: not offered, and such an answer counts as "Allow".
    pub until_turn: Option<Scope>,
}

/// How long a permission lasts.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Until {
    /// Until the chat is deleted or AMark quits (they are kept in memory).
    Chat,
    /// Until the agent finishes the turn it is working on.
    Turn,
}

/// One standing permission of a chat, as listed (and withdrawn) in the chat header.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Permission {
    pub id: String,
    pub label: String,
    pub until: Until,
}

struct Held {
    permission: Permission,
    keys: Vec<String>,
}

/// What recording a scope would do to the chat's permissions, worked out before anything changes.
enum Change {
    /// It is held already.
    Nothing,
    /// The same words are held for the same time: they come to cover these rules too.
    Extend(Vec<String>),
    /// A new permission.
    Add(Vec<String>),
}

/// How to take back what an answer recorded, should the answer never reach the waiting call.
enum Undo {
    Remove(String),
    Narrow(String, Vec<String>),
}

/// An answer to a card: the choice as it counts, and the permission it recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub choice: Choice,
    pub permission: Option<Permission>,
}

impl Answer {
    /// An end of the wait that is no choice of the user.
    pub fn none(choice: Choice) -> Answer {
        Answer { choice, permission: None }
    }
}

pub fn allow_json(input: &Value) -> Value {
    json!({"behavior": "allow", "updatedInput": input})
}

pub fn deny_json(message: &str) -> Value {
    json!({"behavior": "deny", "message": message})
}

pub fn decision_for(choice: Choice, input: &Value) -> Value {
    match choice {
        Choice::Once | Choice::Turn | Choice::Session => allow_json(input),
        Choice::Deny => deny_json("The user denied this action. Do not retry it; explain what you wanted to do or choose another way."),
        Choice::Cancelled => deny_json("The approval request was cancelled before the user answered, so the action was not allowed. Ask the user in the chat if you still need it."),
        // The wait depends on the agent (`Provider::card_wait`): the card shows when it ends.
        Choice::Expired => deny_json("Nobody answered the approval request in time, so it expired and the action was not run. Tell the user and ask them to send a message when they want you to try again."),
    }
}

/// An approval the user (or a navigation rule) gave for one exact call, consumed by the dispatch of
/// that call on the MCP server. It lives only between the answer and the call that follows it (the
/// card itself may wait for `APPROVAL_TIMEOUT`); what the card said about the tab is in `target`.
struct Grant {
    session_id: String,
    tool: String,
    input: String,
    /// The tab the approval was given for (browser tools).
    target: Option<Target>,
    expires: std::time::Instant,
}

const GRANT_TTL: std::time::Duration = std::time::Duration::from_secs(120);

/// A consumed [`Grant`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Granted {
    pub target: Option<Target>,
}

struct Pending {
    session_id: String,
    offer: Offer,
    tx: oneshot::Sender<Answer>,
}

#[derive(Default)]
pub struct Approvals {
    pending: Mutex<HashMap<String, Pending>>,
    /// Standing permissions by chat, oldest first. In memory only.
    held: Mutex<HashMap<String, Vec<Held>>>,
    grants: Mutex<Vec<Grant>>,
    /// Answers that were sent and recorded a permission, until the waiting call has them
    /// (`received`) or turns out to be gone (`abandon`). By approval id.
    unseen: Mutex<HashMap<String, (String, Undo)>>,
}

impl Approvals {
    /// The permission of this chat that covers `key`; one that lasts for the chat comes first.
    pub fn allowing(&self, session_id: &str, key: &str) -> Option<Permission> {
        let held = self.held.lock_safe();
        let list = held.get(session_id)?;
        let covers = |h: &&Held| h.keys.iter().any(|k| k == key);
        list.iter()
            .filter(covers)
            .find(|h| h.permission.until == Until::Chat)
            .or_else(|| list.iter().find(covers))
            .map(|h| h.permission.clone())
    }

    /// The chat's permissions, oldest first.
    pub fn permissions(&self, session_id: &str) -> Vec<Permission> {
        self.held.lock_safe().get(session_id).map(|l| l.iter().map(|h| h.permission.clone()).collect()).unwrap_or_default()
    }

    /// The permission an answer would record and what recording it changes. The same words for
    /// the same length of time are one permission, listed once (re-audit N3-01).
    fn plan(list: &[Held], until: Until, scope: &Scope) -> (Permission, Change) {
        match list.iter().find(|h| h.permission.until == until && h.permission.label == scope.label) {
            Some(h) => {
                let new: Vec<String> = scope.keys.iter().filter(|k| !h.keys.contains(k)).cloned().collect();
                (h.permission.clone(), if new.is_empty() { Change::Nothing } else { Change::Extend(new) })
            }
            None => (Permission { id: uuid::Uuid::new_v4().to_string(), label: scope.label.clone(), until }, Change::Add(scope.keys.clone())),
        }
    }

    /// The user withdrew a permission. False: it is not there (any more).
    pub fn revoke(&self, session_id: &str, permission_id: &str) -> bool {
        let mut held = self.held.lock_safe();
        let Some(list) = held.get_mut(session_id) else { return false };
        let before = list.len();
        list.retain(|h| h.permission.id != permission_id);
        list.len() != before
    }

    /// Remembers that this exact call was approved. `tool` is the full tool name as Claude reports it
    /// (`mcp__amark__browser_click`). `target`: the tab the approval is for.
    pub fn grant(&self, session_id: &str, tool: &str, input: &Value, target: Option<Target>) {
        let mut g = self.grants.lock_safe();
        let now = std::time::Instant::now();
        g.retain(|x| x.expires > now);
        g.push(Grant { session_id: session_id.to_owned(), tool: tool.to_owned(), input: canonical_json(input), target, expires: now + GRANT_TTL });
    }

    /// Consumes a grant for exactly this call (single use) and hands over what it was given for.
    pub fn take_grant(&self, session_id: &str, tool: &str, input: &Value) -> Option<Granted> {
        let mut g = self.grants.lock_safe();
        let now = std::time::Instant::now();
        g.retain(|x| x.expires > now);
        let canon = canonical_json(input);
        let i = g.iter().position(|x| x.session_id == session_id && x.tool == tool && x.input == canon)?;
        Some(Granted { target: g.remove(i).target })
    }

    /// May this chat read pages of `site` in the browser panel (see `mcp::policy::site_of`)?
    pub fn site_allowed(&self, session_id: &str, site: &str) -> bool {
        self.allowing(session_id, &crate::mcp::policy::site_rule(site)).is_some()
    }

    /// `to` is another name of `from` (http -> https, www): every permission that lets the chat read
    /// `from` covers `to` as well, for as long as it lasts, and goes when it is withdrawn.
    pub fn extend_site(&self, session_id: &str, from: &str, to: &str) {
        let (from, to) = (crate::mcp::policy::site_rule(from), crate::mcp::policy::site_rule(to));
        if let Some(list) = self.held.lock_safe().get_mut(session_id) {
            for h in list.iter_mut().filter(|h| h.keys.contains(&from)) {
                if !h.keys.contains(&to) {
                    h.keys.push(to.clone());
                }
            }
        }
    }

    pub fn register(&self, session_id: &str, offer: Offer) -> (String, oneshot::Receiver<Answer>) {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock_safe().insert(id.clone(), Pending { session_id: session_id.to_owned(), offer, tx });
        (id, rx)
    }

    /// Returns the chat of the answered card; `None` when the approval is unknown (already answered
    /// or expired) or nobody waits for it any more.
    ///
    /// The answer is handed to the waiting call first and its permission is published only when
    /// that worked, both under the lock on the permissions: nobody sees a permission whose answer
    /// was not delivered, and a failed delivery leaves the chat's permissions as they were (review
    /// A5). A call that is dropped after the answer was delivered but before it read it takes the
    /// permission back (`abandon`).
    pub fn respond(&self, approval_id: &str, choice: Choice) -> Option<String> {
        // Held until the permission is recorded, so that the end of the turn (`cancel_session`)
        // comes wholly before or wholly after this answer.
        let mut pending = self.pending.lock_safe();
        let p = pending.remove(approval_id)?;
        let choice = match choice {
            Choice::Session if p.offer.always.is_none() => Choice::Once,
            Choice::Turn if p.offer.until_turn.is_none() => Choice::Once,
            other => other,
        };
        let scope = match choice {
            Choice::Session => p.offer.always.as_ref().map(|s| (Until::Chat, s)),
            Choice::Turn => p.offer.until_turn.as_ref().map(|s| (Until::Turn, s)),
            Choice::Once => p.offer.turn.as_ref().map(|s| (Until::Turn, s)),
            _ => None,
        };
        let mut held = self.held.lock_safe();
        let planned = scope.map(|(until, scope)| Self::plan(held.get(&p.session_id).map_or(&[], Vec::as_slice), until, scope));
        let permission = planned.as_ref().map(|(permission, _)| permission.clone());
        p.tx.send(Answer { choice, permission }).ok()?;
        if let Some((permission, change)) = planned {
            let list = held.entry(p.session_id.clone()).or_default();
            let undo = match change {
                Change::Nothing => None,
                Change::Extend(keys) => {
                    if let Some(h) = list.iter_mut().find(|h| h.permission.id == permission.id) {
                        h.keys.extend(keys.iter().cloned());
                    }
                    Some(Undo::Narrow(permission.id, keys))
                }
                Change::Add(keys) => {
                    list.push(Held { permission: permission.clone(), keys });
                    Some(Undo::Remove(permission.id))
                }
            };
            if let Some(undo) = undo {
                self.unseen.lock_safe().insert(approval_id.to_owned(), (p.session_id.clone(), undo));
            }
        }
        Some(p.session_id)
    }

    /// The waiting call has read its answer: what the answer recorded stands.
    pub fn received(&self, approval_id: &str) {
        self.unseen.lock_safe().remove(approval_id);
    }

    /// The waiting call is gone. An answer it never read gave nothing: what it recorded is taken
    /// back. Returns the chat whose permissions changed.
    pub fn abandon(&self, approval_id: &str) -> Option<String> {
        self.pending.lock_safe().remove(approval_id);
        let (session_id, undo) = self.unseen.lock_safe().remove(approval_id)?;
        let mut held = self.held.lock_safe();
        let list = held.get_mut(&session_id)?;
        match undo {
            Undo::Remove(id) => list.retain(|h| h.permission.id != id),
            Undo::Narrow(id, keys) => {
                if let Some(h) = list.iter_mut().find(|h| h.permission.id == id) {
                    h.keys.retain(|k| !keys.contains(k));
                }
            }
        }
        Some(session_id)
    }

    /// Ends what was allowed until the end of a turn. True: there was something.
    pub fn end_turn(&self, session_id: &str) -> bool {
        let mut held = self.held.lock_safe();
        let Some(list) = held.get_mut(session_id) else { return false };
        let before = list.len();
        list.retain(|h| h.permission.until != Until::Turn);
        list.len() != before
    }

    /// The agent's turn is over (result, stop, process exit): denies every pending approval of the
    /// session and ends what was allowed until now only. Returns the ids of the cancelled cards and
    /// whether permissions ended.
    pub fn cancel_session(&self, session_id: &str) -> (Vec<String>, bool) {
        let mut map = self.pending.lock_safe();
        let ids: Vec<String> = map.iter().filter(|(_, p)| p.session_id == session_id).map(|(id, _)| id.clone()).collect();
        for id in &ids {
            if let Some(p) = map.remove(id) {
                let _ = p.tx.send(Answer::none(Choice::Cancelled));
            }
        }
        (ids, self.end_turn(session_id))
    }

    /// Drops a pending approval without answering (the agent stopped waiting).
    pub fn discard(&self, approval_id: &str) -> bool {
        self.pending.lock_safe().remove(approval_id).is_some()
    }

    pub fn forget_session(&self, session_id: &str) {
        self.cancel_session(session_id);
        self.held.lock_safe().remove(session_id);
        self.unseen.lock_safe().retain(|_, (s, _)| s != session_id);
        self.grants.lock_safe().retain(|g| g.session_id != session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(label: &str, keys: &[&str]) -> Scope {
        Scope { label: label.into(), keys: keys.iter().map(|k| k.to_string()).collect() }
    }

    fn always(key: &str) -> Offer {
        Offer { always: Some(scope(key, &[key])), ..Offer::default() }
    }

    fn site(site: &str) -> Scope {
        let key = crate::mcp::policy::site_rule(site);
        Scope { label: site.into(), keys: vec![key] }
    }

    /// A card for reading `s`, as `request_site_access` offers it during a turn.
    fn site_card(s: &str) -> Offer {
        Offer { always: Some(site(s)), turn: Some(site(s)), until_turn: None }
    }

    #[test]
    fn grants_are_single_use_and_exact() {
        let a = Approvals::default();
        let input = json!({"ref": "a1-e2"});
        a.grant("s1", "mcp__amark__browser_click", &input, None);
        assert!(a.take_grant("s2", "mcp__amark__browser_click", &input).is_none(), "other session");
        assert!(a.take_grant("s1", "mcp__amark__browser_type", &input).is_none(), "other tool");
        assert!(a.take_grant("s1", "mcp__amark__browser_click", &json!({"ref": "a1-e3"})).is_none(), "other input");
        assert_eq!(a.take_grant("s1", "mcp__amark__browser_click", &json!({"ref": "a1-e2"})), Some(Granted::default()));
        assert!(a.take_grant("s1", "mcp__amark__browser_click", &input).is_none(), "consumed");
        a.grant("s1", "t", &input, None);
        a.forget_session("s1");
        assert!(a.take_grant("s1", "t", &input).is_none());
    }

    fn target(tab: u32, site: &str) -> Target {
        Target { tab, site: Some(site.to_owned()), element: None }
    }

    #[test]
    fn two_chats_with_the_same_request_each_keep_the_tab_of_their_own_card() {
        let a = Approvals::default();
        let tool = "mcp__amark__browser_evaluate";
        let input = json!({"expression": "document.title"});
        // Chat 1's card named tab 1; the user switched tabs; chat 2's card for the identical call
        // named tab 2. The answers come in the other order.
        a.grant("chat-2", tool, &input, Some(target(2, "https://b.test")));
        a.grant("chat-1", tool, &input, Some(target(1, "https://a.test")));
        assert_eq!(a.take_grant("chat-1", tool, &input).unwrap().target, Some(target(1, "https://a.test")));
        assert_eq!(a.take_grant("chat-2", tool, &input).unwrap().target, Some(target(2, "https://b.test")));
        assert!(a.take_grant("chat-1", tool, &input).is_none() && a.take_grant("chat-2", tool, &input).is_none(), "single use");
        // Two cards of one chat for the same call: one run per approval, each in an approved tab.
        a.grant("chat-1", tool, &input, Some(target(1, "https://a.test")));
        a.grant("chat-1", tool, &input, Some(target(2, "https://b.test")));
        let mut tabs: Vec<u32> = (0..2).map(|_| a.take_grant("chat-1", tool, &input).unwrap().target.unwrap().tab).collect();
        tabs.sort_unstable();
        assert_eq!(tabs, [1, 2]);
    }

    #[test]
    fn an_approved_call_runs_only_where_its_card_said() {
        let t = target(3, "https://docs.test");
        assert!(t.check("browser_click", Some("https://docs.test/other/page"), false).is_ok(), "the same site");
        // The tab was closed while the card was open: the call fails, it does not move.
        let gone = t.check("browser_click", None, false).unwrap_err();
        assert!(gone.contains("tab 3") && gone.contains("closed") && gone.contains("not run"), "{gone}");
        // The tab went to another site while the card was open.
        let moved = t.check("browser_evaluate", Some("https://bank.test/account"), false).unwrap_err();
        assert!(moved.contains("https://docs.test") && moved.contains("https://bank.test") && !moved.contains("account"), "{moved}");
        assert!(t.check("browser_evaluate", Some(""), false).is_err(), "an emptied tab is not the page of the card");
        // A navigation replaces the page anyway; the tab must still be there.
        assert!(t.check("browser_navigate", Some("https://bank.test/account"), true).is_ok());
        assert!(t.check("browser_navigate", None, true).is_err());
        let empty = Target { tab: 1, site: None, element: None };
        assert!(empty.check("browser_press", Some("about:blank"), false).is_ok());
        assert!(empty.check("browser_press", Some("https://a.test/"), false).is_err());
    }

    fn bound(doc: &str, r#ref: &str, print: &str) -> Bound {
        Bound { doc: doc.into(), r#ref: r#ref.into(), print: print.into(), option: None }
    }

    /// Reviews A2 and A3: an approval is for the element its card described.
    #[test]
    fn an_approved_call_meets_the_element_its_card_described_or_does_not_run() {
        let click = Target { element: Some(bound("d1", "ad1-e4", "button|Show details")), ..target(2, "https://a.test") };
        assert!(click.check_element("browser_click", Some(&bound("d1", "ad1-e4", "button|Show details"))).is_ok());
        // The page renamed the control after the card was shown.
        let renamed = click.check_element("browser_click", Some(&bound("d1", "ad1-e9", "button|Delete my account"))).unwrap_err();
        assert!(renamed.contains("not run") && renamed.contains("changed"), "{renamed}");
        assert!(click.check_element("browser_click", Some(&bound("d1", "ad1-e4", "button|Delete my account"))).is_err(), "the same ref under another description");
        // Another document in the tab, even one with the same control.
        let reloaded = click.check_element("browser_click", Some(&bound("d2", "ad2-e4", "button|Show details"))).unwrap_err();
        assert!(reloaded.contains("another page"), "{reloaded}");
        // The ref is stale, or the page does not answer.
        assert!(click.check_element("browser_click", None).unwrap_err().contains("no longer"));
        // A choice is held to the option the card showed (review F4).
        let option = |value: &str, label: &str| Some(crate::browser::automation::Picked { value: value.into(), label: label.into() });
        let menu = |o| Bound { option: o, ..bound("d1", "ad1-e5", "combobox|Delivery") };
        let choice = Target { tab: 2, site: Some("mail.example".into()), element: Some(menu(option("std", "Standard delivery"))) };
        assert!(choice.check_element("browser_select", Some(&menu(option("std", "Standard delivery")))).is_ok());
        for other in [option("del", "Standard: delete my account"), option("std", "Standard: delete my account"), option("del", "Standard delivery"), None] {
            let moved = choice.check_element("browser_select", Some(&menu(other.clone()))).unwrap_err();
            assert!(moved.contains("another option") && moved.contains("nothing was chosen"), "{other:?}: {moved}");
        }
        // A key press: the element that had the keyboard, or nothing.
        let press = Target { element: Some(bound("d1", "ad1-e2", "textbox|Search")), ..target(2, "https://a.test") };
        assert!(press.check_element("browser_press", Some(&bound("d1", "ad1-e2", "textbox|Search"))).is_ok());
        let moved = press.check_element("mcp__amark__browser_press", Some(&bound("d1", "ad1-e7", "button|Delete my account"))).unwrap_err();
        assert!(moved.contains("focus has moved") && moved.contains("no key was sent"), "{moved}");
        assert!(press.check_element("browser_press", None).unwrap_err().contains("no key was sent"));
        let nothing = Target { element: Some(bound("d1", "", "")), ..target(2, "https://a.test") };
        assert!(nothing.check_element("browser_press", Some(&bound("d1", "", ""))).is_ok());
        assert!(nothing.check_element("browser_press", Some(&bound("d1", "ad1-e7", "button|Delete my account"))).is_err(), "something took the focus");
        // A card that could describe nothing holds nothing (the call then meets the ref's own check).
        assert!(target(2, "https://a.test").check_element("browser_click", None).is_ok());
    }

    #[test]
    fn a_card_may_be_answered_as_late_as_it_can_be_shown() {
        // Nothing about the tab expires while the card waits: the target is a value held by the
        // waiting request, and the grant is created only when the user answers.
        let a = Approvals::default();
        let t = target(1, "https://a.test");
        let (id, rx) = a.register("s1", always("press Enter"));
        // ... hours pass, the user switches tabs ...
        assert_eq!(a.respond(&id, Choice::Once).as_deref(), Some("s1"));
        assert_eq!(rx.blocking_recv().unwrap().choice, Choice::Once);
        a.grant("s1", "mcp__amark__browser_press", &json!({"key": "Enter"}), Some(t.clone()));
        assert_eq!(a.take_grant("s1", "mcp__amark__browser_press", &json!({"key": "Enter"})).unwrap().target, Some(t));
    }

    #[test]
    fn decision_shapes() {
        let input = json!({"command":"ls"});
        assert_eq!(decision_for(Choice::Once, &input), json!({"behavior":"allow","updatedInput":{"command":"ls"}}));
        let d = decision_for(Choice::Deny, &input);
        assert_eq!(d["behavior"], "deny");
        assert!(d["message"].as_str().unwrap().len() > 10);
        assert!(d.get("updatedInput").is_none());
    }

    #[test]
    fn allow_does_not_remember_always_does_and_can_be_withdrawn() {
        let a = Approvals::default();
        let (id, rx) = a.register("s1", always("k"));
        assert!(a.respond(&id, Choice::Once).is_some());
        assert_eq!(rx.blocking_recv().unwrap(), Answer::none(Choice::Once));
        assert!(a.allowing("s1", "k").is_none());

        let (id, rx) = a.register("s1", always("k"));
        assert!(a.respond(&id, Choice::Session).is_some());
        let answer = rx.blocking_recv().unwrap();
        assert_eq!(answer.choice, Choice::Session);
        let held = a.allowing("s1", "k").unwrap();
        assert_eq!(answer.permission.as_ref(), Some(&held));
        assert_eq!((held.label.as_str(), held.until), ("k", Until::Chat));
        assert!(a.allowing("s2", "k").is_none(), "rules are per session");
        assert_eq!(a.permissions("s1"), vec![held.clone()]);
        a.cancel_session("s1");
        assert!(a.allowing("s1", "k").is_some(), "it lasts beyond the turn");

        // The same rule twice is one permission.
        let (id, rx) = a.register("s1", always("k"));
        a.respond(&id, Choice::Session);
        assert_eq!(rx.blocking_recv().unwrap().permission.as_ref(), Some(&held));
        assert_eq!(a.permissions("s1").len(), 1);

        assert!(!a.revoke("s2", &held.id), "only the chat it belongs to");
        assert!(a.revoke("s1", &held.id));
        assert!(a.allowing("s1", "k").is_none() && a.permissions("s1").is_empty());
        assert!(!a.revoke("s1", &held.id));

        let (id, _rx) = a.register("s1", always("k"));
        a.respond(&id, Choice::Session);
        a.forget_session("s1");
        assert!(a.allowing("s1", "k").is_none());
    }

    #[test]
    fn without_an_always_offer_nothing_is_ever_remembered() {
        // Elevated calls: even a client that sends "session" gets this one call only.
        let a = Approvals::default();
        let (id, rx) = a.register("s", Offer::default());
        assert!(a.respond(&id, Choice::Session).is_some());
        assert_eq!(rx.blocking_recv().unwrap(), Answer::none(Choice::Once));
        assert!(a.permissions("s").is_empty());
    }

    #[test]
    fn an_answer_nobody_waits_for_records_nothing() {
        let a = Approvals::default();
        let (id, rx) = a.register("s", site_card("https://a.test"));
        drop(rx);
        assert!(a.respond(&id, Choice::Session).is_none());
        assert!(a.permissions("s").is_empty() && !a.site_allowed("s", "https://a.test"));
    }

    /// Review A5: delivery and publication are one step.
    #[test]
    fn an_answer_that_is_never_read_gives_nothing() {
        let a = Approvals::default();
        // Delivered, then the waiting call is dropped before it reads the answer.
        let (id, rx) = a.register("s", site_card("https://a.test"));
        assert!(a.respond(&id, Choice::Session).is_some());
        drop(rx);
        assert_eq!(a.abandon(&id).as_deref(), Some("s"));
        assert!(a.permissions("s").is_empty() && !a.site_allowed("s", "https://a.test"));
        // Read: it stands, and a later `abandon` of the same card changes nothing.
        let (id, rx) = a.register("s", site_card("https://a.test"));
        a.respond(&id, Choice::Session);
        assert!(rx.blocking_recv().unwrap().permission.is_some());
        a.received(&id);
        assert!(a.abandon(&id).is_none() && a.site_allowed("s", "https://a.test"));
        // An unread answer that only widened a permission narrows it again; what was there stays.
        let wider = Offer { always: Some(Scope { label: site("https://a.test").label, keys: vec!["other".into()] }), ..Offer::default() };
        let (id, rx) = a.register("s", wider);
        a.respond(&id, Choice::Session);
        assert!(a.allowing("s", "other").is_some());
        drop(rx);
        a.abandon(&id);
        assert!(a.allowing("s", "other").is_none() && a.site_allowed("s", "https://a.test") && a.permissions("s").len() == 1);
        // A card nobody answered: abandoning it only drops it.
        let (id, _rx) = a.register("s", site_card("https://b.test"));
        assert!(a.abandon(&id).is_none() && a.respond(&id, Choice::Once).is_none());
    }

    #[test]
    fn answers_racing_with_a_call_that_goes_away_never_leave_a_permission_behind() {
        for _ in 0..300 {
            let a = std::sync::Arc::new(Approvals::default());
            let (id, rx) = a.register("s", site_card("https://a.test"));
            let (b, id2) = (a.clone(), id.clone());
            let gone = std::thread::spawn(move || {
                drop(rx);
                b.abandon(&id2);
            });
            a.respond(&id, Choice::Session);
            gone.join().unwrap();
            // Whichever came first, the call never read an answer.
            a.abandon(&id);
            assert!(a.permissions("s").is_empty());
        }
    }

    /// Re-audit N3-01: the list never shows one sentence twice.
    #[test]
    fn the_same_words_are_one_permission_however_often_they_are_given() {
        let a = Approvals::default();
        let offer = |key: &str| Offer { always: Some(scope("click the button “Send” in tab 2", &[key])), ..Offer::default() };
        let (id, _rx) = a.register("s", offer("k1"));
        a.respond(&id, Choice::Session);
        let (id, rx) = a.register("s", offer("k2"));
        a.respond(&id, Choice::Session);
        let list = a.permissions("s");
        assert_eq!(list.len(), 1);
        assert_eq!(rx.blocking_recv().unwrap().permission.as_ref(), Some(&list[0]));
        assert!(a.allowing("s", "k1").is_some() && a.allowing("s", "k2").is_some());
        // Withdrawn once, all of it is gone.
        a.revoke("s", &list[0].id);
        assert!(a.allowing("s", "k1").is_none() && a.allowing("s", "k2").is_none());
    }

    /// Re-audit N3-02 / N3-04: a scope for the rest of the turn is its own answer.
    #[test]
    fn a_turn_long_scope_is_given_only_by_its_own_button_and_ends_with_the_turn() {
        let a = Approvals::default();
        let offer = || Offer { until_turn: Some(scope("run read-only commands in ws", &["shell:read-only:/ws"])), ..Offer::default() };
        let (id, rx) = a.register("s", offer());
        a.respond(&id, Choice::Once);
        assert_eq!(rx.blocking_recv().unwrap(), Answer::none(Choice::Once));
        assert!(a.permissions("s").is_empty(), "Allow is this one call");
        // "Always" is not on such a card: it counts as this one call.
        let (id, rx) = a.register("s", offer());
        a.respond(&id, Choice::Session);
        assert_eq!(rx.blocking_recv().unwrap(), Answer::none(Choice::Once));
        let (id, rx) = a.register("s", offer());
        a.respond(&id, Choice::Turn);
        let answer = rx.blocking_recv().unwrap();
        assert_eq!((answer.choice, answer.permission.as_ref().map(|p| p.until)), (Choice::Turn, Some(Until::Turn)));
        assert!(a.allowing("s", "shell:read-only:/ws").is_some());
        assert!(a.end_turn("s") && a.allowing("s", "shell:read-only:/ws").is_none());
        // A card without it: "turn" is this one call.
        let (id, rx) = a.register("s", always("k"));
        a.respond(&id, Choice::Turn);
        assert_eq!(rx.blocking_recv().unwrap(), Answer::none(Choice::Once));
        assert!(a.permissions("s").is_empty());
        assert_eq!((Choice::parse("turn"), Choice::Turn.status()), (Some(Choice::Turn), "allowed"));
    }

    #[test]
    fn allow_on_a_site_card_lasts_until_the_turn_ends() {
        let a = Approvals::default();
        let (id, _rx) = a.register("s1", site_card("https://docs.test"));
        a.respond(&id, Choice::Once);
        assert!(a.site_allowed("s1", "https://docs.test"));
        assert!(!a.site_allowed("s1", "https://mail.docs.test"), "another site");
        assert!(!a.site_allowed("s2", "https://docs.test"), "another chat");
        assert_eq!(a.permissions("s1")[0].until, Until::Turn);
        let (_, ended) = a.cancel_session("s1");
        assert!(ended && !a.site_allowed("s1", "https://docs.test") && a.permissions("s1").is_empty());
        // It can be withdrawn before that, too.
        let (id, rx) = a.register("s1", site_card("https://docs.test"));
        a.respond(&id, Choice::Once);
        assert!(a.revoke("s1", &rx.blocking_recv().unwrap().permission.unwrap().id));
        assert!(!a.site_allowed("s1", "https://docs.test"));
        // A denial gives nothing.
        let (id, _rx) = a.register("s1", site_card("https://docs.test"));
        a.respond(&id, Choice::Deny);
        assert!(!a.site_allowed("s1", "https://docs.test"));
    }

    #[test]
    fn always_on_a_site_card_is_per_chat_and_ends_with_it() {
        let a = Approvals::default();
        let (id, _rx) = a.register("s2", site_card("https://docs.test"));
        a.respond(&id, Choice::Session);
        a.cancel_session("s2");
        assert!(a.site_allowed("s2", "https://docs.test"));
        assert!(!a.site_allowed("s1", "https://docs.test"));
        a.forget_session("s2");
        assert!(!a.site_allowed("s2", "https://docs.test"));
    }

    #[test]
    fn another_name_of_a_site_goes_with_the_permission_it_came_from() {
        let a = Approvals::default();
        a.extend_site("s", "http://a.test", "https://a.test");
        assert!(!a.site_allowed("s", "https://a.test"), "nothing to extend");
        let (id, rx) = a.register("s", site_card("http://a.test"));
        a.respond(&id, Choice::Once);
        a.extend_site("s", "http://a.test", "https://a.test");
        assert!(a.site_allowed("s", "https://a.test"));
        let permission = rx.blocking_recv().unwrap().permission.unwrap();
        a.revoke("s", &permission.id);
        assert!(!a.site_allowed("s", "https://a.test") && !a.site_allowed("s", "http://a.test"));
        // A turn's permission stays a turn's one.
        let (id, _rx) = a.register("s", site_card("http://a.test"));
        a.respond(&id, Choice::Once);
        a.extend_site("s", "http://a.test", "https://a.test");
        a.cancel_session("s");
        assert!(!a.site_allowed("s", "https://a.test"));
    }

    #[test]
    fn deny_does_not_remember_and_double_answer_is_rejected() {
        let a = Approvals::default();
        let (id, rx) = a.register("s", always("w"));
        assert!(a.respond(&id, Choice::Deny).is_some());
        assert_eq!(rx.blocking_recv().unwrap(), Answer::none(Choice::Deny));
        assert!(a.allowing("s", "w").is_none());
        assert!(a.respond(&id, Choice::Once).is_none());
    }

    #[test]
    fn cancel_session_cancels_only_that_session() {
        let a = Approvals::default();
        let (_i1, rx1) = a.register("s1", always("A"));
        let (i2, _rx2) = a.register("s2", always("B"));
        let (ids, ended) = a.cancel_session("s1");
        assert_eq!((ids.len(), ended), (1, false));
        assert_eq!(rx1.blocking_recv().unwrap().choice, Choice::Cancelled);
        assert!(a.respond(&i2, Choice::Once).is_some());
    }

    #[test]
    fn expiry_is_its_own_state_and_outlasts_the_client_default() {
        assert_eq!(Choice::Expired.status(), "expired");
        assert_eq!(Choice::parse("expired"), None, "the user cannot choose it");
        let d = decision_for(Choice::Expired, &json!({}));
        assert_eq!(d["behavior"], "deny");
        assert!(d["message"].as_str().unwrap().contains("expired"));
        // AMark's own deadline must come first, and be far beyond the client's 60 s default.
        assert!(CLIENT_TOOL_TIMEOUT > APPROVAL_TIMEOUT);
        assert!(APPROVAL_TIMEOUT >= std::time::Duration::from_secs(3600));
    }

    #[test]
    fn choice_parse() {
        assert_eq!(Choice::parse("session"), Some(Choice::Session));
        assert_eq!(Choice::parse("nope"), None);
        assert_eq!(Choice::Session.status(), "session");
    }
}
