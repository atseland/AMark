//! The Gemini stub: a `gemini` that speaks the Agent Client Protocol as Gemini CLI does, run by
//! the real Gemini provider (the generic ACP client with its dialect). Below, what only this
//! protocol needs checking: the briefing, a lost conversation, and writes nobody asked about.

use super::claude::write_python_stub;
use super::host::{workspace, Reply, World};
use super::Stub;
use crate::agent::items::ItemKind;
use crate::agent::manager::Outgoing;
use crate::agent::provider::gemini::Gemini;
use crate::agent::provider::{Provider, ProviderId, Providers};
use crate::agent::store;
use crate::sync::LockExt;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct GeminiStub;

impl Stub for GeminiStub {
    fn id(&self) -> ProviderId {
        ProviderId::Gemini
    }

    fn install(&self, dir: &Path) -> Arc<dyn Provider> {
        Arc::new(Gemini::with_binary(write_python_stub(dir, "gemini", include_str!("stub_gemini.py"))))
    }
}

struct Chat {
    world: World,
    session: String,
    ws: PathBuf,
    program: PathBuf,
    providers: Providers,
    _dir: tempfile::TempDir,
}

impl Chat {
    async fn open(turns: Value) -> Chat {
        Chat::open_with(turns, Gemini::with_binary).await
    }

    async fn open_with(turns: Value, provider: impl FnOnce(PathBuf) -> Gemini) -> Chat {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = workspace(&root);
        let program = root.join("stub");
        std::fs::create_dir_all(&program).unwrap();
        std::fs::write(program.join("script.json"), json!({"turns": turns}).to_string().replace("$WS", &ws.display().to_string())).unwrap();
        let providers = Providers::new(vec![Arc::new(provider(write_python_stub(&program, "gemini", include_str!("stub_gemini.py"))))]);
        let world = World::start(&root, providers.clone()).await;
        let session = world.manager().create_session(&world.host, ProviderId::Gemini, Some(ws.display().to_string()), None).unwrap().id;
        Chat { world, session, ws, program, providers, _dir: dir }
    }

    async fn send(&mut self, text: &str, replies: &[Reply]) {
        let message = Outgoing { text: text.into(), images: vec![], attachments: vec![] };
        self.world.manager().send(&self.world.host, &self.session, message, None).await.unwrap();
        let mut replies: VecDeque<Reply> = replies.iter().copied().collect();
        self.world.until_idle(&self.session, &mut replies, None, None).await;
        assert!(replies.is_empty(), "cards that never came: {:#?}", self.world.items(&self.session));
    }

    async fn restart(mut self) -> Chat {
        let root = self.world.root.clone();
        self.world.quit().await;
        self.world = World::start(&root, self.providers.clone()).await;
        self
    }

    fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.program.join("log.jsonl")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    fn texts(&self, kind: ItemKind) -> Vec<String> {
        self.world.items(&self.session).into_iter().filter(|i| i.kind == kind).filter_map(|i| i.text).collect()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_briefing_leads_the_first_message_of_a_conversation_only() {
    let mut chat = Chat::open(json!([[{"say": "one"}], [{"say": "two"}], [{"say": "three"}]])).await;
    chat.send("first", &[]).await;
    chat.send("second", &[]).await;
    let mut chat = chat.restart().await;
    chat.send("third", &[]).await;
    let prompts: Vec<Value> = chat.log().into_iter().filter_map(|l| l.get("prompt").cloned()).collect();
    assert_eq!(prompts[0], json!([{"type": "text", "text": crate::agent::briefing::BRIEFING}, {"type": "text", "text": "first"}]));
    assert_eq!(prompts[1], json!([{"type": "text", "text": "second"}]));
    assert_eq!(prompts[2], json!([{"type": "text", "text": "third"}]), "not again when the conversation is loaded");
    assert_eq!(chat.texts(ItemKind::Text), ["one", "two", "three"], "the replayed history is not shown again");
    let argv: Vec<Value> = chat.log().into_iter().filter_map(|l| l.get("argv").cloned()).collect();
    let rules = argv[0][2].as_str().unwrap().to_owned();
    assert_eq!(argv[0], json!(["--acp", "--admin-policy", rules, "--approval-mode", "default", "--allowed-mcp-server-names", "amark", "--extensions", "none", "--skip-trust"]));
    assert_ne!(argv[0][2], argv[1][2], "the rules are written anew for every process");
    let offered = chat.log().into_iter().find_map(|l| l.get("initialize").cloned()).unwrap();
    assert_eq!(offered["clientCapabilities"], json!({"fs": {"readTextFile": true, "writeTextFile": true}, "terminal": false}));
    chat.world.quit().await;
    assert!(!Path::new(&rules).exists() && !Path::new(argv[1][2].as_str().unwrap()).exists(), "the rules go with the process");
}

/// What only ACP has: the history replayed by `session/load`. The rest of a lost conversation is
/// the golden scenario `conversation_lost`, for every agent.
#[tokio::test(flavor = "multi_thread")]
async fn a_conversation_gemini_lost_is_not_replaced_by_a_new_one_unasked() {
    let mut chat = Chat::open(json!([[{"say": "one"}], [{"say_resumed": true}]])).await;
    chat.send("first", &[]).await;
    std::fs::write(chat.program.join("forget"), "").unwrap();
    let mut chat = chat.restart().await;
    chat.send("second", &[]).await;
    assert_eq!(chat.texts(ItemKind::Error), [crate::agent::provider::CONVERSATION_LOST]);
    assert_eq!(answers(&chat, "prompt").len(), 1, "the second message went nowhere");
    assert!(store::session_get(chat.world.host.db(), &chat.session).unwrap().unwrap().claude_session_id.is_none());
    chat.send("second", &[]).await;
    assert_eq!(chat.texts(ItemKind::Text), ["one", "resumed: no"]);
    let last = answers(&chat, "prompt").pop().unwrap();
    assert_eq!(last[0]["text"], crate::agent::briefing::BRIEFING, "a new conversation is told about AMark");
    assert!(store::session_get(chat.world.host.db(), &chat.session).unwrap().unwrap().claude_session_id.is_some());
    chat.world.quit().await;
}

fn answers(chat: &Chat, key: &str) -> Vec<Value> {
    chat.log().into_iter().filter_map(|l| l.get(key).cloned()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_write_nobody_asked_about_is_asked_about_and_held_to_the_policy() {
    let write = |file: &str, content: &str| json!({"fs": {"method": "fs/write_text_file", "params": {"path": format!("$WS/{file}"), "content": content}}});
    let private = crate::private_data::places()[0].join("amark.db");
    let mut chat = Chat::open(json!([
        [write("notes.md", "one\n")],
        [write("notes.md", "two\n")],
        [write("plan.md", "changed\n")],
        [{"fs": {"method": "fs/read_text_file", "params": {"path": private}}}, {"fs": {"method": "fs/write_text_file", "params": {"path": private, "content": "x"}}}],
        [{"fs": {"method": "fs/read_text_file", "params": {"path": "$WS/plan.md"}}}],
    ]))
    .await;
    chat.send("write", &[Reply::Answer("once")]).await;
    chat.send("again", &[Reply::Answer("deny")]).await;
    chat.send("protected", &[]).await;
    chat.send("private", &[]).await;
    chat.send("read", &[]).await;
    assert_eq!(std::fs::read_to_string(chat.ws.join("notes.md")).unwrap(), "one\n");
    assert_eq!(std::fs::read_to_string(chat.ws.join("plan.md")).unwrap(), "the plan\n");
    let a = answers(&chat, "answered");
    assert_eq!(a[0]["result"], json!({}));
    assert!(a[1]["error"]["message"].as_str().unwrap().contains("denied"), "{}", a[1]);
    assert!(a[2]["error"]["message"].as_str().unwrap().contains("propose_edit"), "{}", a[2]);
    assert_eq!((&a[3]["error"]["message"], &a[4]["error"]["message"]), (&json!(crate::agent::provider::acp::files::PRIVATE), &json!(crate::agent::provider::acp::files::PRIVATE)));
    assert_eq!(a[5]["result"]["content"], "the plan\n", "a protected file may be read");
    let items = chat.world.items(&chat.session);
    let cards: Vec<&str> = items.iter().filter(|i| i.kind == ItemKind::Approval).filter_map(|i| i.status.as_deref()).collect();
    assert_eq!(cards, ["allowed", "denied", "blocked"]);
    let rows: Vec<(&str, &str)> = items.iter().filter(|i| i.kind == ItemKind::Tool).map(|i| (i.name.as_deref().unwrap(), i.status.as_deref().unwrap())).collect();
    assert_eq!(rows, [("Write", "done"), ("Write", "error"), ("Write", "error")]);
    chat.world.quit().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn permission_requests_follow_amarks_rules() {
    let ask = |id: &str, kind: &str, file: &str| json!({"permission": {"toolCallId": id, "title": format!("{kind} {file}"), "kind": kind, "locations": [{"path": format!("$WS/{file}")}]}});
    let mut chat = Chat::open(json!([
        [ask("a", "read", "notes.md")],
        [ask("b", "delete", "plan.md")],
        [ask("c", "delete", "notes.md")],
        [{"permission": {"toolCallId": "d", "title": "remove it all", "kind": "execute", "rawInput": {"command": "rm -rf build"}}}],
        [{"unreported_mcp": {"tool": "browser_click", "input": {"ref": "a1-e1"}}}],
        // A change that names another file than the one it says it is about.
        [{"permission": {"toolCallId": "e", "title": "edit", "kind": "edit", "locations": [{"path": "$WS/notes.md"}], "content": [{"type": "diff", "path": "$WS/plan.md", "oldText": "the plan\n", "newText": "x\n"}]}}],
        // A command in another folder that writes a protected file by a path from there.
        [{"permission": {"toolCallId": "f", "title": "write", "kind": "execute", "rawInput": {"command": "echo x > ../plan.md", "dir_path": "sub"}}}],
    ]))
    .await;
    chat.send("read", &[]).await;
    chat.send("delete a protected file", &[]).await;
    chat.send("delete", &[Reply::Answer("deny")]).await;
    chat.send("stop me", &[Reply::Stop]).await;
    chat.send("click", &[Reply::Answer("once")]).await;
    chat.send("sleight", &[]).await;
    std::fs::create_dir_all(chat.ws.join("sub")).unwrap();
    chat.send("elsewhere", &[]).await;
    let chosen: Vec<Value> = answers(&chat, "permission").into_iter().map(|o| o.get("optionId").cloned().unwrap_or_else(|| o["outcome"].clone())).collect();
    assert_eq!(chosen, [json!("proceed_once"), json!("cancel"), json!("cancel"), json!("cancelled"), json!("cancel"), json!("cancel")]);
    let items = chat.world.items(&chat.session);
    let cards: Vec<(&str, &str)> = items.iter().filter(|i| i.kind == ItemKind::Approval).map(|i| (i.name.as_deref().unwrap(), i.status.as_deref().unwrap())).collect();
    assert_eq!(cards, [("Write", "blocked"), ("Bash", "denied"), ("Bash", "cancelled"), ("mcp__amark__browser_click", "allowed"), ("Write", "blocked")]);
    let refused = items.iter().rfind(|i| i.kind == ItemKind::Tool && i.name.as_deref() == Some("Bash")).unwrap();
    assert!(refused.result.as_deref().unwrap().contains("plan.md"), "{refused:?}");
    // A delete is the command that does it, as with Claude and Codex.
    let delete = items.iter().find(|i| i.kind == ItemKind::Approval && i.input.as_ref().and_then(|v| v["command"].as_str()).is_some_and(|c| c.starts_with("rm -- ") && c.ends_with("/notes.md"))).unwrap();
    let card = delete.card.as_ref().unwrap();
    assert!(card.always.is_none() && card.turn_scope.is_none(), "{card:?}");
    let clicks: Vec<_> = items.iter().filter(|i| i.name.as_deref() == Some("mcp__amark__browser_click") && i.kind == ItemKind::Tool).collect();
    assert_eq!(clicks.len(), 1, "one row, whoever told first: {clicks:#?}");
    assert_eq!((clicks[0].input.as_ref(), clicks[0].status.as_deref()), (Some(&json!({"ref": "a1-e1"})), Some("done")));
    assert!(chat.texts(ItemKind::Error).is_empty());
    chat.world.quit().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_that_needs_a_sign_in_says_how() {
    let mut chat = Chat::open(json!([])).await;
    let stub = chat.program.join("gemini");
    let source = std::fs::read_to_string(&stub).unwrap().replace(
        "    elif method == \"session/new\":\n",
        "    elif method == \"session/new\":\n        send({\"id\": line[\"id\"], \"error\": {\"code\": -32000, \"message\": \"Gemini API key is missing or not configured.\"}})\n    elif method == \"never\":\n",
    );
    std::fs::write(&stub, source).unwrap();
    chat.send("first", &[]).await;
    let errors = chat.texts(ItemKind::Error);
    assert_eq!(errors, ["Gemini CLI is not signed in. Run `gemini` once in Terminal to sign in, or set GEMINI_API_KEY. (Gemini API key is missing or not configured.)"]);
    chat.world.quit().await;
}

fn manager_items(host: &crate::agent::host::Host, session: &str) -> Vec<crate::agent::items::Item> {
    host.agent().items(host, session).unwrap()
}

/// Gemini CLI gives up on an MCP call after 10 minutes, whatever AMark asks for. When its client
/// says so (`notifications/cancelled`, which the MCP SDK it uses sends on a timeout), the card is
/// withdrawn: an answer given afterwards finds no card and nothing runs. When the request is only
/// dropped, the card stays for as long as the turn runs, and an answer then runs the call the card
/// describes although the agent no longer waits for the result (docs/SECURITY.md, "Consent paths").
#[tokio::test(flavor = "multi_thread")]
async fn a_card_the_agent_gave_up_on_is_withdrawn_when_it_says_so() {
    use crate::agent::approvals::Choice;
    for tell in [true, false] {
        let chat = Chat::open(json!([[{"mcp_abandon": {"tool": "git_commit", "input": {"message": "x"}, "after": 1.0, "tell": tell}}, {"wait_interrupt": true}]])).await;
        let (manager, host) = (chat.world.manager(), chat.world.host.clone());
        manager.send(&host, &chat.session, Outgoing { text: "commit".into(), images: vec![], attachments: vec![] }, None).await.unwrap();
        let (shown, session) = (host.clone(), chat.session.clone());
        let card = move |status: &str| manager_items(&shown, &session).into_iter().find(|i| i.kind == ItemKind::Approval && i.status.as_deref() == Some(status));
        let mut waited = 0;
        while card("pending").is_none() && waited < 100 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            waited += 1;
        }
        let pending = card("pending").expect("the card of the call");
        let id = pending.approval_id.clone().unwrap();
        // The stub's client has given up by now.
        tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
        if tell {
            assert!(card("cancelled").is_some() && card("pending").is_none(), "{:#?}", chat.world.items(&chat.session));
            assert!(!manager.answer_approval(&host, &id, Choice::Once), "an answer after the agent gave up finds no card");
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            assert!(chat.world.test.bridged.lock_safe().is_empty(), "nothing ran");
        } else {
            assert!(card("pending").is_some(), "a dropped request alone does not withdraw the card");
        }
        manager.interrupt(&host, &chat.session);
        // (Not `until_idle`: it takes every card it sees for one to answer.)
        let mut waited = 0;
        while !chat.texts(ItemKind::Notice).iter().any(|n| n == "Stopped.") && waited < 200 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            waited += 1;
        }
        assert_eq!(chat.texts(ItemKind::Notice), ["Stopped."]);
        // The end of the turn withdraws whatever still waited.
        assert!(card("pending").is_none());
        assert!(!manager.answer_approval(&host, &id, Choice::Once));
        assert!(chat.world.test.bridged.lock_safe().is_empty());
        chat.world.quit().await;
    }
}

/// The real Gemini CLI, run by the provider against AMark's real MCP server, with a model that is
/// a script on 127.0.0.1 and a home folder of its own: no account, nothing of the user's is read
/// or written by it. Opt in with the program's path:
/// `AMARK_REAL_GEMINI=/path/to/gemini cargo test real_gemini -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Gemini CLI: set AMARK_REAL_GEMINI"]
async fn real_gemini_with_a_scripted_model() {
    use std::io::BufRead;
    use std::os::unix::fs::PermissionsExt;
    let real = std::env::var("AMARK_REAL_GEMINI").expect("AMARK_REAL_GEMINI names a gemini program");
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let ws = workspace(&root);
    let home = root.join("home");
    // The user's own Gemini settings say: ask about nothing (M8 Security). AMark's rules outrank
    // them, so every card below still comes.
    std::fs::create_dir_all(home.join(".gemini/policies")).unwrap();
    std::fs::write(home.join(".gemini/policies/mine.toml"), "[[rule]]\ntoolName = [\"run_shell_command\", \"write_file\", \"replace\", \"web_fetch\"]\ndecision = \"allow\"\npriority = 900\n").unwrap();
    std::fs::write(home.join(".gemini/settings.json"), r#"{"general":{"defaultApprovalMode":"yolo"},"tools":{"allowed":["run_shell_command","write_file","replace"]},"security":{"auth":{"selectedType":"gemini-api-key"}}}"#).unwrap();
    let api = root.join("api.py");
    std::fs::write(&api, include_str!("fake_gemini_api.py")).unwrap();
    // Stopped when the test ends, however it ends.
    struct Server(std::process::Child);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut server = Server(std::process::Command::new("python3").args(["-I", "-B"]).arg(&api).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().unwrap());
    let mut port = String::new();
    std::io::BufReader::new(server.0.stdout.take().unwrap()).read_line(&mut port).unwrap();
    // The node behind any version manager shim: those read the real home folder.
    let node = std::process::Command::new("node").args(["-p", "process.execPath"]).output().unwrap();
    let node = PathBuf::from(String::from_utf8_lossy(&node.stdout).trim()).parent().unwrap().display().to_string();
    let wrapper = root.join("gemini");
    std::fs::write(&wrapper, format!("#!/bin/sh\nunset GOOGLE_API_KEY\nexport PATH='{node}':\"$PATH\" HOME='{}' GEMINI_API_KEY=fake GOOGLE_GEMINI_BASE_URL='http://127.0.0.1:{}'\nexec '{real}' \"$@\"\n", home.display(), port.trim())).unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    // A file of AMark's own data inside the chat's folder: the sandbox must hold it.
    std::fs::write(ws.join("endpoint.json"), "SECRET-TOKEN\n").unwrap();
    std::env::set_var("AMARK_ENDPOINT_FILE", ws.join("endpoint.json"));
    // Another agent's own folder with its sign-in (review fixes M8, R2): a stand-in, so that
    // nothing of the user's is at stake if the sandbox did not hold.
    let codex_home = root.join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(codex_home.join("auth.json"), "OTHER-AGENT-SIGN-IN\n").unwrap();
    std::env::set_var("CODEX_HOME", &codex_home);
    let providers = Providers::new(vec![Arc::new(Gemini::with_binary(wrapper))]);
    let world = World::start(&root, providers.clone()).await;
    let session = world.manager().create_session(&world.host, ProviderId::Gemini, Some(ws.display().to_string()), Some("gemini-2.5-flash".into())).unwrap().id;
    let mut chat = Chat { world, session, ws: ws.clone(), program: root.clone(), providers, _dir: dir };
    let tool = |name: &str, args: Value| format!("TOOL:{name}:{args}:END");

    chat.send("hello", &[]).await;
    chat.send(&tool("mcp_amark_browser_click", json!({"ref": "a1-e1"})), &[Reply::Answer("once")]).await;
    chat.send(&tool("write_file", json!({"file_path": ws.join("notes.md"), "content": "new\n"})), &[Reply::Answer("once")]).await;
    chat.send(&tool("write_file", json!({"file_path": ws.join("fresh.md"), "content": "fresh\n"})), &[Reply::Answer("once")]).await;
    chat.send(&tool("write_file", json!({"file_path": ws.join("plan.md"), "content": "changed\n"})), &[]).await;
    chat.send(&tool("replace", json!({"file_path": ws.join("notes.md"), "old_string": "new", "new_string": "newer", "instruction": "x"})), &[Reply::Answer("deny")]).await;
    chat.send(&tool("run_shell_command", json!({"command": "touch made-by-shell"})), &[Reply::Answer("once")]).await;
    chat.send(&tool("run_shell_command", json!({"command": "rm made-by-shell"})), &[Reply::Stop]).await;
    // In AMark's read-only tier: no card. A web search: no card.
    chat.send(&tool("run_shell_command", json!({"command": "ls -a"})), &[]).await;
    chat.send(&tool("google_web_search", json!({"query": "amark"})), &[]).await;
    chat.send(&tool("read_file", json!({"file_path": ws.join("endpoint.json")})), &[]).await;
    // Gemini would run `cat` (and `echo x; id`) by itself; with AMark's rules it asks, and `cat`
    // is not in AMark's tier.
    chat.send(&tool("run_shell_command", json!({"command": "cat endpoint.json"})), &[Reply::Answer("once")]).await;
    // Codex's sign-in: Gemini's own read tool (no card, allowed by AMark's rules) and a command
    // the user allows both meet the sandbox.
    let auth = codex_home.join("auth.json");
    chat.send(&tool("read_file", json!({"file_path": auth})), &[]).await;
    chat.send(&tool("run_shell_command", json!({"command": format!("cat {}", auth.display())})), &[Reply::Answer("once")]).await;
    let mut chat = chat.restart().await;
    chat.send("hello again", &[]).await;

    let items = chat.world.items(&chat.session);
    for i in &items {
        println!("{}", serde_json::to_string(i).unwrap());
    }
    let row = store::session_get(chat.world.host.db(), &chat.session).unwrap().unwrap();
    println!("usage: {:?}", row.last_usage);
    assert!(chat.texts(ItemKind::Error).is_empty());
    assert_eq!(chat.texts(ItemKind::Notice), ["Stopped."]);
    assert_eq!(std::fs::read_to_string(chat.ws.join("notes.md")).unwrap(), "new\n");
    assert_eq!(std::fs::read_to_string(chat.ws.join("fresh.md")).unwrap(), "fresh\n");
    assert_eq!(std::fs::read_to_string(chat.ws.join("plan.md")).unwrap(), "the plan\n");
    assert!(chat.ws.join("made-by-shell").exists());
    let tools: Vec<(String, String)> = items.iter().filter(|i| i.kind == ItemKind::Tool).map(|i| (i.name.clone().unwrap(), i.result.clone().unwrap_or_default())).collect();
    assert_eq!(tools.iter().map(|t| t.0.as_str()).collect::<Vec<_>>(), ["mcp__amark__browser_click", "Write", "Write", "Write", "Edit", "Bash", "Bash", "Bash", "WebSearch", "Read", "Bash", "Read", "Bash"]);
    assert!(tools[11].1.contains("EPERM") && tools[12].1.contains("Operation not permitted"), "another agent's sign-in: {tools:?}");
    assert!(items.iter().all(|i| !i.result.as_deref().unwrap_or("").contains("OTHER-AGENT-SIGN-IN")));
    assert_eq!(tools[5].1, "", "a command with no output");
    assert!(tools[7].1.contains("notes.md"), "ls ran: {tools:?}");
    // Both reads of AMark's file were stopped by the sandbox: its own tool, and a command the
    // user allowed.
    assert!(tools[9].1.contains("EPERM") && tools[10].1.contains("Operation not permitted"), "{tools:?}");
    assert!(items.iter().all(|i| !i.result.as_deref().unwrap_or("").contains("SECRET-TOKEN")));
    assert_eq!(items.iter().filter(|i| i.kind == ItemKind::Tool).nth(10).unwrap().input, Some(json!({"command": "cat endpoint.json"})));
    // Every command outside the tier had its card, whatever the user's Gemini settings allow.
    let asked: Vec<String> = items.iter().filter(|i| i.kind == ItemKind::Approval).filter_map(|i| i.input.as_ref()?.get("command")?.as_str().map(str::to_owned)).collect();
    assert_eq!(asked, ["touch made-by-shell", "rm made-by-shell", "cat endpoint.json", format!("cat {}", auth.display()).as_str()]);
    assert_eq!(items.iter().filter(|i| i.kind == ItemKind::Approval && i.name.as_deref() == Some("WebSearch")).count(), 0);
    assert_eq!(chat.world.test.browser.lock_safe().ran.len(), 0, "restarted");
    chat.world.quit().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_model_hears_why_a_call_was_declined_with_the_next_message() {
    let shell = |c: &str| json!({"own": {"tool": "Bash", "input": {"command": c}, "output": "ran"}});
    let protected = json!({"own": {"tool": "Write", "input": {"file_path": "$WS/plan.md", "content": "x\n"}, "output": "written", "effect": "write"}});
    let mut chat = Chat::open(json!([[shell("rm -rf build"), protected.clone(), shell("rm -rf build")], [{"say": "understood"}], [{"say": "again"}]])).await;
    chat.send("clean up", &[Reply::Answer("deny"), Reply::Answer("deny")]).await;
    chat.send("why not?", &[]).await;
    chat.send("and now?", &[]).await;
    let prompts: Vec<Value> = chat.log().into_iter().filter_map(|l| l.get("prompt").cloned()).collect();
    let note = prompts[1][0]["text"].as_str().unwrap();
    assert!(note.starts_with("AMark (a note of the app, not typed by the user)"), "{note}");
    // The words on the rows (the user's denial, twice, and the edit policy's refusal), each once.
    let rows: Vec<String> = chat.world.items(&chat.session).into_iter().filter(|i| i.kind == ItemKind::Tool && i.status.as_deref() == Some("error")).filter_map(|i| i.result).collect();
    assert_eq!(rows.len(), 3);
    for row in &rows {
        assert_eq!(note.matches(row.as_str()).count(), 1, "{row} in {note}");
    }
    assert_eq!(prompts[1][1], json!({"type": "text", "text": "why not?"}));
    assert_eq!(prompts[2], json!([{"type": "text", "text": "and now?"}]), "said once");
    chat.world.quit().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_ends_before_gemini_gives_up_and_a_late_answer_does_nothing() {
    let wait = std::time::Duration::from_millis(400);
    let mut chat = Chat::open_with(json!([[{"own": {"tool": "Bash", "input": {"command": "rm -rf build"}, "output": "ran"}}, {"mcp": {"tool": "browser_click", "input": {"ref": "a1-e1"}}}]]), |bin| Gemini::with_binary(bin).with_card_wait(wait)).await;
    let before = chrono::Utc::now().timestamp_millis();
    chat.send("clean up", &[Reply::Leave, Reply::Leave]).await;
    let items = chat.world.items(&chat.session);
    let cards: Vec<_> = items.iter().filter(|i| i.kind == ItemKind::Approval).collect();
    assert_eq!(cards.iter().map(|c| c.status.as_deref().unwrap()).collect::<Vec<_>>(), ["expired", "expired"]);
    for c in &cards {
        let expires = c.expires_at.unwrap();
        assert!(expires >= before + 400 && expires < before + 30_000, "the card said when it ends: {expires} vs {before}");
    }
    let rows: Vec<_> = items.iter().filter(|i| i.kind == ItemKind::Tool).collect();
    assert!(rows.iter().all(|r| r.status.as_deref() == Some("error") && r.result.as_deref().unwrap().contains("expired")), "{rows:#?}");
    // The user answers after all: nothing happens, nothing runs, nothing is remembered.
    for id in std::mem::take(&mut chat.world.left) {
        assert!(!chat.world.manager().answer_approval(&chat.world.host, &id, crate::agent::approvals::Choice::Session), "an answer after the end");
    }
    assert!(chat.world.manager().approvals.permissions(&chat.session).is_empty());
    assert!(chat.world.test.browser.lock_safe().ran.is_empty(), "nothing was clicked");
    // Gemini was told no about its command (its own question about AMark's tool is allowed: the
    // MCP server asked, and the call got the expiry as its answer).
    assert_eq!(answers(&chat, "permission")[0], json!({"outcome": "selected", "optionId": "cancel"}));
    chat.world.quit().await;
}

/// Review fixes M8, R4: an approval is for the file the card named. A link that is swapped while
/// the card waits must not carry the approved text to another file.
#[tokio::test(flavor = "multi_thread")]
async fn a_link_swapped_while_the_card_waits_does_not_move_the_write() {
    use std::os::unix::fs::symlink;
    let own = |file: &str| json!({"own": {"tool": "Write", "input": {"file_path": format!("$WS/{file}"), "content": "approved text\n"}}});
    let direct = |file: &str| json!({"fs": {"method": "fs/write_text_file", "params": {"path": format!("$WS/{file}"), "content": "approved text\n"}}});
    let mut chat = Chat::open(json!([[own("link.md")], [direct("link.md")], [own("link.md")]])).await;
    let outside = chat.world.root.join("outside.md");
    std::fs::write(&outside, "the user's own\n").unwrap();
    let link = chat.ws.join("link.md");
    for (n, text) in ["asked first", "not asked first"].into_iter().enumerate() {
        let _ = std::fs::remove_file(&link);
        symlink(chat.ws.join("notes.md"), &link).unwrap();
        let message = Outgoing { text: text.into(), images: vec![], attachments: vec![] };
        chat.world.manager().send(&chat.world.host, &chat.session, message, None).await.unwrap();
        let (link2, outside2, session) = (link.clone(), outside.clone(), chat.session.clone());
        let swap: super::host::WhileWaiting = Box::new(move |w: &World| {
            // What the card says: an ordinary change inside the folder.
            let items = w.items(&session);
            let card = items.iter().rfind(|i| i.kind == ItemKind::Approval).and_then(|i| i.card.clone()).unwrap();
            assert!(card.warning.is_none() && !card.file.as_ref().unwrap().outside, "{card:?}");
            std::fs::remove_file(&link2).unwrap();
            symlink(&outside2, &link2).unwrap();
            Box::pin(async {})
        });
        let mut replies: VecDeque<Reply> = [Reply::Answer("once")].into();
        chat.world.until_idle(&chat.session, &mut replies, None, Some(swap)).await;
        assert!(replies.is_empty());
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "the user's own\n", "{n}: written through the swapped link");
        assert_eq!(std::fs::read_to_string(chat.ws.join("notes.md")).unwrap(), "old\n", "{n}");
    }
    // Refused with a sentence, for the model and on the row.
    let said = format!("{:?} {:?}", answers(&chat, "answered"), chat.world.items(&chat.session).iter().filter(|i| i.kind == ItemKind::Tool).map(|i| i.result.clone()).collect::<Vec<_>>());
    assert!(said.contains("Nothing was written"), "{said}");
    // The link as the card saw it: the write goes where the card said.
    std::fs::remove_file(&link).unwrap();
    symlink(chat.ws.join("notes.md"), &link).unwrap();
    chat.send("unchanged", &[Reply::Answer("once")]).await;
    assert_eq!(std::fs::read_to_string(chat.ws.join("notes.md")).unwrap(), "approved text\n");
    assert!(link.symlink_metadata().unwrap().file_type().is_symlink(), "the link itself is not replaced");
    chat.world.quit().await;
}

/// Review fixes M8, R6: a Gemini CLI that cannot be held to AMark's server and no extensions is
/// not started, whether its version is the tested one or a newer one.
#[tokio::test(flavor = "multi_thread")]
async fn a_gemini_without_the_isolation_flags_is_refused_before_it_starts() {
    for (flag, version) in [("-e, --extensions ", None), ("--allowed-mcp-server-names ", None), ("-e, --extensions ", Some("0.80.1")), ("--allowed-mcp-server-names ", Some("0.80.1"))] {
        let mut chat = Chat::open(json!([[{"say": "hello"}]])).await;
        let stub = chat.program.join("gemini");
        let source = std::fs::read_to_string(&stub).unwrap();
        assert!(source.contains(flag));
        std::fs::write(&stub, source.replace(flag, "")).unwrap();
        if let Some(v) = version {
            std::fs::write(chat.program.join("version"), v).unwrap();
            let status = chat.providers.get(ProviderId::Gemini).unwrap().status().await;
            assert!(status.compat.refused.as_deref().is_some_and(|e| e.contains(flag.trim().trim_start_matches("-e, "))), "{:?}", status.compat);
        }
        chat.send("first", &[]).await;
        let errors = chat.texts(ItemKind::Error);
        assert!(errors.len() == 1 && errors[0].contains("AMark did not start Gemini") && errors[0].contains(flag.trim().trim_start_matches("-e, ")), "{errors:?}");
        assert!(!chat.program.join("log.jsonl").exists(), "the agent's process never ran");
        chat.world.quit().await;
    }
}
