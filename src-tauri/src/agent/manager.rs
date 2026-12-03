//! Runs one long-lived `claude` process per chat session and folds its output into display items.

use super::approvals::{self, Answer, Approvals, Bound, Choice, Offer, Permission, Scope};
use crate::sync::LockExt;
use super::cards::{self, Card, CardElement, CardTab};
use super::guard_check;
use super::items::{Attachment, Change, Item, ImageRef, Reducer, UsedPermission};
use super::message::{self, Image};
use super::parser::{self, Parsed};
use super::process::{self, SpawnOptions};
use super::store;
use super::turn::{self, Machine, Phase};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::mcp::auth::{Credentials, Principal};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

/// What Claude Code writes to stderr when `--resume` names a conversation it no longer has.
const NO_CONVERSATION: &str = "No conversation found with session ID";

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
    tx: mpsc::UnboundedSender<String>,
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
async fn card_element(app: &AppHandle, tool_name: &str, input: &Value, tab: u32, page: &str) -> Option<(CardElement, Option<Bound>)> {
    use crate::browser::automation::{identify, Identity};
    let r#ref = match tool_name.strip_prefix("mcp__amark__")? {
        "browser_click" | "browser_type" | "browser_select" => Some(input.get("ref").and_then(Value::as_str)?),
        "browser_press" => None,
        _ => return None,
    };
    let state = |state: &str| CardElement { state: state.into(), ..Default::default() };
    // A choice in a menu is asked about as the option its words lead to now (review F4).
    let choice = input.get("value").and_then(Value::as_str).filter(|_| tool_name.ends_with("browser_select"));
    Some(match identify(app, tab, r#ref, choice).await {
        Identity::Found(e) => (CardElement::found(&e.role, &e.name, &e.kind, &e.text, &e.href, page).choosing(e.option.as_ref()), Some(bound_of(&e))),
        Identity::Gone => (state("gone"), None),
        Identity::Unknown => (state("unknown"), None),
    })
}

/// Has the user enabled git in AMark for the repository whose top folder `cwd` is? A folder
/// inside a trusted repository is not it: git there reads the whole repository (review F4).
fn git_enabled(app: &AppHandle, cwd: &std::path::Path) -> bool {
    // With these set (the agent's process inherits them), git does not look at the folder at all.
    let elsewhere = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].iter().any(|v| std::env::var_os(v).is_some());
    !elsewhere && super::shell::repository_top(cwd) && std::fs::canonicalize(cwd).is_ok_and(|root| crate::git::is_trusted(&db(app).conn(), &root.display().to_string()))
}

/// The outline around the element a waiting card is about; it goes when the card is answered or
/// the wait is dropped.
struct Outline {
    app: AppHandle,
    tab: u32,
    id: String,
}

