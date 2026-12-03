//! The Codex stub: a `codex app-server` that speaks its JSON-RPC and asks for its own tools with
//! approval requests, run by the real Codex provider. And what only Codex's protocol has: the
//! checks the shared scenarios cannot make.

use super::claude::write_python_stub;
use super::Stub;
use crate::agent::provider::codex::Codex;
use crate::agent::provider::{Provider, ProviderId};
use std::path::Path;
use std::sync::Arc;

pub struct CodexStub;

impl Stub for CodexStub {
    fn id(&self) -> ProviderId {
        ProviderId::Codex
    }

    fn install(&self, dir: &Path) -> Arc<dyn Provider> {
        Arc::new(Codex::with_binary(write_python_stub(dir, "codex", include_str!("stub_codex.py"))))
    }
}

#[cfg(test)]
mod tests {
    use super::super::host::{workspace, Reply, World};
    use super::*;
    use crate::agent::items::{Item, ItemKind};
    use crate::agent::manager::Outgoing;
    use crate::agent::provider::Providers;
    use crate::agent::store;
    use serde_json::{json, Value};
    use std::collections::VecDeque;
    use std::path::PathBuf;

    /// One chat of the stub, playing `turns`; `$WS` and `$STUB` are its folder and the stub's.
    struct Chat {
        world: World,
        provider: Arc<dyn Provider>,
        stub: PathBuf,
        session: String,
        root: PathBuf,
        _dir: tempfile::TempDir,
    }

    impl Chat {
        async fn open(turns: Value) -> Chat {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let ws = workspace(&root);
            let stub = root.join("stub");
            std::fs::create_dir_all(stub.join("codex-home")).unwrap();
            let script = json!({"turns": turns}).to_string().replace("$WS", &ws.display().to_string()).replace("$STUB", &stub.display().to_string());
            std::fs::write(stub.join("script.json"), script).unwrap();
            let provider = CodexStub.install(&stub);
            let world = World::start(&root, Providers::new(vec![provider.clone()])).await;
            let session = world.manager().create_session(&world.host, ProviderId::Codex, Some(ws.display().to_string()), None).unwrap().id;
            Chat { world, provider, stub, session, root, _dir: dir }
        }

        async fn send(&mut self, text: &str, replies: &[Reply]) -> Vec<Item> {
            let mut replies: VecDeque<Reply> = replies.iter().copied().collect();
            let message = Outgoing { text: text.into(), images: vec![], attachments: vec![] };
            self.world.manager().send(&self.world.host, &self.session, message, None).await.unwrap();
            self.world.until_idle(&self.session, &mut replies, None, None).await;
            assert!(replies.is_empty(), "{replies:?}");
            self.world.items(&self.session)
        }

        async fn restart(mut self) -> Chat {
            let root = self.root.clone();
            self.world.quit().await;
            self.world = World::start(&root, Providers::new(vec![self.provider.clone()])).await;
            self
        }

        fn log(&self) -> Vec<Value> {
            std::fs::read_to_string(self.stub.join("log.jsonl")).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
        }
    }

    fn texts(items: &[Item], kind: ItemKind) -> Vec<String> {
        items.iter().filter(|i| i.kind == kind).filter_map(|i| i.text.clone()).collect()
    }

