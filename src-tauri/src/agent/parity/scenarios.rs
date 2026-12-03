//! The scenarios of the parity check (docs/PLAN.md, M8). Each runs for every stub of `stubs()`;
//! the transcript must equal `golden/<name>.json`, and the facts each scenario is about are also
//! asserted here, so that a rewritten golden file cannot quietly lose them.

use super::host::{workspace, Reply, WhileWaiting, World};
use super::{stubs, Stub};
use crate::agent::items::{Item, ItemKind};
use crate::agent::manager::Outgoing;
use crate::agent::provider::Providers;
use crate::agent::store;
use crate::sync::LockExt;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Message {
    text: &'static str,
    replies: Vec<Reply>,
    /// Stop is pressed once this text of the agent is complete.
    stop_after: Option<&'static str>,
    /// Sent while the first card waits: a turn is running, so it must be refused (the window
    /// queues it and sends it later).
    follow_up: Option<&'static str>,
}

/// Tools whose cards a scenario leaves out (see `World::if_asked`).
#[derive(Default, Clone, Copy)]
struct IfAsked(&'static [&'static str]);

enum Step {
    Send(Message),
    /// The app quits and starts again on the same data.
    Restart,
    /// The agent no longer has the conversations it had (its own history was deleted).
    Forget,
}

fn send(text: &'static str, replies: &[Reply]) -> Step {
    Step::Send(Message { text, replies: replies.to_vec(), ..Message::default() })
}

use Reply::{Answer, PageChangesThen, Stop};

fn say(text: &str) -> Value {
    json!({"say": text})
}
fn mcp(tool: &str, input: Value) -> Value {
    json!({"mcp": {"tool": tool, "input": input}})
}
fn shell(command: &str, output: &str) -> Value {
    json!({"own": {"tool": "Bash", "input": {"command": command}, "output": output}})
}
fn write(file: &str, content: &str) -> Value {
    json!({"own": {"tool": "Write", "input": {"file_path": format!("$WS/{file}"), "content": content}, "output": "written", "effect": "write"}})
}
fn click() -> Value {
    mcp("browser_click", json!({"ref": "a1-e1"}))
}

fn replace_paths(v: &mut Value, ws: &str) {
    match v {
        Value::String(s) => *s = s.replace(ws, "$WS"),
        Value::Array(a) => a.iter_mut().for_each(|v| replace_paths(v, ws)),
        Value::Object(o) => o.values_mut().for_each(|v| replace_paths(v, ws)),
        _ => {}
    }
}

fn files(ws: &Path) -> Value {
    let mut out: Vec<(String, String)> = std::fs::read_dir(ws)
        .unwrap()
        .flatten()
        .filter(|e| e.path().is_file())
        .map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(e.path()).unwrap()))
        .collect();
    out.sort();
    Value::Object(out.into_iter().map(|(k, v)| (k, Value::String(v))).collect())
}

/// Whether the chat folds this card into the row of its call. The rule of `renderItems`
/// (`src/features/chat/ItemViews.tsx`), which must stay the same as this: an answered card about
/// a call that has a row is shown in that row (`ToolRow`); a card that waits, a card the edit
/// policy refused (`blocked`) and a card without a row stand where they came.
fn folded(card: &Item) -> bool {
    card.kind == ItemKind::Approval && card.tool_use_id.is_some() && !matches!(card.status.as_deref(), Some("blocked" | "pending"))
}

/// The items in the order the chat shows them: a folded card ([`folded`]) follows its call's row
/// whether it came before or after it, or after the rows of other files of the same change
/// (Codex announces all of those first). Cards of `if_asked` tools are left out.
fn as_shown(items: Vec<Item>, if_asked: &[&str]) -> Vec<Item> {
    let (cards, mut rest): (Vec<Item>, Vec<Item>) = items.into_iter().filter(|i| !(i.kind == ItemKind::Approval && i.name.as_deref().is_some_and(|n| if_asked.contains(&n)))).partition(folded);
    let mut loose = Vec::new();
    for card in cards {
        let row = rest.iter().position(|r| r.kind == ItemKind::Tool && r.tool_use_id == card.tool_use_id);
        match row {
            Some(at) => {
                let after = rest[at + 1..].iter().take_while(|i| folded(i) && i.tool_use_id == card.tool_use_id).count();
                rest.insert(at + 1 + after, card);
            }
            None => loose.push(card),
        }
    }
    // Cards without a row stay where they were among the other items.
    for card in loose {
        let at = rest.iter().position(|i| i.id > card.id).unwrap_or(rest.len());
        rest.insert(at, card);
    }
    rest
}

