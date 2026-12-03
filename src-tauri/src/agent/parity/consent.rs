//! Consent for the same call is the same on both paths: asked through the `approve` tool first
//! (`PermissionHook`) or by the MCP server when the call arrives (`ServerSide`). For every tool
//! that can need the user, and every answer: the same cards, never two for one call, never none,
//! the same outcome, and the same permissions afterwards.
//!
//! The providers here run no program: a chat's turn is started and ended by hand and its MCP
//! calls are made in process.

use super::host::{workspace, Reply, World, PAGE};
use crate::agent::host::BoxFuture;
use crate::agent::items::ItemKind;
use crate::agent::manager::{Decision, Outgoing};
use crate::agent::parser::{Parsed, Usage};
use crate::agent::provider::child::ProcessHandle;
use crate::agent::provider::{CliStatus, Connection, ConsentPath, Descriptor, ModelChoice, Provider, ProviderId, Providers, SessionLink, SpawnRequest, UserMessage};
use crate::error::AppResult;
use crate::mcp::auth::Principal;
use crate::mcp::registry::{self, Policy, Route};
use crate::sync::LockExt;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const NAMES: Descriptor = Descriptor { name: "Double", product: "Double", tool: "claude", install_url: "", login_command: "" };

/// A provider without a program.
struct Double {
    id: ProviderId,
    consent: ConsentPath,
    link: Mutex<Option<SessionLink>>,
}

struct Mute;

impl Connection for Mute {
    fn encode(&self, message: &UserMessage) -> String {
        message.text.clone()
    }
    fn send(&self, _encoded: String) -> bool {
        true
    }
    fn interrupt(&self) {}
}

impl Provider for Double {
    fn id(&self) -> ProviderId {
        self.id
    }
    fn descriptor(&self) -> &'static Descriptor {
        &NAMES
    }
    fn consent_path(&self) -> ConsentPath {
        self.consent
    }
    fn models(&self) -> Vec<ModelChoice> {
        vec![ModelChoice::new("default", "Default")]
    }
    fn locate(&self) -> AppResult<PathBuf> {
        Ok(PathBuf::from("/nonexistent/double"))
    }
    fn status(&self) -> BoxFuture<'_, CliStatus> {
        Box::pin(async { CliStatus::default() })
    }
    fn spawn(&self, _request: SpawnRequest, link: SessionLink) -> BoxFuture<'_, AppResult<()>> {
        Box::pin(async move {
            let (exit, exited) = tokio::sync::watch::channel(false);
            // Never reports an exit.
            std::mem::forget(exit);
            link.attach(Arc::new(Mute), ProcessHandle { pid: 0, exited });
            *self.link.lock_safe() = Some(link);
            Ok(())
        })
    }
}

fn provider_id(path: ConsentPath) -> ProviderId {
    match path {
        ConsentPath::PermissionHook => ProviderId::Claude,
        ConsentPath::ServerSide => ProviderId::Codex,
    }
}

/// One chat of the given consent path, with a turn running.
struct Chat {
    world: World,
    double: Arc<Double>,
    path: ConsentPath,
    session: String,
    asked: u32,
    _dir: tempfile::TempDir,
}

impl Chat {
    async fn open(path: ConsentPath) -> Chat {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let double = Arc::new(Double { id: provider_id(path), consent: path, link: Mutex::default() });
        let world = World::start(&root, Providers::new(vec![double.clone()])).await;
        let ws = workspace(&root).display().to_string();
        let session = world.manager().create_session(&world.host, double.id, Some(ws), None).unwrap().id;
        let chat = Chat { world, double, path, session, asked: 0, _dir: dir };
        chat.start_turn().await;
        chat
    }

    async fn start_turn(&self) {
        let message = Outgoing { text: "go".into(), images: vec![], attachments: vec![] };
        self.world.manager().send(&self.world.host, &self.session, message, None).await.unwrap();
    }

    fn link(&self) -> SessionLink {
        self.double.link.lock_safe().clone().expect("the chat has a process")
    }

    fn end_turn(&self) {
        self.link().event(Parsed::Result { session_id: None, is_error: false, subtype: "success".into(), text: String::new(), cost_usd: 0.0, usage: Usage::default(), duration_ms: 0, num_turns: 1 });
    }

