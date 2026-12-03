//! Runs one long-lived agent process per chat session (through its `provider`) and folds the
//! events it reports into display items.

use super::approvals::{self, Answer, Approvals, Bound, Choice, Offer, Permission, Scope};
use crate::sync::LockExt;
use super::cards::{self, Card, CardElement, CardTab};
use super::guard_check;
use super::host::Host;
use super::items::{Attachment, Call, Change, Item, ImageRef, Reducer, UsedPermission};
use super::message::{self, Image};
use super::parser::Parsed;
use super::provider::child::{self, kill_group, ProcessHandle};
use super::provider::{Connection, ConsentPath, McpAccess, Provider, ProviderId, Providers, SpawnRequest, UserMessage};
use super::store;
use super::turn::{self, Machine, Phase};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::mcp::auth::Principal;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::watch;

/// A user message ready to be sent.
pub struct Outgoing {
    pub text: String,
    pub images: Vec<OutImage>,
    pub attachments: Vec<Attachment>,
}

pub struct OutImage {
    pub image: Image,
    /// The stored copy, when the message is sent again (a retry).
    pub id: Option<String>,
}

fn approval_timeout() -> Duration {
    // Debug builds: shorten the wait to look at the expired state.
    #[cfg(debug_assertions)]
    if let Some(s) = std::env::var("AMARK_APPROVAL_TIMEOUT_SECS").ok().and_then(|v| v.parse().ok()) {
        return Duration::from_secs(s);
    }
    approvals::APPROVAL_TIMEOUT
}

struct Proc {
    pid: u32,
    generation: u64,
    model: Option<String>,
    /// The program it runs.
    bin: std::path::PathBuf,
    conn: Arc<dyn Connection>,
    exited: watch::Receiver<bool>,
}

struct Rt {
    reducer: Reducer,
    proc: Option<Proc>,
    /// Turn / generation state machine (see `turn.rs`): every transition goes through it.
    m: Machine,
    stderr_tail: String,
    /// The model the running process says it uses.
    model: Option<String>,
    /// Why the turn being started or running cannot go on.
    ended: Option<Ended>,
}

/// Why a turn cannot go on, said once in place of whatever error then ends it (the agent's own
/// words, the exit, a start that failed), whichever of those comes first. The same words for
/// every agent: the agent lost the conversation it was asked to continue
/// (`provider::CONVERSATION_LOST`), or sent a message too large to read (`child::TOO_LARGE`).
struct Ended {
    turn: u64,
    text: &'static str,
    said: bool,
}

/// What ends `turn` says instead of its own error: `None` when nothing ended it early,
/// `Some(None)` once that was said.
fn take_ended(rt: &mut Rt, turn: u64) -> Option<Option<&'static str>> {
    let e = rt.ended.as_mut().filter(|e| e.turn == turn)?;
    Some((!std::mem::replace(&mut e.said, true)).then_some(e.text))
}

fn used(p: Permission) -> UsedPermission {
    UsedPermission { id: p.id, label: p.label, withdrawn: false }
}

/// A site read, live or captured: "Allow" until the turn ends, "Always" for the chat.
fn site_offer(site: &str, turn_running: bool) -> Offer {
    let scope = Scope { label: cards::read_label(site), keys: vec![crate::mcp::policy::site_rule(site)] };
    Offer { turn: turn_running.then(|| scope.clone()), always: Some(scope), until_turn: None }
}

/// What an approval is bound to on the page: the element, and everything a card says about it.
pub fn bound_of(e: &crate::browser::automation::Identified) -> Bound {
    Bound { doc: e.doc.clone(), r#ref: e.r#ref.clone(), print: json!([e.role, e.kind, e.name, e.text, e.href]).to_string(), option: e.option.clone() }
}

/// What the page says a click, typing, a choice or a key press goes to: for the card, and for
/// the approval to be bound to. `page`: the address of the tab's page.
async fn card_element(host: &Host, tool_name: &str, input: &Value, tab: u32, page: &str) -> Option<(CardElement, Option<Bound>)> {
    use crate::browser::automation::Identity;
    let r#ref = match tool_name.strip_prefix("mcp__amark__")? {
        "browser_click" | "browser_type" | "browser_select" => Some(input.get("ref").and_then(Value::as_str)?),
        "browser_press" => None,
        _ => return None,
    };
    let state = |state: &str| CardElement { state: state.into(), ..Default::default() };
    // A choice in a menu is asked about as the option its words lead to now (review F4).
    let choice = input.get("value").and_then(Value::as_str).filter(|_| tool_name.ends_with("browser_select"));
    Some(match host.identify(tab, r#ref, choice).await {
        Identity::Found(e) => (CardElement::found(&e.role, &e.name, &e.kind, &e.text, &e.href, page).choosing(e.option.as_ref()), Some(bound_of(&e))),
        Identity::Gone => (state("gone"), None),
        Identity::Unknown => (state("unknown"), None),
    })
}

/// Has the user enabled git in AMark for the repository whose top folder `cwd` is? A folder
/// inside a trusted repository is not it: git there reads the whole repository (review F4).
fn git_enabled(host: &Host, cwd: &std::path::Path) -> bool {
    // With these set (the agent's process inherits them), git does not look at the folder at all.
    let elsewhere = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].iter().any(|v| std::env::var_os(v).is_some());
    !elsewhere && super::shell::repository_top(cwd) && std::fs::canonicalize(cwd).is_ok_and(|root| crate::git::is_trusted(&host.db().conn(), &root.display().to_string()))
}

/// What the label beside a marked element says the agent wants to do, as one of the script's own
/// words (`agent.js`): nothing of the call itself is written into the page.
fn wanted_action(tool_name: &str) -> &'static str {
    match tool_name.strip_prefix("mcp__amark__") {
        Some("browser_click") => "click",
        Some("browser_type") => "type",
        Some("browser_select") => "select",
        Some("browser_press") => "press",
        _ => "use",
    }
}

/// The outline around the element a waiting card is about, and the label beside it; they go when
/// the card is answered or the wait is dropped.
struct Outline {
    host: Host,
    tab: u32,
    id: String,
}

impl Outline {
    async fn start(host: &Host, tab: u32, r#ref: &str, action: &str) -> Option<Outline> {
        let id = uuid::Uuid::new_v4().to_string();
        host.mark(tab, r#ref, &id, action).await.then(|| Outline { host: host.clone(), tab, id })
    }
}

impl Drop for Outline {
    fn drop(&mut self) {
        let (host, tab, id) = (self.host.clone(), self.tab, std::mem::take(&mut self.id));
        tauri::async_runtime::spawn(async move { host.unmark(tab, &id).await });
    }
}

#[derive(Default)]
pub struct AgentManager {
    inner: Mutex<HashMap<String, Rt>>,
    pub approvals: Approvals,
    pub providers: Providers,
}

fn db(host: &Host) -> &Db {
    host.db()
}

fn keep_tail(s: &mut String, add: &str) {
    s.push_str(add);
    s.push('\n');
    if s.len() > 4000 {
        let mut cut = s.len() - 4000;
        while !s.is_char_boundary(cut) {
            cut += 1;
        }
        *s = s[cut..].to_owned();
    }
}

impl AgentManager {
    pub fn new() -> Arc<Self> {
        child::purge_stale_config_dirs();
        // Copies of approval records that an earlier run made for its chats.
        crate::guard::store::Store::sweep_views(false);
        Arc::new(Self::default())
    }