#[test]
fn a_refusal_stays_where_it_came_as_the_chat_shows_it() {
    let item = |id: i64, kind: ItemKind, status: &str| -> Item { serde_json::from_value(json!({"id": id, "kind": kind, "toolUseId": "t1", "status": status})).unwrap() };
    // A card the policy refused before the agent reported the call's row.
    let items = vec![item(1, ItemKind::Approval, "blocked"), item(2, ItemKind::Tool, "error"), item(3, ItemKind::Approval, "denied")];
    let order: Vec<i64> = as_shown(items, &[]).iter().map(|i| i.id).collect();
    assert_eq!(order, [1, 2, 3], "blocked is never folded; an answered card follows its row");
}

/// What the user would see and what happened, without what may differ between runs or agents.
fn transcript(world: &World, session: &str, ws: &Path, refused: Vec<String>) -> Value {
    let mut tools: HashMap<String, String> = HashMap::new();
    let items: Vec<Value> = as_shown(world.items(session), &world.if_asked)
        .iter()
        .map(|item| {
            assert!(!item.streaming, "nothing streams after the turn: {item:?}");
            let mut v = serde_json::to_value(item).unwrap();
            let o = v.as_object_mut().unwrap();
            for key in ["id", "approvalId", "streaming"] {
                o.remove(key);
            }
            // When a card would expire is a time of day; that it says one is the same for all.
            if item.kind == ItemKind::Approval && item.status.as_deref() != Some("blocked") {
                assert!(o.remove("expiresAt").is_some_and(|e| e.as_i64().is_some_and(|e| e > 0)), "every card says when it expires: {item:?}");
            }
            if let Some(id) = o.get("toolUseId").and_then(Value::as_str).map(str::to_owned) {
                let n = tools.len() + 1;
                let name = tools.entry(id).or_insert_with(|| format!("tool-{n}")).clone();
                o.insert("toolUseId".into(), Value::String(name));
            }
            if let Some(p) = o.get_mut("permission").and_then(Value::as_object_mut) {
                p.remove("id");
            }
            v
        })
        .collect();
    let row = store::session_get(world.host.db(), session).unwrap().unwrap();
    let permissions: Vec<Value> = world.manager().approvals.permissions(session).iter().map(|p| json!({"label": p.label, "until": p.until})).collect();
    let mut v = json!({
        "title": row.title,
        "resumable": row.claude_session_id.is_some(),
        "items": items,
        "refusedWhileWorking": refused,
        "permissions": permissions,
        "files": files(ws),
        "browser": world.test.browser.lock_safe().ran.clone(),
        "bridge": world.test.bridged.lock_safe().clone(),
    });
    replace_paths(&mut v, &ws.display().to_string());
    v
}