    /// A call of an AMark tool the way an agent of this chat's path makes it.
    async fn call(&mut self, tool: &str, input: &Value, replies: &mut VecDeque<Reply>) -> (String, bool) {
        self.asked += 1;
        let (host, principal) = (self.world.host.clone(), Principal::Session(self.session.clone()));
        let name = format!("mcp__amark__{tool}");
        let hook = self.path == ConsentPath::PermissionHook && !registry::allowed_tools().contains(&name);
        let use_id = format!("tu{}", self.asked);
        let (tool, input) = (tool.to_owned(), input.clone());
        let call = async move {
            if hook {
                let ask = json!({"tool_name": name, "input": input, "tool_use_id": use_id});
                let (text, _) = crate::mcp::call_for_test(&host, principal.clone(), "approve", ask).await;
                let decision: Value = serde_json::from_str(&text).unwrap();
                if decision["behavior"] != "allow" {
                    return (decision["message"].as_str().unwrap().to_owned(), true);
                }
            }
            crate::mcp::call_for_test(&host, principal, &tool, input).await
        };
        self.world.during(&self.session, replies, call).await
    }

    /// The agent asks for one of its own tools: through `approve`, or through the provider's link.
    async fn own(&mut self, tool: &str, input: &Value, replies: &mut VecDeque<Reply>) -> (String, bool) {
        let (host, principal) = (self.world.host.clone(), Principal::Session(self.session.clone()));
        let (tool, input) = (tool.to_owned(), input.clone());
        let (path, link) = (self.path, self.link());
        let call = async move {
            match path {
                ConsentPath::PermissionHook => {
                    let ask = json!({"tool_name": tool, "input": input, "tool_use_id": "own"});
                    let (text, _) = crate::mcp::call_for_test(&host, principal, "approve", ask).await;
                    let decision: Value = serde_json::from_str(&text).unwrap();
                    match decision["behavior"].as_str() {
                        Some("allow") => ("allowed".to_owned(), false),
                        _ => (decision["message"].as_str().unwrap().to_owned(), true),
                    }
                }
                ConsentPath::ServerSide => match link.approve(&tool, input, Some("own")).await {
                    Decision::Allow => ("allowed".to_owned(), false),
                    Decision::Deny(message) => (message, true),
                },
            }
        };
        self.world.during(&self.session, replies, call).await
    }

    /// Cards as the user saw them.
    fn cards(&self) -> Vec<Value> {
        self.world
            .items(&self.session)
            .into_iter()
            .filter(|i| i.kind == ItemKind::Approval)
            .map(|i| json!({"name": i.name, "input": i.input, "card": i.card, "status": i.status, "blocked": i.text, "permission": i.permission.map(|p| p.label)}))
            .collect()
    }

    /// Everything that happened, with the chat's folder replaced.
    fn observed(&self, results: &[(String, bool)]) -> Value {
        let permissions: Vec<Value> = self.world.manager().approvals.permissions(&self.session).iter().map(|p| json!({"label": p.label, "until": p.until})).collect();
        // (`accept_gate` only asks the editor whether accepting is allowed at all.)
        let bridged: Vec<Value> = self.world.test.bridged.lock_safe().iter().filter(|b| b["tool"] != "accept_gate").cloned().collect();
        let v = json!({
            "results": results,
            "cards": self.cards(),
            "permissions": permissions,
            "browser": self.world.test.browser.lock_safe().ran.clone(),
            "bridge": bridged,
        });
        let ws = workspace(&self.world.root).display().to_string();
        serde_json::from_str(&v.to_string().replace(&ws, "$WS")).unwrap()
    }
}

/// Every call that can raise a card, and two that look as if they could and do not.
fn calls() -> Vec<(&'static str, Value, usize)> {
    vec![
        ("browser_open", json!({"url": "https://new.example/x"}), 1),
        ("browser_navigate", json!({"url": "https://new.example/x"}), 1),
        ("browser_click", json!({"ref": "a1-e1"}), 1),
        ("browser_type", json!({"ref": "a1-e2", "text": "hi"}), 1),
        ("browser_press", json!({"key": "Enter"}), 1),
        ("browser_select", json!({"ref": "a1-e3", "value": "Express"}), 1),
        ("browser_evaluate", json!({"expression": "document.title"}), 1),
        ("browser_snapshot", json!({}), 1),
        ("browser_screenshot", json!({}), 1),
        ("browser_wait_for", json!({"text": "Order"}), 1),
        ("browser_hover", json!({"ref": "a1-e1"}), 1),
        ("browser_scroll", json!({"dy": 400}), 1),
        ("capture_source", json!({}), 1),
        ("insert_image", json!({"source": "https://img.example/a.png"}), 1),
        ("export_document", json!({"format": "docx"}), 1),
        ("accept_change", json!({"id": "ch1"}), 1),
        ("accept_all", json!({}), 1),
        ("set_baseline", json!({}), 1),
        ("set_baseline_to_git_ref", json!({"rev": "HEAD"}), 1),
        ("git_commit", json!({"message": "Add notes"}), 1),
        // Allowed by the rules: a visited site, a local picture.
        ("browser_navigate", json!({"url": "https://shop.example/next"}), 0),
        ("insert_image", json!({"source": "pictures/a.png"}), 0),
    ]
}