    /// With other providers than the app offers (the parity suite).
    #[cfg(test)]
    pub fn with_providers(providers: Providers) -> Arc<Self> {
        Arc::new(Self { providers, ..Self::default() })
    }

    /// How long a card of this chat waits: AMark's limit, or less where the chat's agent gives up
    /// sooner (`Provider::card_wait`).
    fn card_wait(&self, host: &Host, session_id: &str) -> Duration {
        let agent = store::session_get(db(host), session_id).ok().flatten().and_then(|r| r.provider).and_then(|p| self.providers.get(p));
        let limit = approval_timeout();
        agent.and_then(|a| a.card_wait()).map_or(limit, |w| w.min(limit))
    }

    /// The provider a chat talks to.
    fn provider_of(&self, row: &store::SessionRow) -> AppResult<Arc<dyn Provider>> {
        row.provider.and_then(|p| self.providers.get(p)).ok_or_else(|| AppError::Other("This chat belongs to an agent this version of AMark cannot run. Start a new chat.".into()))
    }

    /// The name of the chat's agent when it is not Claude, whose name the window uses by itself.
    pub fn other_agent_name(&self, host: &Host, session_id: &str) -> Option<&'static str> {
        let provider = store::session_get(db(host), session_id).ok().flatten()?.provider?;
        (provider != ProviderId::Claude).then(|| self.providers.get(provider).map(|p| p.descriptor().name)).flatten()
    }

    /// The running process of a chat, for what the MCP server tells it.
    pub fn connection(&self, session_id: &str) -> Option<Arc<dyn Connection>> {
        self.with_existing(session_id, |rt| rt.proc.as_ref().map(|p| p.conn.clone())).flatten()
    }

    /// Who asks the user about AMark's tools in this chat.
    pub fn consent_path(&self, host: &Host, session_id: &str) -> ConsentPath {
        store::session_get(db(host), session_id).ok().flatten().map(|r| r.consent_path).unwrap_or_default()
    }

    // ---- events / persistence ----

    fn emit_changes(&self, host: &Host, session_id: &str, changes: Vec<Change>) {
        for c in changes {
            match c {
                Change::Upsert(item) => {
                    if !item.streaming {
                        let _ = store::item_upsert(db(host), session_id, &item);
                    }
                    host.emit("agent://item", json!({"sessionId": session_id, "item": item}));
                }
                Change::Delta { item_id, text } => {
                    host.emit("agent://delta", json!({"sessionId": session_id, "itemId": item_id, "text": text}));
                }
            }
        }
    }

    fn emit_status(&self, host: &Host, session_id: &str, phase: Phase) {
        host.emit("agent://status", json!({"sessionId": session_id, "status": phase.as_str()}));
        if phase == Phase::Idle {
            host.turn_ended(session_id);
        }
    }

    fn emit_session(&self, host: &Host, session_id: &str) {
        if let Ok(Some(row)) = store::session_get(db(host), session_id) {
            host.emit("agent://session", json!(row));
        }
    }

    fn emit_permissions(&self, host: &Host, session_id: &str) {
        host.emit("agent://permissions", json!({"sessionId": session_id, "permissions": self.approvals.permissions(session_id)}));
    }

    /// The user withdrew a permission of the chat.
    pub fn revoke_permission(&self, host: &Host, session_id: &str, permission_id: &str) -> bool {
        if !self.approvals.revoke(session_id, permission_id) {
            return false;
        }
        self.mutate(host, session_id, |r| r.withdraw(permission_id));
        self.emit_permissions(host, session_id);
        true
    }

    /// A call reads a page of `site` without a card because of an earlier permission: say so on its row.
    pub fn note_read(&self, host: &Host, session_id: &str, call: &Call, tool_name: &str, input: &Value, site: &str) {
        if let Some(p) = self.approvals.allowing(session_id, &crate::mcp::policy::site_rule(site)) {
            self.mutate(host, session_id, |r| r.mark_allowed(call, tool_name, input, used(p)));
        }
    }

    /// Names the turn a chat is on: the chat and the user message that started it. Edits and
    /// proposals of one turn carry the same name, so the margin can relate them across files.
    pub fn turn_name(&self, host: &Host, session_id: &str) -> Option<String> {
        let seq = self.with_rt(host, session_id, |rt| rt.reducer.items.iter().rev().find(|i| i.kind == super::items::ItemKind::User).map(|i| i.id)).ok()??;
        Some(format!("{session_id}:{seq}"))
    }

    /// Is the agent working on a turn nobody asked to stop?
    fn turn_running(&self, session_id: &str) -> bool {
        self.with_existing(session_id, |rt| rt.m.phase() == Phase::Running && !rt.m.was_interrupted()).unwrap_or(false)
    }

    /// Runs `f` on the session runtime, loading it from the database on first use.
    fn with_rt<R>(&self, host: &Host, session_id: &str, f: impl FnOnce(&mut Rt) -> R) -> AppResult<R> {
        let mut map = self.inner.lock_safe();
        if !map.contains_key(session_id) {
            let items = store::items_list(db(host), session_id)?;
            map.insert(session_id.to_owned(), Rt { reducer: Reducer::new(items), proc: None, m: Machine::default(), stderr_tail: String::new(), model: None, ended: None });
        }
        Ok(f(map.get_mut(session_id).unwrap()))
    }

    /// Like `with_rt` but never creates the runtime: late events of a deleted chat must not revive it.
    fn with_existing<R>(&self, session_id: &str, f: impl FnOnce(&mut Rt) -> R) -> Option<R> {
        self.inner.lock_safe().get_mut(session_id).map(f)
    }

    fn mutate(&self, host: &Host, session_id: &str, f: impl FnOnce(&mut Reducer) -> Vec<Change>) {
        let changes = self.with_rt(host, session_id, |rt| f(&mut rt.reducer)).unwrap_or_default();
        self.emit_changes(host, session_id, changes);
    }

    pub fn items(&self, host: &Host, session_id: &str) -> AppResult<Vec<Item>> {
        self.with_rt(host, session_id, |rt| rt.reducer.items.clone())
    }