async fn play(stub: &dyn Stub, turns: &[Vec<Value>], steps: &[Step], if_asked: IfAsked) -> Value {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let ws = workspace(&root);
    let program = root.join("stub");
    std::fs::create_dir_all(&program).unwrap();
    let script = json!({"turns": turns}).to_string().replace("$WS", &ws.display().to_string());
    std::fs::write(program.join("script.json"), script).unwrap();
    let providers = Providers::new(vec![stub.install(&program)]);
    let mut world = World::start(&root, providers.clone()).await;
    world.if_asked = if_asked.0.to_vec();
    let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
    let refused: Arc<Mutex<Vec<String>>> = Arc::default();
    // What a restart forgets: the browser and bridge records of the run before it.
    let (mut ran, mut bridged) = (Vec::new(), Vec::new());
    for step in steps {
        match step {
            Step::Restart => {
                ran.append(&mut world.test.browser.lock_safe().ran);
                bridged.append(&mut world.test.bridged.lock_safe());
                world.quit().await;
                world = World::start(&root, providers.clone()).await;
                world.if_asked = if_asked.0.to_vec();
            }
            // The stub's own folder (`stub_common.forgotten`).
            Step::Forget => std::fs::write(program.join("forget"), "").unwrap(),
            Step::Send(m) => {
                let manager = world.manager();
                let out = |text: &str| Outgoing { text: text.to_owned(), images: vec![], attachments: vec![] };
                let mut replies: VecDeque<Reply> = m.replies.iter().copied().collect();
                manager.send(&world.host, &session, out(m.text), None).await.unwrap();
                let follow_up = m.follow_up.map(|text| {
                    let (refused, session) = (refused.clone(), session.clone());
                    let f: WhileWaiting = Box::new(move |w: &World| {
                        let (manager, host) = (w.manager(), w.host.clone());
                        let message = out(text);
                        Box::pin(async move {
                            let error = manager.send(&host, &session, message, None).await.expect_err("a second message during a turn");
                            refused.lock_safe().push(error.to_string());
                        })
                    });
                    f
                });
                world.until_idle(&session, &mut replies, m.stop_after, follow_up).await;
                assert!(replies.is_empty(), "{}: cards that never came for the replies {replies:?}: {:#?}", m.text, world.items(&session));
            }
        }
    }
    ran.append(&mut world.test.browser.lock_safe().ran);
    bridged.append(&mut world.test.bridged.lock_safe());
    world.test.browser.lock_safe().ran = ran;
    *world.test.bridged.lock_safe() = bridged;
    let refused = refused.lock_safe().clone();
    let out = transcript(&world, &session, &ws, refused);
    // Usage is shown where the agent reports it; every stub reports tokens.
    assert!(store::session_get(world.host.db(), &session).unwrap().unwrap().last_usage.is_some(), "{}: no usage", stub.id().as_str());
    world.quit().await;
    out
}

/// Runs the scenario for every agent and compares each transcript with the expected one.
async fn scenario(name: &str, turns: Vec<Vec<Value>>, steps: Vec<Step>) -> Value {
    scenario_with(name, turns, steps, IfAsked::default()).await
}

async fn scenario_with(name: &str, turns: Vec<Vec<Value>>, steps: Vec<Step>, if_asked: IfAsked) -> Value {
    let golden = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/agent/parity/golden").join(format!("{name}.json"));
    let bless = std::env::var_os("AMARK_PARITY_BLESS").is_some();
    let mut expected = None;
    for (n, stub) in stubs().iter().enumerate() {
        let got = play(stub.as_ref(), &turns, &steps, if_asked).await;
        if bless && n == 0 {
            std::fs::create_dir_all(golden.parent().unwrap()).unwrap();
            std::fs::write(&golden, serde_json::to_string_pretty(&got).unwrap() + "\n").unwrap();
        }
        let want = expected.get_or_insert_with(|| {
            let text = std::fs::read_to_string(&golden).unwrap_or_else(|e| panic!("{}: {e}", golden.display()));
            serde_json::from_str::<Value>(&text).unwrap()
        });
        assert_eq!(&got, want, "{name} with {}:\n{}", stub.id().as_str(), serde_json::to_string_pretty(&got).unwrap());
    }
    expected.expect("at least one stub")
}

