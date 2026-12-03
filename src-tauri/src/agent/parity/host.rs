//! The scripted app around the agent code: a real database, session manager and MCP server, with a
//! browser panel of one tab and a UI bridge that answer from a script and write down what they
//! were asked.

use crate::agent::host::{AppHost, BoxFuture, Host, Outcome};
use crate::agent::items::{Item, ItemKind};
use crate::agent::manager::AgentManager;
use crate::agent::approvals::{Choice, Target};
use crate::agent::provider::Providers;
use crate::browser::automation::{BrowserError, BrowserOp, Identified, Identity, Picked};
use crate::browser::{AgentUse, ApprovalTarget};
use crate::db::Db;
use crate::mcp::auth::Credentials;
use crate::sources::MayRead;
use crate::sync::LockExt;
use serde_json::{json, Value};
use std::any::Any;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::Url;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub const PAGE: &str = "https://shop.example/order";

/// The one tab of the scripted browser panel.
pub struct FakeBrowser {
    pub url: String,
    /// By ref. The focused element, for a key press, is `a1-e2`.
    pub elements: HashMap<String, Identified>,
    pub visited: HashSet<String>,
    pub ran: Vec<Value>,
}

fn element(r#ref: &str, role: &str, name: &str, kind: &str) -> Identified {
    Identified { role: role.into(), name: name.into(), kind: kind.into(), r#ref: r#ref.into(), doc: "d1".into(), ..Default::default() }
}

impl Default for FakeBrowser {
    fn default() -> Self {
        let elements = [element("a1-e1", "button", "Place order", ""), element("a1-e2", "textbox", "Note", "text"), element("a1-e3", "combobox", "Delivery", "")];
        FakeBrowser { url: PAGE.into(), elements: elements.into_iter().map(|e| (e.r#ref.clone(), e)).collect(), visited: HashSet::new(), ran: Vec::new() }
    }
}

pub struct TestHost {
    db: Db,
    manager: Arc<AgentManager>,
    creds: Arc<Credentials>,
    url: OnceLock<String>,
    events: mpsc::UnboundedSender<(String, Value)>,
    pub browser: Mutex<FakeBrowser>,
    pub bridged: Mutex<Vec<Value>>,
    /// The chats (session ids) whose turn ended, in order (`AppHost::turn_ended`).
    pub turns_ended: Mutex<Vec<String>>,
    /// For each browser call and tab use, the chat it was made for (`by`).
    pub browser_by: Mutex<Vec<Option<String>>>,
}

impl AppHost for TestHost {
    fn db(&self) -> &Db {
        &self.db
    }

    fn emit(&self, event: &str, payload: Value) {
        let _ = self.events.send((event.to_owned(), payload));
    }

    fn agent(&self) -> Arc<AgentManager> {
        self.manager.clone()
    }

    fn mcp_url(&self) -> Option<String> {
        self.url.get().cloned()
    }

    fn credentials(&self) -> Arc<Credentials> {
        self.creds.clone()
    }

    fn approval_target<'a>(&'a self, tool_name: &'a str, input: &'a Value) -> BoxFuture<'a, Option<ApprovalTarget>> {
        let named = input.get("tab").and_then(Value::as_u64);
        let applies = tool_name.starts_with("mcp__amark__browser_") && input.get("new_tab") != Some(&json!(true)) && named.is_none_or(|t| t == 1);
        let url = self.browser.lock_safe().url.clone();
        let target = applies.then(|| ApprovalTarget { target: Target { tab: 1, site: crate::mcp::policy::site_of(&url), element: None }, title: "Order".into(), url });
        Box::pin(async move { target })
    }

    fn tab_page(&self, tab: Option<u32>) -> BoxFuture<'_, Option<(u32, String)>> {
        let page = (tab.unwrap_or(1) == 1).then(|| (1, self.browser.lock_safe().url.clone()));
        Box::pin(async move { page })
    }

    fn tab_info(&self, tab: u32) -> Option<(String, String)> {
        (tab == 1).then(|| ("Order".to_owned(), self.browser.lock_safe().url.clone()))
    }

    fn identify<'a>(&'a self, _tab: u32, r#ref: Option<&'a str>, choice: Option<&'a str>) -> BoxFuture<'a, Identity> {
        let found = self.browser.lock_safe().elements.get(r#ref.unwrap_or("a1-e2")).cloned();
        let identity = match found {
            Some(mut e) => {
                e.option = choice.map(|c| Picked { value: c.to_lowercase(), label: format!("{c} delivery") });
                Identity::Found(Box::new(e))
            }
            None => Identity::Gone,
        };
        Box::pin(async move { identity })
    }

    fn mark<'a>(&'a self, _tab: u32, _ref: &'a str, _mark_id: &'a str, _action: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }

    fn unmark<'a>(&'a self, _tab: u32, _mark_id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    fn agent_uses(&self, _tab: u32, _what: AgentUse, by: Option<&str>) -> Box<dyn Any + Send> {
        self.browser_by.lock_safe().push(by.map(str::to_owned));
        Box::new(())
    }

    fn turn_ended(&self, session: &str) {
        self.turns_ended.lock_safe().push(session.to_owned());
    }

    fn visited_origins(&self) -> HashSet<String> {
        self.browser.lock_safe().visited.clone()
    }

    fn mark_visited(&self, url: &Url) {
        if let Some(origin) = crate::mcp::policy::origin_of(url) {
            self.browser.lock_safe().visited.insert(origin);
        }
    }

    fn run_browser<'a>(&'a self, tab: Option<u32>, op: BrowserOp, by: Option<&'a str>) -> BoxFuture<'a, Result<Value, BrowserError>> {
        self.browser_by.lock_safe().push(by.map(str::to_owned));
        let mut browser = self.browser.lock_safe();
        let op = serde_json::to_value(&op).unwrap_or_default();
        browser.ran.push(json!({"tab": tab.unwrap_or(1), "op": op}));
        if let Some(url) = op.get("url").and_then(Value::as_str) {
            browser.url = url.to_owned();
        }
        let answer = if op["op"] == "screenshot" {
            json!({"tab": 1, "url": browser.url, "png_base64": "AAAA", "width": 1, "height": 1})
        } else {
            json!({"tab": 1, "url": browser.url, "title": "Order", "tree": "- button \"Place order\" [ref=a1-e1]", "text": "Order page", "omitted": []})
        };
        Box::pin(async move { Ok(answer) })
    }

    fn bridge<'a>(&'a self, tool: &'a str, args: Value, _timeout: Duration) -> BoxFuture<'a, Outcome> {
        self.bridged.lock_safe().push(json!({"tool": tool, "args": args}));
        let answer = match tool {
            "read_document" => json!("Path: notes.md (1 line)\n---\nhello"),
            _ => json!({"done": tool}),
        };
        Box::pin(async move { Ok(answer) })
    }

    fn capture_source<'a>(&'a self, _tab: Option<u32>, _may_read: MayRead, by: Option<&'a str>) -> BoxFuture<'a, Outcome> {
        self.browser_by.lock_safe().push(by.map(str::to_owned));
        self.browser.lock_safe().ran.push(json!({"op": "capture"}));
        Box::pin(async { Ok(json!({"id": "src_0000000000000000"})) })
    }

    fn check_sources<'a>(&'a self, _markdown: &'a str, _may_read: MayRead) -> BoxFuture<'a, Outcome> {
        Box::pin(async { Ok(json!({"checked": 0})) })
    }

    fn document_text<'a>(&'a self, _path: Option<&'a Value>) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(async { Ok("hello".to_owned()) })
    }
}