impl Outline {
    async fn start(app: &AppHandle, tab: u32, r#ref: &str) -> Option<Outline> {
        let id = uuid::Uuid::new_v4().to_string();
        crate::browser::automation::mark(app, tab, r#ref, &id).await.then(|| Outline { app: app.clone(), tab, id })
    }
}

impl Drop for Outline {
    fn drop(&mut self) {
        let (app, tab, id) = (self.app.clone(), self.tab, std::mem::take(&mut self.id));
        tauri::async_runtime::spawn(async move { crate::browser::automation::unmark(&app, tab, &id).await });
    }
}

#[derive(Default)]
pub struct AgentManager {
    inner: Mutex<HashMap<String, Rt>>,
    pub approvals: Approvals,
}

fn db(app: &AppHandle) -> tauri::State<'_, Db> {
    app.state::<Db>()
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
        process::purge_stale_config_dirs();
        Arc::new(Self::default())
    }

    // ---- events / persistence ----

    fn emit_changes(&self, app: &AppHandle, session_id: &str, changes: Vec<Change>) {
        for c in changes {
            match c {
                Change::Upsert(item) => {
                    if !item.streaming {
                        let _ = store::item_upsert(&db(app), session_id, &item);
                    }
                    let _ = app.emit("agent://item", json!({"sessionId": session_id, "item": item}));
                }
                Change::Delta { item_id, text } => {
                    let _ = app.emit("agent://delta", json!({"sessionId": session_id, "itemId": item_id, "text": text}));
                }
            }
        }
    }

    fn emit_status(&self, app: &AppHandle, session_id: &str, phase: Phase) {
        let _ = app.emit("agent://status", json!({"sessionId": session_id, "status": phase.as_str()}));
    }

    fn emit_session(&self, app: &AppHandle, session_id: &str) {
        if let Ok(Some(row)) = store::session_get(&db(app), session_id) {
            let _ = app.emit("agent://session", row);
        }
    }

    fn emit_permissions(&self, app: &AppHandle, session_id: &str) {
        let _ = app.emit("agent://permissions", json!({"sessionId": session_id, "permissions": self.approvals.permissions(session_id)}));
    }

    /// The user withdrew a permission of the chat.
    pub fn revoke_permission(&self, app: &AppHandle, session_id: &str, permission_id: &str) -> bool {
        if !self.approvals.revoke(session_id, permission_id) {
            return false;
        }
        self.mutate(app, session_id, |r| r.withdraw(permission_id));
        self.emit_permissions(app, session_id);
        true
    }

    /// A call reads a page of `site` without a card because of an earlier permission: say so on its row.
    pub fn note_read(&self, app: &AppHandle, session_id: &str, tool_name: &str, input: &Value, site: &str) {
        if let Some(p) = self.approvals.allowing(session_id, &crate::mcp::policy::site_rule(site)) {
            self.mutate(app, session_id, |r| r.mark_allowed(None, tool_name, input, used(p)));
        }
    }

    /// Is the agent working on a turn nobody asked to stop?
    fn turn_running(&self, session_id: &str) -> bool {
        self.with_existing(session_id, |rt| rt.m.phase() == Phase::Running && !rt.m.was_interrupted()).unwrap_or(false)
    }

    /// Runs `f` on the session runtime, loading it from the database on first use.
    fn with_rt<R>(&self, app: &AppHandle, session_id: &str, f: impl FnOnce(&mut Rt) -> R) -> AppResult<R> {
        let mut map = self.inner.lock_safe();
        if !map.contains_key(session_id) {
            let items = store::items_list(&db(app), session_id)?;
            map.insert(session_id.to_owned(), Rt { reducer: Reducer::new(items), proc: None, m: Machine::default(), stderr_tail: String::new(), model: None });
        }
        Ok(f(map.get_mut(session_id).unwrap()))
    }

    /// Like `with_rt` but never creates the runtime: late events of a deleted chat must not revive it.
    fn with_existing<R>(&self, session_id: &str, f: impl FnOnce(&mut Rt) -> R) -> Option<R> {
        self.inner.lock_safe().get_mut(session_id).map(f)
    }

    fn mutate(&self, app: &AppHandle, session_id: &str, f: impl FnOnce(&mut Reducer) -> Vec<Change>) {
        let changes = self.with_rt(app, session_id, |rt| f(&mut rt.reducer)).unwrap_or_default();
        self.emit_changes(app, session_id, changes);
    }

    pub fn items(&self, app: &AppHandle, session_id: &str) -> AppResult<Vec<Item>> {
        self.with_rt(app, session_id, |rt| rt.reducer.items.clone())
    }

    pub fn statuses(&self) -> HashMap<String, &'static str> {
        self.inner.lock_safe().iter().map(|(k, v)| (k.clone(), v.m.phase().as_str())).collect()
    }

    pub fn has_session(&self, session_id: &str) -> bool {
        self.inner.lock_safe().contains_key(session_id)
    }

    // ---- sessions ----

    pub fn create_session(&self, app: &AppHandle, cwd: Option<String>, model: Option<String>) -> AppResult<store::SessionRow> {
        let cwd = cwd.filter(|c| std::path::Path::new(c).is_dir()).unwrap_or_else(|| process::home_dir().display().to_string());
        store::session_create(&db(app), &cwd, model.as_deref())
    }

    pub async fn delete_session(&self, app: &AppHandle, session_id: &str) -> AppResult<()> {
        self.stop_process(app, session_id).await;
        self.inner.lock_safe().remove(session_id);
        self.approvals.forget_session(session_id);
        store::session_delete(&db(app), session_id)
    }

    /// Renames a chat. An empty title goes back to the automatic one.
    pub fn rename_session(&self, app: &AppHandle, session_id: &str, title: &str) -> AppResult<()> {
        store::session_get(&db(app), session_id)?.ok_or_else(|| AppError::NotFound(format!("chat session {session_id}")))?;
        let mut title: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
        if title.is_empty() {
            title = self
                .items(app, session_id)?
                .iter()
                .find(|i| i.kind == super::items::ItemKind::User)
                .map(|i| message::auto_title(i.text.as_deref().unwrap_or(""), i.images.len(), &i.attachments))
                .unwrap_or_default();
        }
        store::session_rename(&db(app), session_id, &title)?;
        self.emit_session(app, session_id);
        Ok(())
    }

    // ---- sending ----

    /// Sends the last user message of the chat again (after an error or a stopped turn).
    pub async fn retry(self: &Arc<Self>, app: &AppHandle, session_id: &str, model: Option<String>) -> AppResult<()> {
        let last = self
            .with_rt(app, session_id, |rt| rt.reducer.last_user().cloned())?
            .ok_or_else(|| AppError::Invalid("there is no message to send again".into()))?;
        let mut images = Vec::new();
        for r in &last.images {
            let (_, bytes) = store::image_get(&db(app), session_id, &r.id)?.ok_or_else(|| AppError::NotFound("an image of that message".into()))?;
            let mime = message::sniff(&bytes).ok_or_else(|| AppError::Invalid("a stored image is damaged".into()))?;
            images.push(OutImage { image: Image { mime, bytes, name: r.name.clone() }, id: Some(r.id.clone()) });
        }
        let out = Outgoing { text: last.text.unwrap_or_default(), images, attachments: last.attachments };
        self.send(app, session_id, out, model).await
    }

    /// Claims the turn atomically (Idle -> Starting) before anything is awaited, so two sends can
    /// never both start; the claim is released again if starting fails. An `Err` means nothing was
    /// recorded; once the message is in the transcript, failures are shown there (with Retry).
    pub async fn send(self: &Arc<Self>, app: &AppHandle, session_id: &str, out: Outgoing, model: Option<String>) -> AppResult<()> {
        let row = store::session_get(&db(app), session_id)?.ok_or_else(|| AppError::NotFound(format!("chat session {session_id}")))?;
        let claimed = self.with_rt(app, session_id, |rt| {
            let t = rt.m.try_claim();
            if t.is_ok() {
                rt.stderr_tail.clear();
            }
            t
        })?;
        let Ok(turn) = claimed else {
            return Err(AppError::Invalid("the agent is still working on the previous message".into()));
        };
        // Nothing allowed for an earlier turn reaches into this one.
        if self.approvals.end_turn(session_id) {
            self.emit_permissions(app, session_id);
        }
        self.emit_status(app, session_id, Phase::Starting);
        let content = match self.record_user(app, &row, out) {
            Ok(c) => c,
            Err(e) => {
                if self.with_existing(session_id, |rt| rt.m.release(turn)).unwrap_or(false) {
                    self.emit_status(app, session_id, Phase::Idle);
                }
                return Err(e);
            }
        };
        if let Err(e) = self.start_turn(app, &row, turn, content, model).await {
            // Report the phase even when the turn was already released (a failed stdin write).
            let phase = self.with_existing(session_id, |rt| {
                rt.m.release(turn);
                rt.m.phase()
            });
            self.mutate(app, session_id, |r| r.add_error(&e.to_string()));
            if let Some(phase) = phase {
                self.emit_status(app, session_id, phase);
            }
        }
        Ok(())
    }

    /// Stores the images, adds the message to the transcript, names a new chat after it and returns
    /// the `message.content` to send.
    fn record_user(&self, app: &AppHandle, row: &store::SessionRow, out: Outgoing) -> AppResult<Value> {
        let session_id = row.id.as_str();
        let mut refs = Vec::new();
        for o in &out.images {
            let id = match &o.id {
                Some(id) => id.clone(),
                None => store::image_insert(&db(app), session_id, o.image.mime, &o.image.bytes)?,
            };
            refs.push(ImageRef { id, mime: o.image.mime.to_owned(), name: o.image.name.clone(), bytes: o.image.bytes.len() as u64 });
        }
        let images: Vec<Image> = out.images.into_iter().map(|o| o.image).collect();
        let content = message::user_content(&out.text, &images, &out.attachments);
        if row.title.is_empty() {
            let title = message::auto_title(&out.text, images.len(), &out.attachments);
            if !title.is_empty() {
                let _ = store::session_set_title(&db(app), session_id, &title);
                self.emit_session(app, session_id);
            }
        }
        self.mutate(app, session_id, |r| r.add_user_message(&out.text, refs, out.attachments));
        Ok(content)
    }

    async fn start_turn(self: &Arc<Self>, app: &AppHandle, row: &store::SessionRow, turn: u64, content: Value, model: Option<String>) -> AppResult<()> {
        let session_id = row.id.as_str();
        let wanted_model = turn::resolve_model(model.as_deref(), row.model.as_deref());
        if wanted_model != turn::resolve_model(None, row.model.as_deref()) {
            // Persist before restarting: a crash in between must not bring the old model back.
            store::session_set_model(&db(app), session_id, wanted_model.as_deref())?;
            self.emit_session(app, session_id);
        }
        // The model is fixed per process: restart (with --resume) when it changed.
        let restart = self.with_rt(app, session_id, |rt| rt.proc.as_ref().is_some_and(|p| p.model != wanted_model))?;
        if restart {
            self.stop_process(app, session_id).await;
        }
        let has_proc = self.with_rt(app, session_id, |rt| rt.proc.is_some())?;
        if !has_proc {
            // `row` may predate a resume id stored by the previous process: read it fresh.
            let fresh = store::session_get(&db(app), session_id)?.unwrap_or_else(|| row.clone());
            self.spawn(app, &fresh, wanted_model.clone()).await?;
        }
        let line = json!({"type": "user", "message": {"role": "user", "content": content}}).to_string();
        enum Out {
            Sent,
            Stopped,
            NoProc,
        }
        // Running is set BEFORE the line is written, in the same critical section: a fast result
        // from the process can then only move Running -> Idle, never be overwritten afterwards.
        let out = self.with_rt(app, session_id, |rt| {
            if rt.m.take_interrupt(turn) {
                rt.m.release(turn);
                return Out::Stopped;
            }
            if !rt.m.mark_running(turn) {
                return Out::NoProc;
            }
            match rt.proc.as_ref().map(|p| p.tx.send(line).is_ok()) {
                Some(true) => Out::Sent,
                _ => {
                    rt.m.release(turn);
                    Out::NoProc
                }
            }
        })?;
        match out {
            Out::Sent => {
                self.emit_status(app, session_id, Phase::Running);
                Ok(())
            }
            Out::Stopped => {
                self.mutate(app, session_id, |r| r.add_stopped());
                self.emit_status(app, session_id, Phase::Idle);
                Ok(())
            }
            Out::NoProc => Err(AppError::Other("The agent process is not running.".into())),
        }
    }

    async fn spawn(self: &Arc<Self>, app: &AppHandle, row: &store::SessionRow, model: Option<String>) -> AppResult<()> {
        let bin = process::find_claude().ok_or_else(|| {
            AppError::Other("Claude Code was not found. Install it, then run `claude auth login` in a terminal.".into())
        })?;
        if !std::path::Path::new(&row.cwd).is_dir() {
            return Err(AppError::Other(format!("This chat's working folder no longer exists: {}. Start a new chat.", row.cwd)));
        }
        let info = app.try_state::<crate::mcp::McpInfo>().ok_or_else(|| AppError::Other("the AMark tool server is not running".into()))?;
        let creds = app.state::<Arc<Credentials>>().inner().clone();
        // A token only this process knows; the server maps it to this chat session.
        let token = creds.issue(Principal::Session(row.id.clone()));
        let cfg_json = process::mcp_config_json(&info.url, &token);
        let cfg_dir = process::config_dir();
        let cfg_path = match process::write_mcp_config(&cfg_dir, &cfg_json) {
            Ok(p) => p,
            Err(e) => {
                creds.revoke(&token);
                return Err(e.into());
            }
        };
        let allowed = crate::mcp::registry::allowed_tools();
        let private = crate::private_data::places();
        let args = process::build_args(&SpawnOptions {
            mcp_config: &cfg_path,
            resume: row.claude_session_id.as_deref(),
            model: model.as_deref(),
            allowed_tools: &allowed,
            briefing: process::BRIEFING,
            private: &private,
        });
        let mut cmd = tokio::process::Command::new(&bin);
        cmd.args(&args)
            .current_dir(&row.cwd)
            .env("PATH", process::child_path(&bin))
            .env_remove("CLAUDECODE")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        for name in process::withheld_env(std::env::vars_os().map(|(k, _)| k)) {
            cmd.env_remove(name);
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_file(&cfg_path);
                creds.revoke(&token);
                return Err(AppError::Other(format!("could not start Claude Code ({}): {e}", bin.display())));
            }
        };
        let pid = child.id().unwrap_or(0);
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let (exit_tx, exit_rx) = watch::channel(false);
        let session_id = row.id.clone();
        let generation = self.with_rt(app, &session_id, |rt| {
            let g = rt.m.new_generation();
            rt.proc = Some(Proc { pid, generation: g, model, tx, exited: exit_rx });
            g
        })?;

        // stdin writer
        tauri::async_runtime::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });
        // stderr collector (only the current generation's output is kept)
        {
            let this = self.clone();
            let app = app.clone();
            let sid = session_id.clone();
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    let current = this
                        .with_existing(&sid, |rt| {
                            let current = rt.m.is_current(generation);
                            if current {
                                keep_tail(&mut rt.stderr_tail, &l);
                            }
                            current
                        })
                        .unwrap_or(false);
                    if current && l.contains(NO_CONVERSATION) {
                        this.forget_conversation(&app, &sid);
                    }
                }
            });
        }
        // stdout reader
        let reader = {
            let this = self.clone();
            let app = app.clone();
            let sid = session_id.clone();
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    // One bad line (a parser bug) must not stop the rest of the turn from being shown.
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| this.on_line(&app, &sid, generation, &l))).is_err() {
                        crate::diag::error("the agent output handler panicked on one line; continuing");
                    }
                }
            })
        };
        // exit watcher: reaps the child even if a grandchild keeps the pipes open, and always
        // revokes this process's credential and removes its config.
        {
            let this = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let code = child.wait().await.ok().and_then(|s| s.code());
                // Let the reader drain what the process wrote before it ended.
                let _ = tokio::time::timeout(Duration::from_millis(1500), reader).await;
                let _ = std::fs::remove_file(&cfg_path);
                creds.revoke(&token);
                this.on_exit(&app, &session_id, generation, code);
                let _ = exit_tx.send(true);
            });
        }
        Ok(())
    }

    fn on_line(&self, app: &AppHandle, session_id: &str, generation: u64, line: &str) {
        // Output of a process that was replaced or stopped on purpose must not touch the session.
        if !self.with_existing(session_id, |rt| rt.m.is_current(generation)).unwrap_or(false) {
            return;
        }
        debug_log_line(line);
        let Some(ev) = parser::parse_line(line) else { return };
        match &ev {
            Parsed::Init { session_id: claude_id, model } => {
                let _ = self.with_existing(session_id, |rt| rt.model = model.clone());
                if !claude_id.is_empty() {
                    let known = store::session_get(&db(app), session_id).ok().flatten().and_then(|r| r.claude_session_id);
                    if known.as_deref() != Some(claude_id) {
                        let _ = store::session_set_claude_id(&db(app), session_id, claude_id);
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
                let _ = store::session_add_usage(&db(app), session_id, *cost_usd, counted.then_some(usage_json.as_str()));
                self.emit_session(app, session_id);
            }
            _ => {}
        }
        let interrupted = self.with_existing(session_id, |rt| rt.m.was_interrupted()).unwrap_or(false);
        let is_result = matches!(ev, Parsed::Result { .. });
        let ev = match ev {
            // A stopped turn ends with an error result; that is not an error to show.
            Parsed::Result { session_id: s, subtype, text, cost_usd, usage, duration_ms, num_turns, .. } if interrupted => {
                Parsed::Result { session_id: s, is_error: false, subtype, text, cost_usd, usage, duration_ms, num_turns }
            }
            other => other,
        };
        if is_result && interrupted {
            // What a stop cut short did not finish: its rows must not read as done.
            self.mutate(app, session_id, |r| r.finish_turn(true));
        }
        self.mutate(app, session_id, |r| r.apply(&ev));
        if is_result {
            self.cancel_approvals(app, session_id);
            let ended = self.with_existing(session_id, |rt| {
                let was = rt.m.was_interrupted();
                (rt.m.on_result(generation), was)
            });
            if let Some((true, was_interrupted)) = ended {
                if was_interrupted {
                    self.mutate(app, session_id, |r| r.add_stopped());
                }
                self.emit_status(app, session_id, Phase::Idle);
            }
        }
    }

    /// The CLI lost the stored conversation: resuming it would fail for ever.
    fn forget_conversation(&self, app: &AppHandle, session_id: &str) {
        if store::session_clear_claude_id(&db(app), session_id).is_ok() {
            self.emit_session(app, session_id);
            self.mutate(app, session_id, |r| r.add_notice("Claude Code no longer has the earlier part of this conversation. The next message starts a new one."));
        }
    }

    fn on_exit(&self, app: &AppHandle, session_id: &str, generation: u64, code: Option<i32>) {
        let info = self
            .with_existing(session_id, |rt| {
                let interrupted = rt.m.was_interrupted();
                let was_busy = rt.m.on_exit(generation)?;
                if rt.proc.as_ref().map(|p| p.generation) == Some(generation) {
                    rt.proc = None;
                }
                Some((was_busy, std::mem::take(&mut rt.stderr_tail), interrupted))
            })
            .flatten();
        // None: an obsolete generation (replaced / stopped on purpose) or a deleted chat.
        let Some((was_busy, stderr, interrupted)) = info else { return };
        self.cancel_approvals(app, session_id);
        self.mutate(app, session_id, |r| r.finish_turn(true));
        if was_busy {
            if interrupted {
                self.mutate(app, session_id, |r| r.add_stopped());
            } else {
                let tail = stderr.trim();
                let msg = if tail.is_empty() {
                    format!("The agent process ended unexpectedly (exit code {}).", code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into()))
                } else {
                    format!("The agent process ended unexpectedly: {tail}")
                };
                self.mutate(app, session_id, |r| r.add_error(&msg));
            }
        }
        self.emit_status(app, session_id, Phase::Idle);
    }

    // ---- stop / interrupt / shutdown ----

    /// Asks the agent to stop the current turn. A watchdog bound to that turn escalates: after
    /// `GRACE_SECS` SIGTERM to the process group, after `TERM_WAIT_SECS` more SIGKILL, then waits
    /// (bounded) for the exit watcher to reap it. It stands down as soon as the turn is over.
    pub fn interrupt(self: &Arc<Self>, app: &AppHandle, session_id: &str) {
        let info = self
            .with_rt(app, session_id, |rt| {
                let turn = rt.m.interrupt()?;
                let generation = rt.m.generation();
                let target = rt.proc.as_ref().map(|p| {
                    let req = json!({"type": "control_request", "request_id": format!("int_{}", uuid::Uuid::new_v4()), "request": {"subtype": "interrupt"}});
                    let _ = p.tx.send(req.to_string());
                    (p.pid, p.exited.clone())
                });
                Some((turn, generation, target))
            })
            .ok()
            .flatten();
        self.cancel_approvals(app, session_id);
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
    fn cancel_approvals(&self, app: &AppHandle, session_id: &str) {
        let (ids, ended) = self.approvals.cancel_session(session_id);
        if !ids.is_empty() {
            self.mutate(app, session_id, |r| r.cancel_pending_approvals());
        }
        if ended {
            self.emit_permissions(app, session_id);
        }
    }

    /// Stops the session's process on purpose (model change, delete). Its generation becomes
    /// obsolete first, so its late output and its exit cannot disturb what comes next.
    async fn stop_process(&self, app: &AppHandle, session_id: &str) {
        let info = self
            .with_rt(app, session_id, |rt| {
                rt.m.detach();
                rt.proc.take().map(|p| (p.pid, p.exited.clone()))
            })
            .ok()
            .flatten();
        self.cancel_approvals(app, session_id);
        let Some((pid, mut exited)) = info else { return };
        kill_group(pid, libc::SIGTERM);
        if tokio::time::timeout(Duration::from_secs(3), exited.wait_for(|e| *e)).await.is_err() {
            kill_group(pid, libc::SIGKILL);
            let _ = tokio::time::timeout(Duration::from_secs(2), exited.wait_for(|e| *e)).await;
        }
    }

    /// Synchronous: used when the app quits so no `claude` process is left behind.
    pub fn shutdown(&self) {
        let mut map = self.inner.lock_safe();
        for rt in map.values_mut() {
            if let Some(p) = rt.proc.take() {
                kill_group(p.pid, libc::SIGTERM);
            }
        }
        let _ = std::fs::remove_dir_all(process::config_dir());
    }

    // ---- approvals ----

    /// Entry point of the `approve` MCP tool (Claude's permission prompt) and of the server-side
    /// check in `mcp::dispatch`. Resolves to the JSON the permission prompt tool must return.
    pub async fn request_approval(&self, app: &AppHandle, session_id: Option<&str>, tool_name: &str, input: Value, tool_use_id: Option<&str>) -> Value {
        let Some(session_id) = session_id.filter(|s| self.has_session(s)) else {
            return approvals::deny_json("AMark could not match this request to an active chat session, so it cannot ask the user.");
        };
        // The agent edit policy comes before any card or standing permission.
        let cwd = store::session_get(&db(app), session_id).ok().flatten().map(|r| r.cwd);
        if let Some(reason) = cwd.as_deref().and_then(|c| guard_check::blocked(std::path::Path::new(c), tool_name, &input)) {
            self.mutate(app, session_id, |r| r.add_blocked(tool_name, tool_use_id, &input, &reason));
            return approvals::deny_json(&reason);
        }
        // `insert_image` from a local file is allowed outright; a web address falls through to the card.
        if crate::mcp::policy::is_source_tool(tool_name) && !crate::mcp::policy::source_needs_approval(tool_name, input.as_object().unwrap_or(&serde_json::Map::new())) {
            self.approvals.grant(session_id, tool_name, &input, None);
            return approvals::allow_json(&input);
        }
        // A browser call acts on one tab: the one it names, else the one that is active now. That is
        // settled here, shown on the card and carried by this approval to the call (every `grant`
        // below), however long the user takes and whatever tab is active by then.
        let target = crate::browser::approval_target(app, tool_name, &input).await;
        let bound = target.as_ref().map(|t| t.target.clone());
        // Navigation tools are decided by the navigation policy first (see mcp/policy.rs).
        let mut visit = None;
        let mut why = None;
        match crate::mcp::nav_check(app, tool_name, &input) {
            Some(Err(e)) => return approvals::deny_json(&format!("invalid arguments: {e}")),
            Some(Ok(check)) => {
                visit = check.url.clone();
                match check.decision {
                    crate::mcp::policy::NavDecision::Allow => {
                        self.approvals.grant(session_id, tool_name, &input, bound);
                        if let Some(u) = &visit {
                            crate::browser::mark_visited(app, u);
                        }
                        return approvals::allow_json(&input);
                    }
                    crate::mcp::policy::NavDecision::Ask(reason) => why = Some(reason),
                }
            }
            None => {}
        }
        let is_ours = tool_name.starts_with("mcp__amark__");
        let home = process::home_dir();
        let folder = cwd.map(std::path::PathBuf::from).unwrap_or_else(|| home.clone());
        let trusted = |cwd: &std::path::Path| git_enabled(app, cwd);
        let shell = cards::shell_tier(tool_name, &input, &folder, &home, &trusted);
        let warning = cards::warning(tool_name, &input, &folder, &home, &trusted);
        // What on the page the call goes to. The approval is bound to it, whether it comes from a
        // card or from an earlier permission, and the call is checked against it when it runs.
        let found = match &target {
            Some(t) if cards::binds_element(tool_name) => card_element(app, tool_name, &input, t.target.tab, &t.url).await,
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
            Some(Ok(())) => Some(("read-only commands".to_owned(), Scope { label: format!("run read-only commands in {name}"), keys: vec![cards::shell_rule(&folder)] })),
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
            self.mutate(app, session_id, |r| r.mark_allowed(tool_use_id, tool_name, &input, used(permission)));
            return approvals::allow_json(&input);
        }
        let mut card = Card {
            warning,
            risks: match &shell {
                Some(Err(why)) => cards::shell_risks(&input, why),
                _ => vec![],
            },
            read_only: matches!(shell, Some(Ok(()))),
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
        let waiting = target.as_ref().map(|t| crate::browser::agent_uses(app, t.target.tab, crate::browser::AgentUse::Waiting));
        // The user sees in the page what the card is about, for as long as it waits.
        let outline = match bound.as_ref().and_then(|b| b.element.as_ref().map(|e| (b.tab, e.r#ref.as_str()))) {
            Some((tab, r#ref)) if !r#ref.is_empty() => Outline::start(app, tab, r#ref).await,
            _ => None,
        };
        let choice = self.ask(app, session_id, offer, tool_name, tool_use_id, &input, card).await;
        drop(outline);
        drop(waiting);
        if matches!(choice, Choice::Once | Choice::Turn | Choice::Session) {
            if is_ours {
                self.approvals.grant(session_id, tool_name, &input, bound);
            }
            if let Some(u) = &visit {
                crate::browser::mark_visited(app, u);
            }
        }
        approvals::decision_for(choice, &input)
    }

    /// Shows an approval card and waits for the user's answer (or for the wait to end).
    #[allow(clippy::too_many_arguments)]
    async fn ask(&self, app: &AppHandle, session_id: &str, offer: Offer, tool_name: &str, tool_use_id: Option<&str>, input: &Value, card: Card) -> Choice {
        let (approval_id, rx) = self.approvals.register(session_id, offer);
        debug_log_line(&format!("# approval requested: {tool_name} ({approval_id})"));
        self.mutate(app, session_id, |r| r.add_approval(&approval_id, tool_name, tool_use_id, input, card));
        // If the request is abandoned (cancelled by the client, dropped), the card must not stay open.
        let mut guard = PendingGuard { app: app.clone(), session_id: session_id.to_owned(), approval_id: approval_id.clone(), answered: false };
        let answer = match tokio::time::timeout(approval_timeout(), rx).await {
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
        self.mutate(app, session_id, |r| r.resolve_approval(&approval_id, status, permission));
        if recorded {
            self.emit_permissions(app, session_id);
        }
        answer.choice
    }

    /// Asks the user whether this chat may read a page of `site` (a tab the agent was never given).
    /// `Ok(())`: this call may run; the answer's permission (the turn, or the chat) is recorded.
    /// The card names the tab, and the call then runs on that tab.
    pub async fn request_site_access(&self, app: &AppHandle, session_id: &str, tool_name: &str, input: &Value, tab: u32, site: &str) -> Result<(), String> {
        let (title, url) = crate::browser::tab_info(app, tab).unwrap_or_default();
        let card = Card {
            tab: Some(CardTab { id: tab, title: cards::plain(&title, 120), url }),
            why: Some(format!("you have not let the agent read {site} in this chat, and the browser panel shares your sign-ins between tabs")),
            ..Default::default()
        };
        let waiting = crate::browser::agent_uses(app, tab, crate::browser::AgentUse::Waiting);
        let answer = self.ask_to_read(app, session_id, tool_name, input, site, card).await;
        drop(waiting);
        answer
    }

    /// As [`Self::request_site_access`], for a page captured earlier: its stored text is read
    /// under the same grant as the live site.
    pub async fn request_capture_access(&self, app: &AppHandle, session_id: &str, tool_name: &str, input: &Value, site: &str, page: &str) -> Result<(), String> {
        let card = Card {
            captured_page: Some(page.to_owned()),
            why: Some(format!("you have not let the agent read {site} in this chat, and this is a stored copy of a page there")),
            ..Default::default()
        };
        self.ask_to_read(app, session_id, tool_name, input, site, card).await
    }

    async fn ask_to_read(&self, app: &AppHandle, session_id: &str, tool_name: &str, input: &Value, site: &str, mut card: Card) -> Result<(), String> {
        if !self.has_session(session_id) {
            return Err("AMark could not match this request to an active chat session, so it cannot ask the user.".into());
        }
        let offer = site_offer(site, self.turn_running(session_id));
        card.site = Some(site.to_owned());
        card.always = offer.always.as_ref().map(|s| s.label.clone());
        card.allow_turn = offer.turn.is_some();
        match self.ask(app, session_id, offer, tool_name, None, input, card).await {
            Choice::Once | Choice::Turn | Choice::Session => Ok(()),
            other => Err(approvals::decision_for(other, input).get("message").and_then(Value::as_str).unwrap_or("The user did not allow this.").to_owned()),
        }
    }

    pub fn answer_approval(&self, app: &AppHandle, approval_id: &str, choice: Choice) -> bool {
        match self.approvals.respond(approval_id, choice) {
            Some(session_id) => {
                self.emit_permissions(app, &session_id);
                true
            }
            None => false,
        }
    }
}

struct PendingGuard {
    app: AppHandle,
    session_id: String,
    approval_id: String,
    answered: bool,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.answered {
            return;
        }
        // Nobody reads the answer any more. One that was already on its way gave nothing: the
        // permission it recorded is taken back, and the card does not stay open.
        let mgr = self.app.state::<Arc<AgentManager>>();
        let id = self.approval_id.clone();
        let changed = mgr.approvals.abandon(&id);
        mgr.mutate(&self.app, &self.session_id, |r| r.resolve_approval(&id, "cancelled", None));
        if let Some(session_id) = changed {
            mgr.emit_permissions(&self.app, &session_id);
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

#[cfg(unix)]
fn kill_group(pid: u32, sig: i32) {
    if pid == 0 {
        return;
    }
    // The child leads its own process group (`process_group(0)`), so this also reaches its tool subprocesses.
    unsafe {
        libc::kill(-(pid as i32), sig);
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