    pub fn statuses(&self) -> HashMap<String, &'static str> {
        self.inner.lock_safe().iter().map(|(k, v)| (k.clone(), v.m.phase().as_str())).collect()
    }

    pub fn has_session(&self, session_id: &str) -> bool {
        self.inner.lock_safe().contains_key(session_id)
    }

    // ---- sessions ----

    pub fn create_session(&self, host: &Host, provider: ProviderId, cwd: Option<String>, model: Option<String>) -> AppResult<store::SessionRow> {
        let agent = self.providers.get(provider).ok_or_else(|| AppError::Invalid(format!("AMark cannot run {} yet", provider.as_str())))?;
        let cwd = cwd.filter(|c| std::path::Path::new(c).is_dir()).unwrap_or_else(|| crate::tools::home_dir().display().to_string());
        store::session_create_for(db(host), provider, agent.consent_path(), &cwd, model.as_deref())
    }

    pub async fn delete_session(&self, host: &Host, session_id: &str) -> AppResult<()> {
        self.stop_process(host, session_id).await;
        self.inner.lock_safe().remove(session_id);
        self.approvals.forget_session(session_id);
        crate::guard::store::Store::close_view(session_id);
        store::session_delete(db(host), session_id)
    }

    /// Renames a chat. An empty title goes back to the automatic one.
    pub fn rename_session(&self, host: &Host, session_id: &str, title: &str) -> AppResult<()> {
        store::session_get(db(host), session_id)?.ok_or_else(|| AppError::NotFound(format!("chat session {session_id}")))?;
        let mut title: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
        if title.is_empty() {
            title = self
                .items(host, session_id)?
                .iter()
                .find(|i| i.kind == super::items::ItemKind::User)
                .map(|i| message::auto_title(i.text.as_deref().unwrap_or(""), i.images.len(), &i.attachments))
                .unwrap_or_default();
        }
        store::session_rename(db(host), session_id, &title)?;
        self.emit_session(host, session_id);
        Ok(())
    }

    // ---- sending ----

    /// Sends the last user message of the chat again (after an error or a stopped turn).
    pub async fn retry(self: &Arc<Self>, host: &Host, session_id: &str, model: Option<String>) -> AppResult<()> {
        let last = self
            .with_rt(host, session_id, |rt| rt.reducer.last_user().cloned())?
            .ok_or_else(|| AppError::Invalid("there is no message to send again".into()))?;
        let mut images = Vec::new();
        for r in &last.images {
            let (_, bytes) = store::image_get(db(host), session_id, &r.id)?.ok_or_else(|| AppError::NotFound("an image of that message".into()))?;
            let mime = message::sniff(&bytes).ok_or_else(|| AppError::Invalid("a stored image is damaged".into()))?;
            images.push(OutImage { image: Image { mime, bytes, name: r.name.clone() }, id: Some(r.id.clone()) });
        }
        let out = Outgoing { text: last.text.unwrap_or_default(), images, attachments: last.attachments };
        self.send(host, session_id, out, model).await
    }

    /// Claims the turn atomically (Idle -> Starting) before anything is awaited, so two sends can
    /// never both start; the claim is released again if starting fails. An `Err` means nothing was
    /// recorded; once the message is in the transcript, failures are shown there (with Retry).
    pub async fn send(self: &Arc<Self>, host: &Host, session_id: &str, out: Outgoing, model: Option<String>) -> AppResult<()> {
        let row = store::session_get(db(host), session_id)?.ok_or_else(|| AppError::NotFound(format!("chat session {session_id}")))?;
        let claimed = self.with_rt(host, session_id, |rt| {
            let t = rt.m.try_claim();
            if t.is_ok() {
                rt.stderr_tail.clear();
                rt.ended = None;
            }
            t
        })?;
        let Ok(turn) = claimed else {
            return Err(AppError::Invalid("the agent is still working on the previous message".into()));
        };
        // What another program recorded since (`amark init` in a terminal) reaches the chat's
        // copy of the approval records with the next message.
        crate::guard::store::Store::refresh_view(session_id);
        // Nothing allowed for an earlier turn reaches into this one.
        if self.approvals.end_turn(session_id) {
            self.emit_permissions(host, session_id);
        }
        self.emit_status(host, session_id, Phase::Starting);
        let message = match self.record_user(host, &row, out) {
            Ok(m) => m,
            Err(e) => {
                if self.with_existing(session_id, |rt| rt.m.release(turn)).unwrap_or(false) {
                    self.emit_status(host, session_id, Phase::Idle);
                }
                return Err(e);
            }
        };
        if let Err(e) = self.start_turn(host, &row, turn, message, model).await {
            // Report the phase even when the turn was already released (a failed stdin write).
            let state = self.with_existing(session_id, |rt| {
                rt.m.release(turn);
                (rt.m.phase(), take_ended(rt, turn))
            });
            match state.as_ref().and_then(|s| s.1) {
                Some(Some(text)) => self.mutate(host, session_id, |r| r.add_error(text)),
                Some(None) => {}
                None => self.mutate(host, session_id, |r| r.add_error(&e.to_string())),
            }
            if let Some((phase, _)) = state {
                self.emit_status(host, session_id, phase);
            }
        }
        Ok(())
    }

    /// Stores the images, adds the message to the transcript, names a new chat after it and returns
    /// the message to send.
    fn record_user(&self, host: &Host, row: &store::SessionRow, out: Outgoing) -> AppResult<UserMessage> {
        let session_id = row.id.as_str();
        let mut refs = Vec::new();
        for o in &out.images {
            let id = match &o.id {
                Some(id) => id.clone(),
                None => store::image_insert(db(host), session_id, o.image.mime, &o.image.bytes)?,
            };
            refs.push(ImageRef { id, mime: o.image.mime.to_owned(), name: o.image.name.clone(), bytes: o.image.bytes.len() as u64 });
        }
        let images: Vec<Image> = out.images.into_iter().map(|o| o.image).collect();
        if row.title.is_empty() {
            let title = message::auto_title(&out.text, images.len(), &out.attachments);
            if !title.is_empty() {
                let _ = store::session_set_title(db(host), session_id, &title);
                self.emit_session(host, session_id);
            }
        }
        self.mutate(host, session_id, |r| r.add_user_message(&out.text, refs, out.attachments.clone()));
        Ok(UserMessage { text: out.text, images, attachments: out.attachments })
    }

    async fn start_turn(self: &Arc<Self>, host: &Host, row: &store::SessionRow, turn: u64, message: UserMessage, model: Option<String>) -> AppResult<()> {
        let session_id = row.id.as_str();
        let wanted_model = turn::resolve_model(model.as_deref(), row.model.as_deref());
        if wanted_model != turn::resolve_model(None, row.model.as_deref()) {
            // Persist before restarting: a crash in between must not bring the old model back.
            store::session_set_model(db(host), session_id, wanted_model.as_deref())?;
            self.emit_session(host, session_id);
        }
        // The model and the program are fixed per process: restart (with --resume) when either
        // changed (another program chosen in Settings > Tools since, the same for every agent).
        // A program that is gone keeps the running process: it still works.
        let wanted_bin = self.provider_of(row).ok().and_then(|p| p.locate().ok());
        let restart = self.with_rt(host, session_id, |rt| rt.proc.as_ref().is_some_and(|p| p.model != wanted_model || wanted_bin.as_ref().is_some_and(|b| *b != p.bin)))?;
        if restart {
            self.stop_process(host, session_id).await;
        }
        let has_proc = self.with_rt(host, session_id, |rt| rt.proc.is_some())?;
        if !has_proc {
            // `row` may predate a resume id stored by the previous process: read it fresh.
            let fresh = store::session_get(db(host), session_id)?.unwrap_or_else(|| row.clone());
            self.spawn(host, &fresh, wanted_model.clone()).await?;
        }
        // Put into the agent's protocol outside the lock (images take a moment).
        let conn = self.with_rt(host, session_id, |rt| rt.proc.as_ref().map(|p| p.conn.clone()))?;
        let encoded = conn.map(|c| c.encode(&message));
        enum Out {
            Sent,
            Stopped,
            NoProc,
            Ended,
        }
        // Running is set BEFORE the message is written, in the same critical section: a fast result
        // from the process can then only move Running -> Idle, never be overwritten afterwards.
        let out = self.with_rt(host, session_id, |rt| {
            if rt.m.take_interrupt(turn) {
                rt.m.release(turn);
                return Out::Stopped;
            }
            // The process already said it cannot take this message (a conversation it lost).
            if rt.ended.as_ref().is_some_and(|e| e.turn == turn) {
                rt.m.release(turn);
                return Out::Ended;
            }
            if !rt.m.mark_running(turn) {
                return Out::NoProc;
            }
            match rt.proc.as_ref().zip(encoded).map(|(p, encoded)| p.conn.send(encoded)) {
                Some(true) => Out::Sent,
                _ => {
                    rt.m.release(turn);
                    Out::NoProc
                }
            }
        })?;
        match out {
            Out::Sent => {
                self.emit_status(host, session_id, Phase::Running);
                Ok(())
            }
            Out::Stopped => {
                self.mutate(host, session_id, |r| r.add_stopped());
                self.emit_status(host, session_id, Phase::Idle);
                Ok(())
            }
            Out::NoProc => Err(AppError::Other("The agent process is not running.".into())),
            // `send` says why.
            Out::Ended => Err(AppError::Other("The agent ended the turn before it started.".into())),
        }
    }

    /// Starts the chat's agent process through its provider.
    async fn spawn(self: &Arc<Self>, host: &Host, row: &store::SessionRow, model: Option<String>) -> AppResult<()> {
        let provider = self.provider_of(row)?;
        let bin = provider.locate()?;
        if !std::path::Path::new(&row.cwd).is_dir() {
            return Err(AppError::Other(format!("This chat's working folder no longer exists: {}. Start a new chat.", row.cwd)));
        }
        let url = host.mcp_url().ok_or_else(|| AppError::Other("the AMark tool server is not running".into()))?;
        // A token only this process knows; the server maps it to this chat session.
        let token = host.credentials().issue(Principal::Session(row.id.clone()));
        let link = SessionLink {
            manager: self.clone(),
            host: host.clone(),
            provider: provider.clone(),
            session_id: row.id.clone(),
            model: model.clone(),
            bin: bin.clone(),
            token: token.clone(),
            generation: Arc::new(OnceLock::new()),
        };
        // Closed to this agent: AMark's own data, the other agents' own folders (sign-in,
        // settings) and its own sign-in files. One list for every agent's own boundary.
        let homes = crate::private_data::agent_homes();
        if let Err(e) = crate::private_data::folder_open_to(provider.id(), std::path::Path::new(&row.cwd), &homes) {
            link.abandon();
            return Err(AppError::Other(e));
        }
        let mut private = crate::private_data::places();
        private.extend(crate::private_data::closed_to(provider.id(), &homes));
        let request = SpawnRequest {
            bin,
            cwd: std::path::PathBuf::from(&row.cwd),
            resume: row.claude_session_id.clone(),
            model,
            briefing: super::briefing::BRIEFING,
            mcp: McpAccess { url, token, timeout: approvals::CLIENT_TOOL_TIMEOUT },
            private,
            // The records of this chat's folder and project, and no others (review fixes M8, R3).
            check_store: crate::guard::store::Store::open_view(&row.id, &crate::guard::store::view_roots(std::path::Path::new(&row.cwd), &crate::tools::home_dir())).ok(),
        };
        match provider.spawn(request, link.clone()).await {
            Ok(()) if link.generation.get().is_some() => Ok(()),
            Ok(()) => {
                link.abandon();
                Err(AppError::Other(format!("{} did not start.", provider.descriptor().product)))
            }
            Err(e) => {
                link.abandon();
                Err(e)
            }
        }
    }

    /// One event of the current process of a chat.
    fn on_event(&self, host: &Host, session_id: &str, generation: u64, ev: Parsed) {
        // Output of a process that was replaced or stopped on purpose must not touch the session.
        if !self.with_existing(session_id, |rt| rt.m.is_current(generation)).unwrap_or(false) {
            return;
        }
        match &ev {
            Parsed::Init { session_id: resume_id, model } => {
                let _ = self.with_existing(session_id, |rt| rt.model = model.clone());
                if !resume_id.is_empty() {
                    let known = store::session_get(db(host), session_id).ok().flatten().and_then(|r| r.claude_session_id);
                    if known.as_deref() != Some(resume_id) {
                        let _ = store::session_set_claude_id(db(host), session_id, resume_id);
                    }
                }
            }
            Parsed::Result { cost_usd, usage, duration_ms, num_turns, is_error, .. } => {
                let model = self.with_existing(session_id, |rt| rt.model.clone()).flatten();
                let usage_json = json!({
                    "model": model,
                    "inputTokens": usage.input_tokens, "outputTokens": usage.output_tokens,
                    "cacheReadTokens": usage.cache_read_tokens, "cacheCreationTokens": usage.cache_creation_tokens,
                    "costUsd": cost_usd, "durationMs": duration_ms, "numTurns": num_turns, "isError": is_error,
                });
                let counted = usage.input_tokens + usage.output_tokens + usage.cache_read_tokens + usage.cache_creation_tokens > 0;
                let usage_json = usage_json.to_string();
                let _ = store::session_add_usage(db(host), session_id, *cost_usd, counted.then_some(usage_json.as_str()));
                self.emit_session(host, session_id);
            }
            _ => {}
        }
        let interrupted = self.with_existing(session_id, |rt| rt.m.was_interrupted()).unwrap_or(false);
        let is_result = matches!(ev, Parsed::Result { .. });
        let early = if is_result { self.with_existing(session_id, |rt| take_ended(rt, rt.m.turn())).flatten() } else { None };
        let ev = match ev {
            // A stopped turn ends with an error result; that is not an error to show.
            Parsed::Result { session_id: s, subtype, text, cost_usd, usage, duration_ms, num_turns, .. } if interrupted => {
                Parsed::Result { session_id: s, is_error: false, subtype, text, cost_usd, usage, duration_ms, num_turns }
            }
            // Ended early: the reason instead of the agent's words, once.
            Parsed::Result { session_id: s, subtype, cost_usd, usage, duration_ms, num_turns, .. } if early.is_some() => {
                let said = early.flatten();
                Parsed::Result { session_id: s, is_error: said.is_some(), subtype, text: said.unwrap_or_default().to_owned(), cost_usd, usage, duration_ms, num_turns }
            }
            other => other,
        };
        if is_result && interrupted {
            // What a stop cut short did not finish: its rows must not read as done.
            self.mutate(host, session_id, |r| r.finish_turn(true));
        }
        self.mutate(host, session_id, |r| r.apply(&ev));
        if is_result {
            self.cancel_approvals(host, session_id);
            let ended = self.with_existing(session_id, |rt| {
                let was = rt.m.was_interrupted();
                (rt.m.on_result(generation), was)
            });
            if let Some((true, was_interrupted)) = ended {
                if was_interrupted {
                    self.mutate(host, session_id, |r| r.add_stopped());
                }
                self.emit_status(host, session_id, Phase::Idle);
            }
        }
        if is_result && early.is_some() {
            // A process that could not take the turn's message is not given the next one (Claude
            // Code exits after saying it lost the conversation): the next message starts another.
            let retired = self
                .with_existing(session_id, |rt| {
                    if rt.proc.as_ref().map(|p| p.generation) != Some(generation) {
                        return None;
                    }
                    rt.m.detach();
                    rt.proc.take().map(|p| {
                        p.conn.close();
                        p.pid
                    })
                })
                .flatten();
            if let Some(pid) = retired {
                kill_group(pid, libc::SIGTERM);
            }
        }
    }

    /// The agent lost the stored conversation: resuming it would fail for ever, so the next
    /// message starts a new one.
    fn forget_conversation(&self, host: &Host, session_id: &str) {
        if store::session_clear_claude_id(db(host), session_id).is_ok() {
            self.emit_session(host, session_id);
        }
    }

    /// The turn being started or running cannot go on, for `text` (see [`Ended`]). Nothing when
    /// no turn is, or one reason was already given.
    fn end_turn_early(&self, session_id: &str, generation: u64, text: &'static str) {
        let _ = self.with_existing(session_id, |rt| {
            let turn = rt.m.turn();
            if rt.m.is_current(generation) && rt.m.phase() != Phase::Idle && !rt.ended.as_ref().is_some_and(|e| e.turn == turn) {
                rt.ended = Some(Ended { turn, text, said: false });
            }
        });
    }

    fn on_exit(&self, host: &Host, session_id: &str, generation: u64, code: Option<i32>) {
        let info = self
            .with_existing(session_id, |rt| {
                let interrupted = rt.m.was_interrupted();
                let was_busy = rt.m.on_exit(generation)?;
                if rt.proc.as_ref().map(|p| p.generation) == Some(generation) {
                    rt.proc = None;
                }
                let ended = if was_busy { take_ended(rt, rt.m.turn()) } else { None };
                Some((was_busy, std::mem::take(&mut rt.stderr_tail), interrupted, ended))
            })
            .flatten();
        // None: an obsolete generation (replaced / stopped on purpose) or a deleted chat.
        let Some((was_busy, stderr, interrupted, ended)) = info else { return };
        self.cancel_approvals(host, session_id);
        self.mutate(host, session_id, |r| r.finish_turn(true));
        if was_busy {
            if interrupted {
                self.mutate(host, session_id, |r| r.add_stopped());
            } else if let Some(said) = ended {
                if let Some(text) = said {
                    self.mutate(host, session_id, |r| r.add_error(text));
                }
            } else {
                let tail = stderr.trim();
                let msg = if tail.is_empty() {
                    format!("The agent process ended unexpectedly (exit code {}).", code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into()))
                } else {
                    format!("The agent process ended unexpectedly: {tail}")
                };
                self.mutate(host, session_id, |r| r.add_error(&msg));
            }
        }
        self.emit_status(host, session_id, Phase::Idle);
    }

    // ---- stop / interrupt / shutdown ----

    /// Asks the agent to stop the current turn. A watchdog bound to that turn escalates: after
    /// `GRACE_SECS` SIGTERM to the process group, after `TERM_WAIT_SECS` more SIGKILL, then waits
    /// (bounded) for the exit watcher to reap it. It stands down as soon as the turn is over.
    pub fn interrupt(self: &Arc<Self>, host: &Host, session_id: &str) {
        let info = self
            .with_rt(host, session_id, |rt| {
                let turn = rt.m.interrupt()?;
                let generation = rt.m.generation();
                let target = rt.proc.as_ref().map(|p| {
                    p.conn.interrupt();
                    (p.pid, p.exited.clone())
                });
                Some((turn, generation, target))
            })
            .ok()
            .flatten();
        self.cancel_approvals(host, session_id);
        // No turn running, or still starting (no process yet: the send path sees the stop request).
        let Some((turn, generation, Some((pid, mut exited)))) = info else { return };
        let this = self.clone();
        let sid = session_id.to_owned();
        tauri::async_runtime::spawn(async move {
            let due = |this: &Arc<Self>| this.with_existing(&sid, |rt| rt.m.watchdog_due(turn, generation)).unwrap_or(false);
            tokio::time::sleep(Duration::from_secs(turn::GRACE_SECS)).await;
            if !due(&this) {
                return;
            }
            kill_group(pid, libc::SIGTERM);
            if tokio::time::timeout(Duration::from_secs(turn::TERM_WAIT_SECS), exited.wait_for(|e| *e)).await.is_ok() || !due(&this) {
                return;
            }
            kill_group(pid, libc::SIGKILL);
            // The exit watcher reaps the child; give it a bounded moment.
            let _ = tokio::time::timeout(Duration::from_secs(turn::KILL_WAIT_SECS), exited.wait_for(|e| *e)).await;
        });
    }

    /// The turn ends (stop, process exit, result): every open approval of the session is resolved
    /// as cancelled, and what was allowed until the end of the turn ends.
    fn cancel_approvals(&self, host: &Host, session_id: &str) {
        let (ids, ended) = self.approvals.cancel_session(session_id);
        if !ids.is_empty() {
            self.mutate(host, session_id, |r| r.cancel_pending_approvals());
        }
        if ended {
            self.emit_permissions(host, session_id);
        }
    }

    /// Stops the session's process on purpose (model change, delete). Its generation becomes
    /// obsolete first, so its late output and its exit cannot disturb what comes next.
    async fn stop_process(&self, host: &Host, session_id: &str) {
        let info = self
            .with_rt(host, session_id, |rt| {
                rt.m.detach();
                rt.proc.take().map(|p| {
                    p.conn.close();
                    (p.pid, p.exited.clone())
                })
            })
            .ok()
            .flatten();
        self.cancel_approvals(host, session_id);
        let Some((pid, mut exited)) = info else { return };
        kill_group(pid, libc::SIGTERM);
        if tokio::time::timeout(Duration::from_secs(3), exited.wait_for(|e| *e)).await.is_err() {
            kill_group(pid, libc::SIGKILL);
            let _ = tokio::time::timeout(Duration::from_secs(2), exited.wait_for(|e| *e)).await;
        }
    }

    /// Ends every chat's process and waits for it (tests; quitting uses `shutdown`, which also
    /// removes the folder the providers of this process share).
    #[cfg(test)]
    pub async fn stop_all(&self, host: &Host) {
        let ids: Vec<String> = self.inner.lock_safe().keys().cloned().collect();
        for id in ids {
            // The in-process doubles never report an exit.
            let alive = self.with_existing(&id, |rt| rt.proc.as_ref().is_some_and(|p| p.pid != 0)).unwrap_or(false);
            if alive {
                self.stop_process(host, &id).await;
            } else {
                self.with_existing(&id, |rt| {
                    rt.m.detach();
                    rt.proc = None;
                });
                self.cancel_approvals(host, &id);
            }
        }
    }

    /// Synchronous: used when the app quits so no agent process is left behind.
    pub fn shutdown(&self) {
        let mut map = self.inner.lock_safe();
        for (session, rt) in map.iter_mut() {
            if let Some(p) = rt.proc.take() {
                p.conn.close();
                kill_group(p.pid, libc::SIGTERM);
            }
            // The chat's copy of the approval records is made anew when its agent next starts.
            crate::guard::store::Store::close_view(session);
        }
        for provider in self.providers.iter() {
            provider.shutdown();
        }
    }

    // ---- approvals ----

    /// Entry point of the `approve` MCP tool (Claude's permission prompt) and of the server-side
    /// check in `mcp::dispatch`. Resolves to the JSON the permission prompt tool must return.
    /// `call`: which call of the agent this is, for the chat to put the card on its row.
    pub async fn request_approval(&self, host: &Host, session_id: Option<&str>, tool_name: &str, input: Value, call: &Call) -> Value {
        let Some(session_id) = session_id.filter(|s| self.has_session(s)) else {
            return approvals::deny_json("AMark could not match this request to an active chat session, so it cannot ask the user.");
        };
        // The agent edit policy comes before any card or standing permission.
        let cwd = store::session_get(db(host), session_id).ok().flatten().map(|r| r.cwd);
        if let Some(reason) = cwd.as_deref().and_then(|c| guard_check::blocked(std::path::Path::new(c), tool_name, &input)) {
            self.mutate(host, session_id, |r| r.add_blocked(tool_name, call, &input, &reason));
            return approvals::deny_json(&reason);
        }
        // The rules that allow without a card are about AMark's own tools: an agent's tool that
        // happens to carry such a name is asked about.
        let is_ours = tool_name.starts_with("mcp__amark__");
        // `insert_image` from a local file is allowed outright; a web address falls through to the card.
        if is_ours && crate::mcp::policy::is_source_tool(tool_name) && !crate::mcp::policy::source_needs_approval(tool_name, input.as_object().unwrap_or(&serde_json::Map::new())) {
            self.approvals.grant(session_id, tool_name, &input, None);
            return approvals::allow_json(&input);
        }
        // A browser call acts on one tab: the one it names, else the one that is active now. That is
        // settled here, shown on the card and carried by this approval to the call (every `grant`
        // below), however long the user takes and whatever tab is active by then.
        let target = host.approval_target(tool_name, &input).await;
        let bound = target.as_ref().map(|t| t.target.clone());
        // Navigation tools are decided by the navigation policy first (see mcp/policy.rs).
        let mut visit = None;
        let mut why = None;
        match crate::mcp::nav_check(host, tool_name, &input).filter(|_| is_ours) {
            Some(Err(e)) => return approvals::deny_json(&format!("invalid arguments: {e}")),
            Some(Ok(check)) => {
                visit = check.url.clone();
                match check.decision {
                    crate::mcp::policy::NavDecision::Allow => {
                        self.approvals.grant(session_id, tool_name, &input, bound);
                        if let Some(u) = &visit {
                            host.mark_visited(u);
                        }
                        return approvals::allow_json(&input);
                    }
                    crate::mcp::policy::NavDecision::Ask(reason) => why = Some(reason),
                }
            }
            None => {}
        }
        let home = crate::tools::home_dir();
        let folder = cwd.map(std::path::PathBuf::from).unwrap_or_else(|| home.clone());
        let trusted = |cwd: &std::path::Path| git_enabled(host, cwd);
        let shell = cards::shell_tier(tool_name, &input, &folder, &home, &trusted);
        let warning = cards::warning(tool_name, &input, &folder, &home, &trusted);
        // Without a card, for every agent (docs/SECURITY.md, "Shell tier rules"): a command AMark
        // can show to be read-only, and a web search (a query; opening a page is another call).
        // The row shows the command or the query.
        if matches!(shell, Some(Ok(()))) || (!is_ours && cards::web_search(tool_name, &input)) {
            return approvals::allow_json(&input);
        }
        // What on the page the call goes to. The approval is bound to it, whether it comes from a
        // card or from an earlier permission, and the call is checked against it when it runs.
        let found = match &target {
            Some(t) if cards::binds_element(tool_name) => card_element(host, tool_name, &input, t.target.tab, &t.url).await,
            _ => None,
        };
        if tool_name == "mcp__amark__browser_press" && !matches!(&found, Some((_, Some(_)))) {
            // A key goes to whatever has the keyboard: without knowing what that is, there is
            // nothing to ask the user about and nothing to hold the key press to.
            return approvals::deny_json("AMark could not see which element of the page has the keyboard focus (there is no such tab, the page did not answer, or the focus is inside an embedded frame AMark cannot look into), so the key press was not put to the user. Take a snapshot, click or focus an element of the page itself, and try again.");
        }
        if tool_name == "mcp__amark__browser_select" && !matches!(&found, Some((_, Some(Bound { option: Some(_), .. })))) {
            // A choice is asked about, and held to, as one option of the menu. Without knowing
            // which, the words would be looked up again when the call runs, in a list the page
            // may have changed while the card waited.
            return approvals::deny_json("AMark could not tell which option of which menu this would choose (the ref is stale, no option matches the value, or the page did not answer), so the choice was not put to the user. Take a snapshot and try again with the option's label or value.");
        }
        let mut bound = bound;
        if let (Some(b), Some((_, element))) = (bound.as_mut(), &found) {
            b.element = element.clone();
        }
        let element = found.map(|(element, _)| element);
        // What this call could be allowed as beyond itself. Each rule stores what its words say.
        let element_scope = match (&element, &bound) {
            (Some(e), Some(b)) => cards::element_scope(tool_name, &input, e, b.tab, b.site.as_deref()),
            _ => None,
        };
        let name = cards::folder_name(&folder);
        let turn_scope = match &shell {
            _ if warning.is_some() => None,
            None if cards::writes_file(tool_name) => Some((format!("changes to files in {name}"), Scope { label: format!("change files in {name}"), keys: vec![cards::write_rule(&folder)] })),
            _ => None,
        };
        // An elevated call is never covered by an earlier permission, even one given while the same
        // kind of call was not elevated (a link in the folder that now leads out of it).
        let held = match &warning {
            None => element_scope.iter().map(|(_, key)| key).chain(turn_scope.iter().flat_map(|(_, scope)| &scope.keys)).find_map(|key| self.approvals.allowing(session_id, key)),
            Some(_) => None,
        };
        if let Some(permission) = held {
            if is_ours {
                self.approvals.grant(session_id, tool_name, &input, bound);
            }
            self.mutate(host, session_id, |r| r.mark_allowed(call, tool_name, &input, used(permission)));
            return approvals::allow_json(&input);
        }
        let mut card = Card {
            warning,
            risks: match &shell {
                Some(Err(why)) => cards::shell_risks(&input, why),
                _ => vec![],
            },
            folder: Some(folder.display().to_string()),
            tab: target.as_ref().map(|t| CardTab { id: t.target.tab, title: cards::plain(&t.title, 120), url: t.url.clone() }),
            new_tab: visit.is_some() && input.get("new_tab").and_then(Value::as_bool) == Some(true),
            element,
            url: visit.as_ref().map(|u| u.to_string()),
            why,
            file: cards::file_preview(tool_name, &input, &folder, &home),
            ..Default::default()
        };
        let running = self.turn_running(session_id);
        // Letting the agent open a site is letting it read that site: until the turn ends with
        // "Allow", for the chat with "Always". The navigation itself is this one call either way.
        let site = visit.as_ref().and_then(|u| crate::mcp::policy::site_of(u.as_str()));
        let reading = site.as_deref().map(|s| site_offer(s, running));
        // "Always" is offered where its scope is more than this one call and can be said in
        // words: reading a site, or a named element of a page. Never for an elevated call.
        let always = match (&card.warning, &reading) {
            (Some(_), _) => None,
            (None, Some(offer)) => offer.always.clone(),
            (None, None) => element_scope.map(|(label, key)| Scope { label, keys: vec![key] }),
        };
        let turn = reading.and_then(|offer| offer.turn);
        let until_turn = turn_scope.filter(|_| running);
        card.always = always.as_ref().map(|s| s.label.clone());
        card.allow_turn = turn.is_some();
        card.turn_scope = until_turn.as_ref().map(|(words, _)| words.clone());
        let offer = Offer { always, turn, until_turn: until_turn.map(|(_, scope)| scope) };
        let waiting = target.as_ref().map(|t| host.agent_uses(t.target.tab, crate::browser::AgentUse::Waiting, Some(session_id)));
        // The user sees in the page what the card is about, for as long as it waits.
        let outline = match bound.as_ref().and_then(|b| b.element.as_ref().map(|e| (b.tab, e.r#ref.as_str()))) {
            Some((tab, r#ref)) if !r#ref.is_empty() => Outline::start(host, tab, r#ref, wanted_action(tool_name)).await,
            _ => None,
        };
        // A file-writing call is approved for the file the card names (`cards::WriteBinding`).
        let written = cards::WriteBinding::of(tool_name, &input, &folder, &home).map(|w| cards::WriteBinding { warning: card.warning.clone(), ..w });
        let choice = self.ask(host, session_id, offer, tool_name, call, &input, card).await;
        drop(outline);
        drop(waiting);
        // The agent writes after this answer (Claude Code and Codex by themselves, an ACP agent
        // through `fs/write_text_file`, which checks once more): the answer is only "allow"
        // while the file and what the card said of it are what they were when the card was made.
        if matches!(choice, Choice::Once | Choice::Turn | Choice::Session) && written.as_ref().is_some_and(|w| !w.holds(cards::WriteBinding::of(tool_name, &input, &folder, &home).as_ref())) {
            return approvals::deny_json(cards::MOVED);
        }
        if matches!(choice, Choice::Once | Choice::Turn | Choice::Session) {
            if is_ours {
                self.approvals.grant(session_id, tool_name, &input, bound);
            }
            if let Some(u) = &visit {
                host.mark_visited(u);
            }
        }
        approvals::decision_for(choice, &input)
    }

    /// Shows an approval card and waits for the user's answer (or for the wait to end).
    #[allow(clippy::too_many_arguments)]
    async fn ask(&self, host: &Host, session_id: &str, offer: Offer, tool_name: &str, call: &Call, input: &Value, card: Card) -> Choice {
        let (approval_id, rx) = self.approvals.register(session_id, offer);
        debug_log_line(&format!("# approval requested: {tool_name} ({approval_id})"));
        let wait = self.card_wait(host, session_id);
        let expires_at = chrono::Utc::now().timestamp_millis().saturating_add(i64::try_from(wait.as_millis()).unwrap_or(i64::MAX));
        self.mutate(host, session_id, |r| r.add_approval(&approval_id, tool_name, call, input, card, Some(expires_at)));
        // If the request is abandoned (cancelled by the client, dropped), the card must not stay open.
        let mut guard = PendingGuard { manager: self, host: host.clone(), session_id: session_id.to_owned(), approval_id: approval_id.clone(), answered: false };
        let answer = match tokio::time::timeout(wait, rx).await {
            Ok(Ok(a)) => {
                // Read: what the answer recorded stands.
                self.approvals.received(&approval_id);
                a
            }
            Ok(Err(_)) => Answer::none(Choice::Cancelled),
            Err(_) => {
                self.approvals.discard(&approval_id);
                Answer::none(Choice::Expired)
            }
        };
        guard.answered = true;
        let status = answer.choice.status();
        debug_log_line(&format!("# approval answered: {status} ({approval_id})"));
        let permission = answer.permission.map(used);
        let recorded = permission.is_some();
        self.mutate(host, session_id, |r| r.resolve_approval(&approval_id, status, permission));
        if recorded {
            self.emit_permissions(host, session_id);
        }
        answer.choice
    }

    /// Asks the user whether this chat may read a page of `site` (a tab the agent was never given).
    /// `Ok(())`: this call may run; the answer's permission (the turn, or the chat) is recorded.
    /// The card names the tab, and the call then runs on that tab.
    #[allow(clippy::too_many_arguments)]
    pub async fn request_site_access(&self, host: &Host, session_id: &str, call: &Call, tool_name: &str, input: &Value, tab: u32, site: &str) -> Result<(), String> {
        let (title, url) = host.tab_info(tab).unwrap_or_default();
        let card = Card {
            tab: Some(CardTab { id: tab, title: cards::plain(&title, 120), url }),
            why: Some(format!("you have not let the agent read {site} in this chat, and the browser panel shares your sign-ins between tabs")),
            ..Default::default()
        };
        let waiting = host.agent_uses(tab, crate::browser::AgentUse::Waiting, Some(session_id));
        let answer = self.ask_to_read(host, session_id, call, tool_name, input, site, card).await;
        drop(waiting);
        answer
    }

    /// As [`Self::request_site_access`], for a page captured earlier: its stored text is read
    /// under the same grant as the live site.
    #[allow(clippy::too_many_arguments)]
    pub async fn request_capture_access(&self, host: &Host, session_id: &str, call: &Call, tool_name: &str, input: &Value, site: &str, page: &str) -> Result<(), String> {
        let card = Card {
            captured_page: Some(page.to_owned()),
            why: Some(format!("you have not let the agent read {site} in this chat, and this is a stored copy of a page there")),
            ..Default::default()
        };
        self.ask_to_read(host, session_id, call, tool_name, input, site, card).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn ask_to_read(&self, host: &Host, session_id: &str, call: &Call, tool_name: &str, input: &Value, site: &str, mut card: Card) -> Result<(), String> {
        if !self.has_session(session_id) {
            return Err("AMark could not match this request to an active chat session, so it cannot ask the user.".into());
        }
        let offer = site_offer(site, self.turn_running(session_id));
        card.site = Some(site.to_owned());
        card.always = offer.always.as_ref().map(|s| s.label.clone());
        card.allow_turn = offer.turn.is_some();
        match self.ask(host, session_id, offer, tool_name, call, input, card).await {
            Choice::Once | Choice::Turn | Choice::Session => Ok(()),
            other => Err(approvals::decision_for(other, input).get("message").and_then(Value::as_str).unwrap_or("The user did not allow this.").to_owned()),
        }
    }

    pub fn answer_approval(&self, host: &Host, approval_id: &str, choice: Choice) -> bool {
        match self.approvals.respond(approval_id, choice) {
            Some(session_id) => {
                self.emit_permissions(host, &session_id);
                true
            }
            None => false,
        }
    }
}

struct PendingGuard<'a> {
    manager: &'a AgentManager,
    host: Host,
    session_id: String,
    approval_id: String,
    answered: bool,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if self.answered {
            return;
        }
        // Nobody reads the answer any more. One that was already on its way gave nothing: the
        // permission it recorded is taken back, and the card does not stay open.
        let id = self.approval_id.clone();
        let changed = self.manager.approvals.abandon(&id);
        self.manager.mutate(&self.host, &self.session_id, |r| r.resolve_approval(&id, "cancelled", None));
        if let Some(session_id) = changed {
            self.manager.emit_permissions(&self.host, &session_id);
        }
    }
}

/// The answer to a request about one of the agent's own tools.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow,
    /// With what to tell the model.
    Deny(String),
}

/// The manager's side of one agent process, handed to the provider that starts it
/// (`provider::Provider::spawn`). What it is told after the process was replaced or stopped on
/// purpose is dropped.
#[derive(Clone)]
pub struct SessionLink {
    manager: Arc<AgentManager>,
    host: Host,
    provider: Arc<dyn Provider>,
    session_id: String,
    /// The model the process was started with.
    model: Option<String>,
    /// The program it was started from.
    bin: std::path::PathBuf,
    /// The MCP bearer token of this process.
    token: String,
    /// Set by `attach`.
    generation: Arc<OnceLock<u64>>,
}

impl SessionLink {
    #[allow(dead_code)] // For providers (their own logs).
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Registers the started process as the chat's current one. Once, before its output is read.
    pub fn attach(&self, conn: Arc<dyn Connection>, process: ProcessHandle) {
        let model = self.model.clone();
        let _ = self.manager.with_rt(&self.host, &self.session_id, |rt| {
            self.generation.get_or_init(|| {
                let generation = rt.m.new_generation();
                rt.proc = Some(Proc { pid: process.pid, generation, model, bin: self.bin.clone(), conn, exited: process.exited });
                generation
            });
        });
    }

    /// Is the process this link was made for still the chat's current one?
    pub fn is_current(&self) -> bool {
        let Some(&generation) = self.generation.get() else { return false };
        self.manager.with_existing(&self.session_id, |rt| rt.m.is_current(generation)).unwrap_or(false)
    }

    /// Keeps a raw line of the agent's output in the development log (`AMARK_AGENT_LOG`).
    pub fn log(&self, line: &str) {
        debug_log_line(line);
    }

    /// What the agent did or said.
    pub fn event(&self, ev: Parsed) {
        if let Some(&generation) = self.generation.get() {
            self.manager.on_event(&self.host, &self.session_id, generation, ev);
        }
    }

    /// A line of stderr: the last ones explain an unexpected exit. False: the process is not
    /// current any more.
    pub fn stderr(&self, line: &str) -> bool {
        let Some(&generation) = self.generation.get() else { return false };
        self.manager
            .with_existing(&self.session_id, |rt| {
                let current = rt.m.is_current(generation);
                if current {
                    keep_tail(&mut rt.stderr_tail, line);
                }
                current
            })
            .unwrap_or(false)
    }

    /// Something the user should know about this agent (an untested version), said once in the
    /// chat: not again while the same words are in it.
    pub fn notice_once(&self, text: &str) {
        if !self.is_current() {
            return;
        }
        self.manager.mutate(&self.host, &self.session_id, |r| {
            if r.items.iter().any(|i| i.kind == super::items::ItemKind::Notice && i.text.as_deref() == Some(text)) {
                return vec![];
            }
            r.add_notice(text)
        });
    }

    /// The agent no longer has the conversation it was asked to resume: the stored id is dropped,
    /// and the message of this turn goes nowhere. The chat says so, in the same words for every
    /// agent ([`super::provider::CONVERSATION_LOST`]), once, whether the provider then fails to
    /// start, the agent answers with an error or its process ends; the next message starts a new
    /// conversation.
    pub fn conversation_lost(&self) {
        if let (true, Some(&generation)) = (self.is_current(), self.generation.get()) {
            self.manager.forget_conversation(&self.host, &self.session_id);
            self.manager.end_turn_early(&self.session_id, generation, super::provider::CONVERSATION_LOST);
        }
    }

    /// The process sent a message longer than `child::MAX_FRAME`; `child` ends the process. The
    /// turn ends with `child::TOO_LARGE`; the conversation is kept.
    pub fn unreadable(&self) {
        if let (true, Some(&generation)) = (self.is_current(), self.generation.get()) {
            self.manager.end_turn_early(&self.session_id, generation, super::provider::child::TOO_LARGE);
        }
    }

    /// The agent asks to use one of its own tools (in AMark's vocabulary, see `provider`). Runs
    /// the edit policy, standing permissions and, when the user must be asked, the card. Dropping
    /// the future withdraws the card.
    ///
    /// A request about a call to AMark's own tools of a `ServerSide` provider is allowed here
    /// without a card: the MCP server asks when that call arrives, so the user is asked once.
    pub async fn approve(&self, tool_name: &str, input: Value, tool_use_id: Option<&str>) -> Decision {
        if !self.is_current() {
            return Decision::Deny("This request came from an agent process AMark has stopped, so it was not allowed.".into());
        }
        if self.provider.consent_path() == ConsentPath::ServerSide && tool_name.starts_with("mcp__amark__") {
            return Decision::Allow;
        }
        let answer = self.manager.request_approval(&self.host, Some(&self.session_id), tool_name, input, &Call::of(tool_use_id)).await;
        match answer.get("behavior").and_then(Value::as_str) {
            Some("allow") => Decision::Allow,
            _ => Decision::Deny(answer.get("message").and_then(Value::as_str).unwrap_or("The user did not allow this action.").to_owned()),
        }
    }

    /// The process ended: reported by `provider::child`.
    pub fn exited(&self, code: Option<i32>) {
        self.host.credentials().revoke(&self.token);
        if let Some(&generation) = self.generation.get() {
            self.manager.on_exit(&self.host, &self.session_id, generation, code);
        }
    }

    /// Starting failed: whatever was started is ended, and the token with it.
    fn abandon(&self) {
        self.host.credentials().revoke(&self.token);
        let Some(&generation) = self.generation.get() else { return };
        let pid = self
            .manager
            .with_existing(&self.session_id, |rt| {
                if rt.proc.as_ref().map(|p| p.generation) != Some(generation) {
                    return None;
                }
                rt.m.detach();
                rt.proc.take().map(|p| p.pid)
            })
            .flatten();
        if let Some(pid) = pid {
            kill_group(pid, libc::SIGTERM);
        }
    }
}

/// `AMARK_AGENT_LOG=<file>`: append every raw stdout line of the agent processes (dev verification).
#[cfg(not(debug_assertions))]
fn debug_log_line(_: &str) {}

/// Debug builds only: the lines hold the whole conversation.
#[cfg(debug_assertions)]
fn debug_log_line(line: &str) {
    use std::io::Write;
    static PATH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    if let Some(p) = PATH.get_or_init(|| std::env::var("AMARK_AGENT_LOG").ok()) {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
            let _ = writeln!(f, "{ms}\t{line}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stderr_tail_is_bounded() {
        let mut s = String::new();
        for _ in 0..1000 {
            keep_tail(&mut s, "0123456789é");
        }
        assert!(s.len() <= 4100);
    }
}