/// Something done once while the first card of a turn waits.
pub type WhileWaiting = Box<dyn FnOnce(&World) -> BoxFuture<'static, ()> + Send>;

/// How the user meets the next card.
#[derive(Debug, Clone, Copy)]
pub enum Reply {
    /// A button: `once`, `turn`, `session`, `deny`.
    Answer(&'static str),
    /// The page renames its order button while the card waits; then the answer.
    PageChangesThen(&'static str),
    /// The user presses Stop instead of answering.
    Stop,
    /// Nobody answers (the card is in `World::left`).
    Leave,
}

/// One run of the app: its folders outlive a restart.
pub struct World {
    pub root: PathBuf,
    pub test: Arc<TestHost>,
    pub host: Host,
    events: mpsc::UnboundedReceiver<(String, Value)>,
    server: CancellationToken,
    seen_cards: HashSet<String>,
    /// Tools whose card, where one comes, is answered "once" without using a reply: for what
    /// some agents ask about and others not (yet).
    pub if_asked: Vec<&'static str>,
    /// The approval ids of the cards left unanswered (`Reply::Leave`).
    pub left: Vec<String>,
}

/// The chat's folder under `root`, with one `propose` file.
pub fn workspace(root: &Path) -> PathBuf {
    let ws = root.join("workspace");
    if !ws.exists() {
        std::fs::create_dir_all(ws.join(".amark")).unwrap();
        std::fs::write(ws.join(crate::policy::POLICY_FILE), "\"plan.md\" = \"propose\"\n").unwrap();
        std::fs::write(ws.join("notes.md"), "old\n").unwrap();
        std::fs::write(ws.join("plan.md"), "the plan\n").unwrap();
    }
    ws
}

impl World {
    pub async fn start(root: &Path, providers: Providers) -> World {
        workspace(root);
        let db = crate::db::open(&root.join("db/amark.db")).unwrap();
        let (tx, events) = mpsc::unbounded_channel();
        let test = Arc::new(TestHost {
            db,
            manager: AgentManager::with_providers(providers),
            creds: Arc::new(Credentials::default()),
            url: OnceLock::new(),
            events: tx,
            browser: Mutex::default(),
            bridged: Mutex::default(),
            turns_ended: Default::default(),
            browser_by: Default::default(),
        });
        let host: Host = test.clone();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        test.url.set(format!("http://127.0.0.1:{port}/mcp")).unwrap();
        let server = CancellationToken::new();
        let router = crate::mcp::router(host.clone(), test.creds.clone(), server.clone(), port);
        let stopping = server.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).with_graceful_shutdown(async move { stopping.cancelled().await }).await;
        });
        World { root: root.to_owned(), test, host, events, server, seen_cards: HashSet::new(), if_asked: Vec::new(), left: Vec::new() }
    }

    pub fn manager(&self) -> Arc<AgentManager> {
        self.host.agent()
    }

    pub fn items(&self, session: &str) -> Vec<Item> {
        self.manager().items(&self.host, session).unwrap()
    }

    /// Ends the agent processes and the server, as quitting the app does.
    pub async fn quit(self) {
        self.manager().stop_all(&self.host).await;
        self.server.cancel();
    }

    /// Handles one event: a new card gets the next reply. Returns the status it reports, if any.
    fn meet(&mut self, session: &str, event: &str, payload: &Value, replies: &mut VecDeque<Reply>) -> Option<String> {
        if payload["sessionId"] != json!(session) {
            return None;
        }
        if event == "agent://status" {
            return payload["status"].as_str().map(str::to_owned);
        }
        if event != "agent://item" {
            return None;
        }
        let item: Item = serde_json::from_value(payload["item"].clone()).unwrap();
        if item.kind != ItemKind::Approval || item.status.as_deref() != Some("pending") {
            return None;
        }
        let id = item.approval_id.clone().unwrap();
        if !self.seen_cards.insert(id.clone()) {
            return None;
        }
        if item.name.as_deref().is_some_and(|n| self.if_asked.contains(&n)) {
            assert!(self.manager().answer_approval(&self.host, &id, Choice::parse("once").unwrap()), "nobody waited for the answer");
            return None;
        }
        let reply = replies.pop_front().unwrap_or_else(|| panic!("a card nobody expected: {:?} {:?}", item.name, item.card));
        let manager = self.manager();
        let choice = match reply {
            Reply::Stop => {
                manager.interrupt(&self.host, session);
                return None;
            }
            Reply::Leave => {
                self.left.push(id);
                return None;
            }
            Reply::Answer(c) => c,
            Reply::PageChangesThen(c) => {
                self.test.browser.lock_safe().elements.get_mut("a1-e1").unwrap().name = "Delete my account".into();
                c
            }
        };
        assert!(manager.answer_approval(&self.host, &id, Choice::parse(choice).unwrap()), "nobody waited for the answer");
        None
    }

    /// Runs `call` to its end, meeting the cards it raises.
    pub async fn during<T>(&mut self, session: &str, replies: &mut VecDeque<Reply>, call: impl Future<Output = T>) -> T {
        tokio::pin!(call);
        let done = async {
            loop {
                tokio::select! {
                    biased;
                    Some((event, payload)) = self.events.recv() => {
                        self.meet(session, &event, &payload, replies);
                    }
                    out = &mut call => return out,
                }
            }
        };
        tokio::time::timeout(turn_timeout(), done).await.expect("the call did not end")
    }

    /// Meets cards (and, once `stop_after` is on screen, presses Stop) until the turn is over.
    /// `while_waiting` runs once, when the first card is up and before it is answered.
    pub async fn until_idle(&mut self, session: &str, replies: &mut VecDeque<Reply>, mut stop_after: Option<&str>, mut while_waiting: Option<WhileWaiting>) {
        loop {
            let (event, payload) = tokio::time::timeout(turn_timeout(), self.events.recv())
                .await
                .unwrap_or_else(|_| panic!("the turn did not end; items: {:#?}", self.items(session)))
                .expect("the app went away");
            if event == "agent://item" && payload["item"]["status"] == json!("pending") {
                if let Some(f) = while_waiting.take() {
                    f(self).await;
                }
            }
            if let Some(text) = stop_after {
                if event == "agent://item" && payload["item"]["text"] == json!(text) && payload["item"]["streaming"] == json!(false) {
                    stop_after = None;
                    self.manager().interrupt(&self.host, session);
                }
            }
            if self.meet(session, &event, &payload, replies).as_deref() == Some("idle") {
                return;
            }
        }
    }
}

/// How long the harness waits for a call or for the next event of a turn: 30 s, or
/// `AMARK_PARITY_TURN_SECS` on a slow machine (a run that ends here is a starved harness, not a
/// result of the scenario).
fn turn_timeout() -> Duration {
    let secs = std::env::var("AMARK_PARITY_TURN_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(30);
    Duration::from_secs(secs)
}