#[test]
fn every_tool_that_can_need_the_user_is_covered() {
    let covered: Vec<&str> = calls().iter().filter(|c| c.2 > 0).map(|c| c.0).collect();
    for t in registry::tools() {
        let needs = t.route != Route::Approve && (matches!(t.policy, Policy::Ask | Policy::Nav | Policy::Source) || crate::mcp::policy::reads_page(t.name));
        assert_eq!(needs, covered.contains(&t.name), "{}: add it to `calls`", t.name);
    }
}

/// One answer, then the same call again in the same turn and once more in the next, each of which
/// is denied if it asks.
async fn answered(path: ConsentPath, tool: &str, input: &Value, choice: &'static str, expected_cards: usize) -> Value {
    let mut chat = Chat::open(path).await;
    chat.world.test.browser.lock_safe().visited.insert(crate::mcp::policy::site_of(PAGE).unwrap());
    let mut results = Vec::new();
    let mut replies: VecDeque<Reply> = [Reply::Answer(choice)].into_iter().take(expected_cards).collect();
    results.push(chat.call(tool, input, &mut replies).await);
    assert!(replies.is_empty(), "{tool} on {path:?}: no card");
    assert_eq!(chat.cards().len(), expected_cards, "{tool} on {path:?}: cards for one call: {:#?}", chat.cards());
    for turn in 0..2 {
        if turn == 1 {
            chat.end_turn();
            chat.start_turn().await;
        }
        let before = chat.cards().len();
        let mut replies: VecDeque<Reply> = [Reply::Answer("deny")].into_iter().collect();
        results.push(chat.call(tool, input, &mut replies).await);
        assert!(chat.cards().len() - before <= 1, "{tool} on {path:?}: two cards for one call");
    }
    chat.observed(&results)
}