fn of_kind(t: &Value, kind: ItemKind) -> Vec<&Value> {
    let kind = serde_json::to_value(kind).unwrap();
    t["items"].as_array().unwrap().iter().filter(|i| i["kind"] == kind).collect()
}
fn texts(t: &Value, kind: ItemKind) -> Vec<&str> {
    of_kind(t, kind).iter().filter_map(|i| i["text"].as_str()).collect()
}
fn cards(t: &Value) -> Vec<&Value> {
    of_kind(t, ItemKind::Approval)
}
fn statuses<'a>(items: &[&'a Value]) -> Vec<&'a str> {
    items.iter().filter_map(|i| i["status"].as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_answer() {
    let t = scenario("plain_answer", vec![vec![say("Hello from the agent.")]], vec![send("Say hello. Briefly.", &[])]).await;
    assert_eq!(texts(&t, ItemKind::Text), ["Hello from the agent."]);
    assert!(cards(&t).is_empty() && t["resumable"] == true);
}

#[tokio::test(flavor = "multi_thread")]
async fn thinking() {
    let t = scenario("thinking", vec![vec![json!({"think": "Let me look at the notes."}), say("They are short.")]], vec![send("How long are my notes?", &[])]).await;
    assert_eq!(texts(&t, ItemKind::Thinking), ["Let me look at the notes."]);
    assert_eq!(texts(&t, ItemKind::Text), ["They are short."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_amark_tool_with_a_card() {
    let t = scenario(
        "amark_tool_card",
        vec![vec![click(), say("Done.")], vec![click()], vec![click()], vec![click()], vec![click()]],
        vec![
            send("Order it", &[Answer("once")]),
            send("Again", &[Answer("deny")]),
            // This card has no "until the agent finishes" button: such an answer is this call only.
            send("Once more", &[Answer("turn")]),
            send("And keep doing it", &[Answer("session")]),
            send("Last time", &[]),
        ],
    )
    .await;
    let cards = cards(&t);
    assert_eq!(statuses(&cards), ["allowed", "denied", "allowed", "session"]);
    assert_eq!(cards[0]["card"]["element"]["name"], "Place order");
    assert!(cards[0]["card"]["always"].is_string() && cards[0]["card"]["turnScope"].is_null() && cards[0]["card"]["warning"].is_null());
    let rows = of_kind(&t, ItemKind::Tool);
    assert_eq!(statuses(&rows), ["done", "error", "done", "done", "done"]);
    assert!(rows[4]["permission"]["label"].is_string(), "the held permission is named on its row");
    assert_eq!(t["browser"].as_array().unwrap().len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn reading_a_site_until_the_agent_finishes() {
    let read = || mcp("browser_snapshot", json!({}));
    let t = scenario("site_read", vec![vec![read(), read()], vec![read()]], vec![send("What does the page say?", &[Answer("once")]), send("And now?", &[Answer("deny")])]).await;
    let cards = cards(&t);
    assert_eq!(statuses(&cards), ["allowed", "denied"], "one card per turn");
    assert_eq!((&cards[0]["card"]["site"], &cards[0]["card"]["allowTurn"]), (&json!("https://shop.example"), &json!(true)));
}

/// One rule for every agent: a command in AMark's read-only tier runs without a card, anything
/// else asks each time (docs/SECURITY.md, "Shell tier rules").
#[tokio::test(flavor = "multi_thread")]
async fn shell_read_only_tier_and_an_elevated_command() {
    let t = scenario(
        "shell_tiers",
        vec![vec![shell("ls", "notes.md"), shell("ls -a", ". .. notes.md"), shell("cat notes.md", "old"), shell("rm -rf build", "removed")], vec![shell("ls", "notes.md"), shell("touch made", "")]],
        vec![send("Look around", &[Answer("turn"), Answer("deny")]), send("Again", &[Answer("once")])],
    )
    .await;
    let cards = cards(&t);
    assert_eq!(statuses(&cards), ["allowed", "denied", "allowed"], "one card per command outside the tier, none inside it");
    let asked: Vec<&str> = cards.iter().filter_map(|c| c["input"]["command"].as_str()).collect();
    assert_eq!(asked, ["cat notes.md", "rm -rf build", "touch made"]);
    for card in &cards {
        assert!(card["card"]["warning"].is_string() && card["card"]["turnScope"].is_null() && card["card"]["always"].is_null(), "{card}");
        assert!(card["permission"].is_null(), "nothing is remembered for a command: {card}");
    }
    let rows = of_kind(&t, ItemKind::Tool);
    assert_eq!(statuses(&rows), ["done", "done", "done", "error", "done", "done"]);
    let ran: Vec<&str> = rows.iter().filter_map(|r| r["input"]["command"].as_str()).collect();
    assert_eq!(ran, ["ls", "ls -a", "cat notes.md", "rm -rf build", "ls", "touch made"], "every command has its row");
    assert!(t["permissions"].as_array().unwrap().is_empty());
}

/// A web search asks nobody, for every agent: it sends a query and opens no page.
#[tokio::test(flavor = "multi_thread")]
async fn a_web_search_runs_without_a_card() {
    let search = json!({"own": {"tool": "WebSearch", "input": {"query": "amark markdown editor"}, "output": ""}});
    let t = scenario("web_search", vec![vec![search, say("Found it.")]], vec![send("Look it up", &[])]).await;
    assert!(cards(&t).is_empty());
    let rows = of_kind(&t, ItemKind::Tool);
    assert_eq!(statuses(&rows), ["done"]);
    assert_eq!((rows[0]["name"].as_str(), rows[0]["input"]["query"].as_str()), (Some("WebSearch"), Some("amark markdown editor")));
    assert_eq!(rows[0]["result"], "Searched the web for \u{201c}amark markdown editor\u{201d}.", "AMark's own line, whatever the agent");
}

#[tokio::test(flavor = "multi_thread")]
async fn writes_to_a_direct_and_to_a_propose_file() {
    let t = scenario(
        "file_writes",
        vec![vec![write("notes.md", "new\n"), write("notes.md", "newer\n"), write("plan.md", "changed\n")], vec![write("notes.md", "last\n")]],
        vec![send("Update the files", &[Answer("turn")]), send("Once more", &[Answer("deny")])],
    )
    .await;
    assert_eq!(t["files"]["notes.md"], "newer\n");
    assert_eq!(t["files"]["plan.md"], "the plan\n", "a propose file is not written");
    let cards = cards(&t);
    assert_eq!(statuses(&cards), ["allowed", "blocked", "denied"]);
    assert_eq!(cards[0]["card"]["file"]["name"], "notes.md");
    assert!(cards[1]["card"].is_null() && cards[1]["text"].as_str().unwrap().contains("propose_edit"));
    let rows = of_kind(&t, ItemKind::Tool);
    assert_eq!(rows[2]["result"], cards[1]["text"], "the agent is told what the row says");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_click_is_bound_to_the_element_of_its_card() {
    let t = scenario("bound_click", vec![vec![click()]], vec![send("Order it", &[PageChangesThen("once")])]).await;
    assert_eq!(statuses(&cards(&t)), ["allowed"]);
    let row = of_kind(&t, ItemKind::Tool)[0];
    assert_eq!(row["status"], "error");
    assert!(row["result"].as_str().unwrap().contains("the page has changed it"), "{row}");
    assert!(t["browser"].as_array().unwrap().is_empty(), "nothing was clicked");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_interrupt() {
    let wait = || json!({"wait_interrupt": true});
    let t = scenario(
        "interrupt",
        vec![vec![say("Working on it"), wait()], vec![click(), wait()], vec![say("Still here.")]],
        vec![Step::Send(Message { text: "Take your time", stop_after: Some("Working on it"), ..Message::default() }), send("Order it", &[Stop]), send("Are you there?", &[])],
    )
    .await;
    assert_eq!(texts(&t, ItemKind::Notice), ["Stopped.", "Stopped."]);
    assert!(texts(&t, ItemKind::Error).is_empty());
    assert_eq!(statuses(&cards(&t)), ["cancelled"]);
    assert_eq!(texts(&t, ItemKind::Text), ["Working on it", "Still here."]);
    assert!(t["browser"].as_array().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_follow_up_waits_for_the_running_turn() {
    let t = scenario(
        "follow_up",
        vec![vec![click(), say("First done.")], vec![say("Second done.")]],
        vec![Step::Send(Message { text: "Order it", replies: vec![Answer("once")], follow_up: Some("And then?"), ..Message::default() }), send("And then?", &[])],
    )
    .await;
    assert_eq!(t["refusedWhileWorking"].as_array().unwrap().len(), 1);
    assert_eq!(texts(&t, ItemKind::User), ["Order it", "And then?"]);
    assert_eq!(texts(&t, ItemKind::Text), ["First done.", "Second done."]);
}

#[tokio::test(flavor = "multi_thread")]
async fn resume_after_a_restart() {
    let t = scenario(
        "resume",
        vec![vec![say("I will remember."), json!({"say_resumed": true})], vec![json!({"say_resumed": true})]],
        vec![send("Remember this", &[]), Step::Restart, send("Do you still?", &[])],
    )
    .await;
    assert_eq!(texts(&t, ItemKind::Text), ["I will remember.", "resumed: no", "resumed: yes"]);
    assert!(texts(&t, ItemKind::Error).is_empty() && texts(&t, ItemKind::Notice).is_empty());
}

fn read(file: &str, output: &str) -> Value {
    json!({"own": {"tool": "Read", "input": {"file_path": format!("$WS/{file}")}, "output": output}})
}
fn edit(file: &str, old: &str, new: &str) -> Value {
    json!({"tool": "Edit", "input": {"file_path": format!("$WS/{file}"), "old_string": old, "new_string": new}, "output": "edited", "effect": "edit"})
}
fn new_file(file: &str, content: &str) -> Value {
    json!({"tool": "Write", "input": {"file_path": format!("$WS/{file}"), "content": content}, "output": "written", "effect": "write"})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_read() {
    let t = scenario("read", vec![vec![read("notes.md", "     1\told"), say("It says old.")]], vec![send("What is in my notes?", &[])]).await;
    let rows = of_kind(&t, ItemKind::Tool);
    assert_eq!((rows.len(), rows[0]["name"].as_str(), rows[0]["status"].as_str()), (1, Some("Read"), Some("done")));
    assert_eq!(rows[0]["result"], "Read $WS/notes.md.", "AMark's words, whatever the agent reported");
    assert!(cards(&t).is_empty(), "a plain read is not asked about");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_of_several_files() {
    let t = scenario(
        "multi_file_change",
        vec![vec![json!({"change": [new_file("draft.md", "draft\n"), edit("notes.md", "old\n", "new\n")]}), say("Both changed.")]],
        vec![send("Start a draft and update the notes", &[Answer("turn")])],
    )
    .await;
    assert_eq!((t["files"]["draft.md"].as_str(), t["files"]["notes.md"].as_str()), (Some("draft\n"), Some("new\n")));
    let rows = of_kind(&t, ItemKind::Tool);
    assert_eq!(rows.iter().map(|r| r["name"].as_str().unwrap()).collect::<Vec<_>>(), ["Write", "Edit"]);
    assert_eq!(rows.iter().map(|r| r["result"].as_str().unwrap()).collect::<Vec<_>>(), ["Wrote $WS/draft.md.", "Edited $WS/notes.md."]);
    assert_eq!(statuses(&cards(&t)), ["allowed"], "one card: its answer covered the other file");
    assert!(rows[1]["permission"].is_object());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delete_and_a_move() {
    let t = scenario(
        "delete_and_move",
        vec![
            vec![json!({"own": new_file("draft.md", "draft\n")})],
            vec![json!({"delete": "$WS/draft.md"}), json!({"move": ["$WS/notes.md", "$WS/kept.md"]}), say("Tidied.")],
            vec![json!({"delete": "$WS/kept.md"})],
        ],
        vec![send("Start a draft", &[Answer("once")]), send("Remove the draft and rename the notes", &[Answer("once"), Answer("once")]), send("Remove them", &[Answer("deny")])],
    )
    .await;
    assert_eq!(t["files"].as_object().unwrap().keys().collect::<Vec<_>>(), ["kept.md", "plan.md"]);
    let rows = of_kind(&t, ItemKind::Tool);
    let commands: Vec<&str> = rows[1..].iter().map(|r| r["input"]["command"].as_str().unwrap()).collect();
    assert_eq!(commands, ["rm -- $WS/draft.md", "mv -- $WS/notes.md $WS/kept.md", "rm -- $WS/kept.md"], "the commands that do it, as Claude Code runs them");
    assert_eq!(statuses(&rows[1..]), ["done", "done", "error"]);
    assert_eq!((rows[1]["result"].as_str(), rows[2]["result"].as_str()), (Some(""), Some("")));
    let cards = cards(&t);
    assert!(cards[1]["card"]["warning"].is_string(), "a delete is never a read-only command");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_agent_dies_in_the_middle_of_a_turn() {
    let t = scenario(
        "crash",
        vec![vec![say("Starting."), json!({"crash": 3})], vec![json!({"say_resumed": true})]],
        vec![send("Do it", &[]), send("Are you back?", &[])],
    )
    .await;
    assert_eq!(texts(&t, ItemKind::Error), ["The agent process ended unexpectedly (exit code 3)."], "one error, in AMark's words, whatever the agent");
    assert_eq!(texts(&t, ItemKind::Text), ["Starting.", "resumed: yes"], "the next message continues the conversation");
}

/// The agent lost the conversation the chat continues: the message is not sent into a new
/// conversation that never saw the earlier one; the chat says so in the same words for every
/// agent, and the next message starts a new conversation.
#[tokio::test(flavor = "multi_thread")]
async fn a_conversation_the_agent_lost() {
    let t = scenario(
        "conversation_lost",
        vec![vec![say("I will remember.")], vec![json!({"say_resumed": true})]],
        vec![send("Remember this", &[]), Step::Restart, Step::Forget, send("Do you still?", &[]), send("Do you still?", &[])],
    )
    .await;
    assert_eq!(texts(&t, ItemKind::Error), [crate::agent::provider::CONVERSATION_LOST], "one error, the same words for every agent");
    assert!(texts(&t, ItemKind::Notice).is_empty());
    assert_eq!(texts(&t, ItemKind::User), ["Remember this", "Do you still?", "Do you still?"]);
    // Had the second message reached the agent, it would have played the second turn.
    assert_eq!(texts(&t, ItemKind::Text), ["I will remember.", "resumed: no"], "the message after the error starts a new conversation");
    assert_eq!(t["resumable"], true, "the new conversation is kept");
}

/// An agent writes more than AMark reads as one message (`child::MAX_FRAME`) without a line end:
/// AMark keeps no more of it, ends the process, the turn ends with one error in the same words
/// for every agent, and the next message continues the conversation.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_too_large_to_read() {
    let t = scenario(
        "too_large",
        vec![vec![say("Starting."), json!({"flood": true})], vec![json!({"say_resumed": true})]],
        vec![send("Do it", &[]), send("Are you back?", &[])],
    )
    .await;
    assert_eq!(texts(&t, ItemKind::Error), [crate::agent::provider::child::TOO_LARGE]);
    assert_eq!(texts(&t, ItemKind::Text), ["Starting.", "resumed: yes"]);
}

/// A change of several files where the edit policy refuses one: the refusal stands where it came,
/// as the chat shows it (`renderItems` in `ItemViews.tsx`: a `blocked` card is never folded into
/// a row), and that is right after the refused call's row for every agent, though Codex announces
/// every file of a patch before its first card and Claude Code makes one call at a time.
///
/// Not a golden transcript: Codex's patch is one call that is applied whole or not at all, so the
/// file the policy allows is not written by Codex (its row says why) and is by the others.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_of_several_files_with_one_refused_by_the_policy() {
    let turns = vec![vec![json!({"change": [new_file("draft.md", "draft\n"), edit("plan.md", "the plan\n", "a new plan\n")]}), say("One changed.")]];
    let mut shown = Vec::new();
    for stub in stubs() {
        let t = play(stub.as_ref(), &turns, &[send("Start a draft and change the plan", &[])], IfAsked(&["Write"])).await;
        assert_eq!(t["files"]["plan.md"], "the plan\n", "{}", stub.id().as_str());
        let items = t["items"].as_array().unwrap();
        let order: Vec<String> = items.iter().map(|i| format!("{} {}", i["kind"].as_str().unwrap(), i["name"].as_str().unwrap_or(""))).collect();
        let edit = &items[2];
        assert_eq!(items[3]["status"], "blocked");
        assert_eq!((&edit["status"], &edit["result"]), (&json!("error"), &items[3]["text"]), "{}: the row says what the refusal says", stub.id().as_str());
        shown.push((stub.id().as_str(), order));
    }
    for (id, order) in &shown {
        assert_eq!(order, &["user ", "tool Write", "tool Edit", "approval Edit", "text "], "{id}: the refusal right after its row, before the answer");
    }
}