    fn own(tool: &str, input: Value) -> Value {
        json!({"own": {"tool": tool, "input": input, "output": "ok", "effect": "write"}})
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_model_is_told_why_a_call_was_declined() {
        let mut chat = Chat::open(json!([[
            own("Write", json!({"file_path": "$WS/plan.md", "content": "x"})),
            own("Write", json!({"file_path": "$WS/notes.md", "content": "y"})),
        ]]))
        .await;
        let items = chat.send("go", &[Reply::Answer("deny")]).await;
        let log = chat.log();
        let notes: Vec<&str> = log.iter().filter_map(|e| e["steer"].as_str()).collect();
        assert_eq!(notes.len(), 2, "{log:#?}");
        assert!(notes[0].starts_with("AMark") && notes[0].contains("propose_edit"), "{}", notes[0]);
        assert!(notes[1].contains("The user denied this action"), "{}", notes[1]);
        assert_eq!(log.iter().filter_map(|e| e["decision"].as_str()).collect::<Vec<_>>(), ["decline", "decline"]);
        assert!(texts(&items, ItemKind::Error).is_empty());
        chat.world.quit().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn requests_without_a_card_are_declined_with_a_sentence() {
        let mut chat = Chat::open(json!([[
            {"permissions": true},
            {"elicit": "other"},
            // Codex's own folder is closed to the agent's file changes: no card, no write.
            own("Write", json!({"file_path": "$STUB/codex-home/config.toml", "content": "x"})),
            {"say": "done"},
        ]]))
        .await;
        let items = chat.send("go", &[]).await;
        assert!(items.iter().all(|i| i.kind != ItemKind::Approval), "{items:#?}");
        let rows: Vec<&Item> = items.iter().filter(|i| i.kind == ItemKind::Tool).collect();
        assert_eq!(rows.len(), 3);
        for row in &rows {
            assert!(row.is_error == Some(true) && row.result.as_deref().unwrap().starts_with("AMark "), "{row:?}");
        }
        let answers: Vec<Value> = chat.log().iter().filter_map(|e| e.get("answer").cloned()).collect();
        assert_eq!(answers, [json!({"permissions": {}, "scope": "turn"}), json!({"action": "decline"})]);
        assert!(!chat.stub.join("codex-home/config.toml").exists());
        assert_eq!(texts(&items, ItemKind::Text), ["done"]);
        chat.world.quit().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_version_and_a_missing_login_are_said_in_a_sentence() {
        for (file, content, wanted) in [("version", "0.171.0", "older than the version AMark was tested with (0.172.0)"), ("logged_out", "1", "Log in with `codex login` in Terminal")] {
            let mut chat = Chat::open(json!([[{"say": "never"}]])).await;
            std::fs::write(chat.stub.join(file), content).unwrap();
            let items = chat.send("go", &[]).await;
            let errors = texts(&items, ItemKind::Error);
            assert!(errors.len() == 1 && errors[0].contains(wanted), "{errors:?}");
            assert!(texts(&items, ItemKind::Text).is_empty());
            let status = chat.provider.status().await;
            assert!(status.found && status.logged_in == (file != "logged_out"), "{status:?}");
            assert!(status.hint.unwrap().contains(wanted));
            chat.world.quit().await;
        }
    }

    /// M8 Security: what would let Codex run with less than AMark set up is refused, in words.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_conversation_set_up_otherwise_and_a_server_of_the_users_own_are_refused_in_a_sentence() {
        for (file, content, wanted) in [
            // The user's own `mcp_servers.amark` (README: `amark mcp` for agents outside AMark).
            ("own_amark", "1", "an MCP server of its own named “amark”"),
            // Codex answers with another permission profile than the one of this conversation
            // (a fixed name could be widened from the user's or a project's config.toml).
            ("profile", "amark", "AMark's read boundary"),
            // ... or would run commands in its sandbox without asking AMark.
            ("approval_policy", "on-request", "asking you for approval"),
        ] {
            let mut chat = Chat::open(json!([[{"say": "never"}]])).await;
            std::fs::write(chat.stub.join(file), content).unwrap();
            let items = chat.send("go", &[]).await;
            let errors = texts(&items, ItemKind::Error);
            assert!(errors.len() == 1 && errors[0].contains(wanted), "{file}: {errors:?}");
            assert!(texts(&items, ItemKind::Text).is_empty());
            chat.world.quit().await;
        }
    }

    /// The real Codex, run by the provider against AMark's real MCP server and a real model: one
    /// short turn on the account of whoever runs it. Opt in with a Codex folder to use (never the
    /// user's own: a scratch folder whose `auth.json` is a link to theirs, which Codex only reads):
    /// `AMARK_REAL_CODEX_HOME=/scratch/codex-home cargo test real_codex -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs Codex and an account: set AMARK_REAL_CODEX_HOME"]
    async fn real_codex_asks_amark_about_every_command() {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::var("AMARK_REAL_CODEX_HOME").expect("AMARK_REAL_CODEX_HOME names a scratch Codex folder");
        let real = crate::tools::find("codex").expect("codex");
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = workspace(&root);
        let wrapper = root.join("codex");
        std::fs::write(&wrapper, format!("#!/bin/sh\nexport CODEX_HOME='{home}'\nexec '{}' \"$@\"\n", real.display())).unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let provider: Arc<dyn Provider> = Arc::new(Codex::with_binary(wrapper));
        let world = World::start(&root, Providers::new(vec![provider.clone()])).await;
        let session = world.manager().create_session(&world.host, ProviderId::Codex, Some(ws.display().to_string()), None).unwrap().id;
        let mut chat = Chat { world, provider, stub: root.join("stub"), session, root: root.clone(), _dir: dir };
        let items = chat.send("Run these two shell commands, each exactly as written and as its own call, then answer DONE: (1) ls (2) cat notes.md", &[Reply::Answer("once")]).await;
        for i in &items {
            println!("{}", serde_json::to_string(i).unwrap());
        }
        assert!(texts(&items, ItemKind::Error).is_empty());
        let command = |i: &Item| i.input.as_ref().and_then(|v| v.get("command")).and_then(Value::as_str).unwrap_or("").to_owned();
        let rows: Vec<String> = items.iter().filter(|i| i.kind == ItemKind::Tool && i.name.as_deref() == Some("Bash")).map(command).collect();
        let asked: Vec<String> = items.iter().filter(|i| i.kind == ItemKind::Approval).map(command).collect();
        assert!(rows.iter().any(|c| c == "ls"), "{rows:?}");
        // `ls` is in AMark's tier: Codex asked AMark, and AMark allowed it without a card. `cat` is not.
        assert_eq!(asked, ["cat notes.md"], "{rows:?}");
        // Its row is the read Codex says it is (M8 Hardening); the card was about the command.
        let cat = items.iter().find(|i| i.kind == ItemKind::Tool && i.name.as_deref() == Some("Read")).unwrap_or_else(|| panic!("{items:?}"));
        assert!(cat.input.as_ref().and_then(|v| v["file_path"].as_str()).is_some_and(|p| p.ends_with("/notes.md")) && cat.status.as_deref() == Some("done"), "{cat:?}");
        chat.world.quit().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_status_says_who_is_signed_in_and_brings_the_models() {
        let chat = Chat::open(json!([])).await;
        let status = chat.provider.status().await;
        assert!(status.found && status.logged_in && status.hint.is_none(), "{status:?}");
        assert_eq!((status.email.as_deref(), status.version.as_deref()), (Some("stub@example.invalid"), Some("codex-cli 0.172.0")));
        assert_eq!(chat.provider.models().iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["default", "codex-stub-1"]);
        chat.world.quit().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_conversation_codex_no_longer_has_is_forgotten() {
        let mut chat = Chat::open(json!([[{"say": "one"}], [{"say": "two"}]])).await;
        chat.send("first", &[]).await;
        let mut chat = chat.restart().await;
        // Codex's store is gone: it knows another conversation only.
        std::fs::write(chat.stub.join("state.json"), json!({"turn": 1, "session": "another"}).to_string()).unwrap();
        let items = chat.send("second", &[]).await;
        assert_eq!(texts(&items, ItemKind::Error), [crate::agent::provider::CONVERSATION_LOST], "{items:#?}");
        assert!(texts(&items, ItemKind::Notice).is_empty(), "{items:#?}");
        assert!(store::session_get(chat.world.host.db(), &chat.session).unwrap().unwrap().claude_session_id.is_none());
        let items = chat.send("third", &[]).await;
        assert_eq!(texts(&items, ItemKind::Text), ["one", "two"]);
        chat.world.quit().await;
    }
}