#[tokio::test(flavor = "multi_thread")]
async fn both_paths_ask_the_same_and_answer_the_same() {
    for (tool, input, cards) in calls() {
        for choice in ["once", "deny", "turn", "session"] {
            let hook = answered(ConsentPath::PermissionHook, tool, &input, choice, cards).await;
            let server = answered(ConsentPath::ServerSide, tool, &input, choice, cards).await;
            assert_eq!(server, hook, "{tool} answered {choice}");
            if choice == "deny" && cards > 0 {
                assert_eq!(server["results"][0][1], true, "{tool}: a denied call is an error");
                assert!(server["results"][0][0].as_str().unwrap().contains("denied"), "{tool}: {}", server["results"][0]);
            } else {
                assert_eq!(server["results"][0][1], false, "{tool} {choice}: {}", server["results"][0]);
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_agents_own_tools_ask_the_same_on_both_paths() {
    let requests = [
        ("Bash", json!({"command": "ls"})),
        ("Bash", json!({"command": "rm -rf build"})),
        ("Write", json!({"file_path": "notes.md", "content": "new\n"})),
        ("Write", json!({"file_path": "plan.md", "content": "new\n"})),
        ("Write", json!({"file_path": "/etc/hosts", "content": "x"})),
    ];
    for (tool, input) in requests {
        for choice in ["once", "deny", "turn", "session"] {
            let mut seen = Vec::new();
            for path in [ConsentPath::PermissionHook, ConsentPath::ServerSide] {
                let mut chat = Chat::open(path).await;
                // A `propose` file is refused by the policy before anyone is asked.
                let cards = usize::from(input["file_path"] != "plan.md");
                let mut replies: VecDeque<Reply> = [Reply::Answer(choice)].into_iter().take(cards).collect();
                let first = chat.own(tool, &input, &mut replies).await;
                let mut replies: VecDeque<Reply> = [Reply::Answer("deny")].into_iter().collect();
                let second = chat.own(tool, &input, &mut replies).await;
                seen.push(chat.observed(&[first, second]));
            }
            assert_eq!(seen[1], seen[0], "{tool} {input} answered {choice}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_side_approval_is_held_to_its_element_and_ends_with_a_stop() {
    for path in [ConsentPath::PermissionHook, ConsentPath::ServerSide] {
        let mut chat = Chat::open(path).await;
        let mut replies = VecDeque::from([Reply::PageChangesThen("once")]);
        let (text, error) = chat.call("browser_click", &json!({"ref": "a1-e1"}), &mut replies).await;
        assert!(error && text.contains("the page has changed it"), "{path:?}: {text}");
        let mut replies = VecDeque::from([Reply::Stop]);
        let (text, error) = chat.call("git_commit", &json!({"message": "x"}), &mut replies).await;
        assert!(error && text.contains("cancelled"), "{path:?}: {text}");
        assert_eq!(chat.cards().last().unwrap()["status"], "cancelled");
        assert!(chat.world.test.browser.lock_safe().ran.is_empty() && chat.world.test.bridged.lock_safe().is_empty());
    }
}

/// A tool of the agent's own that carries the name of one of AMark's gets none of its shortcuts.
#[tokio::test(flavor = "multi_thread")]
async fn an_agents_own_tool_is_not_taken_for_amarks_by_its_name() {
    let mut chat = Chat::open(ConsentPath::ServerSide).await;
    chat.world.test.browser.lock_safe().visited.insert(crate::mcp::policy::site_of(PAGE).unwrap());
    for (tool, input) in [("insert_image", json!({"source": "pictures/a.png"})), ("browser_navigate", json!({"url": "https://shop.example/next"})), ("mcp__other__insert_image", json!({"source": "a.png"}))] {
        let mut replies = VecDeque::from([Reply::Answer("deny")]);
        let (text, error) = chat.own(tool, &input, &mut replies).await;
        assert!(error && replies.is_empty(), "{tool}: not asked about: {text}");
        let card = chat.cards().last().cloned().unwrap();
        assert!(card["card"]["always"].is_null() && card["card"]["turnScope"].is_null(), "{card}");
    }
}

/// A comment is signed by the agent that wrote it: Claude's name is the window's default, another
/// agent's is told to it.
#[tokio::test(flavor = "multi_thread")]
async fn another_agents_comments_carry_its_name() {
    for (path, name) in [(ConsentPath::PermissionHook, None), (ConsentPath::ServerSide, Some("Double"))] {
        let mut chat = Chat::open(path).await;
        let (text, error) = chat.call("add_comment", &json!({"anchor_text": "hello", "body": "why?"}), &mut VecDeque::new()).await;
        assert!(!error, "{text}");
        let sent = chat.world.test.bridged.lock_safe().last().cloned().unwrap();
        assert_eq!(sent["args"]["_agent"].as_str(), name, "{path:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_side_chat_has_no_second_way_to_be_asked() {
    let hook = Chat::open(ConsentPath::PermissionHook).await;
    let mut server = Chat::open(ConsentPath::ServerSide).await;
    let offered = |c: &Chat| crate::mcp::tools_offered_for_test(&c.world.host, Principal::Session(c.session.clone()));
    assert!(offered(&hook).contains(&"approve"));
    assert!(!offered(&server).contains(&"approve"));
    assert_eq!(offered(&server).len() + 1, offered(&hook).len());
    // Calling it anyway raises nothing and allows nothing.
    let principal = Principal::Session(server.session.clone());
    let ask = json!({"tool_name": "mcp__amark__git_commit", "input": {"message": "x"}});
    let (text, _) = crate::mcp::call_for_test(&server.world.host, principal, "approve", ask).await;
    assert!(text.contains("\"deny\""), "{text}");
    assert!(server.cards().is_empty());
    // The agent asking about its call to AMark's own tool is not a second card: the call's is the one.
    let input = json!({"message": "x"});
    let (text, error) = server.own("mcp__amark__git_commit", &input, &mut VecDeque::new()).await;
    assert!(!error && server.cards().is_empty(), "{text}");
    let mut replies = VecDeque::from([Reply::Answer("deny")]);
    let (_, error) = server.call("git_commit", &input, &mut replies).await;
    assert!(error && server.cards().len() == 1 && server.world.test.bridged.lock_safe().is_empty());
    // A process that was replaced gets nothing.
    let stale = server.link();
    server.world.manager().stop_all(&server.world.host).await;
    assert!(matches!(stale.approve("mcp__amark__git_commit", input, None).await, Decision::Deny(_)));
}
