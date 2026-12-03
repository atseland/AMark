//! What happens around a chat, the same for every agent: the sign-in running out in the middle of
//! a session, and a chat resumed after its agent's program went away (and came back). A crash in
//! the middle of a turn is a golden scenario (`scenarios::the_agent_dies_in_the_middle_of_a_turn`).

use super::host::{workspace, Reply, World};
use crate::sync::LockExt;
use super::stubs;
use crate::agent::items::{Item, ItemKind};
use crate::agent::manager::Outgoing;
use crate::agent::provider::Providers;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::Path;

fn texts(items: &[Item], kind: ItemKind) -> Vec<String> {
    items.iter().filter(|i| i.kind == kind).filter_map(|i| i.text.clone()).collect()
}

async fn send(world: &mut World, session: &str, text: &str) {
    world.manager().send(&world.host, session, Outgoing { text: text.into(), images: vec![], attachments: vec![] }, None).await.unwrap();
    world.until_idle(session, &mut VecDeque::new(), None, None).await;
}

fn setup(root: &Path, turns: Value) -> std::path::PathBuf {
    let ws = workspace(root);
    let program = root.join("stub");
    std::fs::create_dir_all(program.join("codex-home")).unwrap();
    std::fs::write(program.join("script.json"), json!({"turns": turns}).to_string()).unwrap();
    ws
}

/// What `src/features/chat/errors.ts` reads as a sign-in that failed, for every agent
/// (`agents.test.tsx` holds the window's side: one sentence for all three).
fn reads_as_signed_out(text: &str) -> bool {
    let t = text.to_lowercase();
    ["authentication_error", "not logged in", "not signed in"].iter().any(|w| t.contains(w))
}

/// M9 fixes from phase 6, 8: the browser hears that a turn ended, so a tab's mark does not say
/// "acting" after the agent is done.
#[tokio::test(flavor = "multi_thread")]
async fn the_end_of_a_turn_is_told_to_the_browser() {
    for stub in stubs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = setup(&root, json!([[{"say": "one"}]]));
        let providers = Providers::new(vec![stub.install(&root.join("stub"))]);
        let mut world = World::start(&root, providers).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        send(&mut world, &session, "first").await;
        assert!(world.test.turns_ended.lock_safe().contains(&session), "{}", stub.id().as_str());
        world.quit().await;
    }
}

/// M9 fixes from phase 6, round 2, 14: the end of one chat's turn took the marks of every tab away,
/// also those another chat, still working, had just left. A tab's mark now belongs to the chat whose
/// call made it, and the end of a turn names its chat.
#[tokio::test(flavor = "multi_thread")]
async fn a_tab_mark_belongs_to_the_chat_that_made_it() {
    for stub in stubs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = setup(&root, json!([[{"mcp": {"tool": "browser_snapshot", "input": {}}}, {"say": "read"}]]));
        let providers = Providers::new(vec![stub.install(&root.join("stub"))]);
        let mut world = World::start(&root, providers).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        world.manager().send(&world.host, &session, Outgoing { text: "read the page".into(), images: vec![], attachments: vec![] }, None).await.unwrap();
        world.until_idle(&session, &mut VecDeque::from([Reply::Answer("once")]), None, None).await;
        let by = world.test.browser_by.lock_safe().clone();
        assert!(!by.is_empty(), "{}: the page was read", stub.id().as_str());
        assert!(by.iter().all(|b| b.as_deref() == Some(session.as_str())), "{}: every use is the chat's: {by:?}", stub.id().as_str());
        assert_eq!(world.test.turns_ended.lock_safe().as_slice(), std::slice::from_ref(&session), "{}", stub.id().as_str());
        world.quit().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_sign_in_runs_out_in_the_middle_of_a_session() {
    for stub in stubs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = setup(&root, json!([[{"say": "one"}], [{"say": "half"}, {"auth_expired": true}], [{"say": "three"}]]));
        let providers = Providers::new(vec![stub.install(&root.join("stub"))]);
        let mut world = World::start(&root, providers).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        for text in ["first", "second", "third, after signing in again"] {
            send(&mut world, &session, text).await;
        }
        let items = world.items(&session);
        let errors = texts(&items, ItemKind::Error);
        assert!(errors.len() == 1 && reads_as_signed_out(&errors[0]), "{}: {errors:?}", stub.id().as_str());
        assert_eq!(texts(&items, ItemKind::Text), ["one", "half", "three"], "{}", stub.id().as_str());
        assert!(texts(&items, ItemKind::Notice).is_empty());
        world.quit().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_whose_program_went_away_says_so_and_continues_when_it_is_back() {
    for stub in stubs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = setup(&root, json!([[{"say": "one"}], [{"say_resumed": true}]]));
        let provider = stub.install(&root.join("stub"));
        let providers = Providers::new(vec![provider.clone()]);
        let mut world = World::start(&root, providers.clone()).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        send(&mut world, &session, "first").await;
        world.quit().await;
        let program = root.join("stub").join(stub.id().as_str());
        let kept = root.join("kept");
        std::fs::rename(&program, &kept).unwrap();
        let mut world = World::start(&root, providers.clone()).await;
        let refused = world.manager().send(&world.host, &session, Outgoing { text: "second".into(), images: vec![], attachments: vec![] }, None).await;
        let said = match refused {
            Err(e) => e.to_string(),
            Ok(()) => {
                world.until_idle(&session, &mut VecDeque::new(), None, None).await;
                texts(&world.items(&session), ItemKind::Error).pop().unwrap_or_default()
            }
        };
        assert_eq!(said, provider.descriptor().not_found(), "{}", stub.id().as_str());
        std::fs::rename(&kept, &program).unwrap();
        send(&mut world, &session, "third").await;
        let items = world.items(&session);
        assert_eq!(texts(&items, ItemKind::Text), ["one", "resumed: yes"], "{}: the conversation is kept", stub.id().as_str());
        world.quit().await;
    }
}

/// The provider under test, with the program Settings > Tools points at changeable.
struct Switchable {
    inner: std::sync::Arc<dyn crate::agent::provider::Provider>,
    bin: std::sync::Mutex<std::path::PathBuf>,
}

impl crate::agent::provider::Provider for Switchable {
    fn id(&self) -> crate::agent::provider::ProviderId {
        self.inner.id()
    }
    fn descriptor(&self) -> &'static crate::agent::provider::Descriptor {
        self.inner.descriptor()
    }
    fn consent_path(&self) -> crate::agent::provider::ConsentPath {
        self.inner.consent_path()
    }
    fn models(&self) -> Vec<crate::agent::provider::ModelChoice> {
        self.inner.models()
    }
    fn locate(&self) -> crate::error::AppResult<std::path::PathBuf> {
        Ok(self.bin.lock().unwrap().clone())
    }
    fn status(&self) -> crate::agent::provider::BoxFuture<'_, crate::agent::provider::CliStatus> {
        self.inner.status()
    }
    fn spawn(&self, request: crate::agent::provider::SpawnRequest, link: crate::agent::provider::SessionLink) -> crate::agent::provider::BoxFuture<'_, crate::error::AppResult<()>> {
        self.inner.spawn(request, link)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn another_program_chosen_in_settings_takes_over_at_the_next_message() {
    for stub in stubs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = setup(&root, json!([[{"say": "one"}], [{"say_resumed": true}]]));
        let first = root.join("stub");
        let inner = stub.install(&first);
        let provider = std::sync::Arc::new(Switchable { inner, bin: std::sync::Mutex::new(first.join(stub.id().as_str())) });
        let mut world = World::start(&root, Providers::new(vec![provider.clone()])).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        send(&mut world, &session, "first").await;
        // The chat's process is still running. Another copy of the program is chosen.
        let second = root.join("other");
        std::fs::create_dir_all(second.join("codex-home")).unwrap();
        for f in std::fs::read_dir(&first).unwrap().flatten().filter(|f| f.path().is_file()) {
            std::fs::copy(f.path(), second.join(f.file_name())).unwrap();
        }
        let _ = std::fs::remove_file(second.join("log.jsonl"));
        *provider.bin.lock().unwrap() = second.join(stub.id().as_str());
        send(&mut world, &session, "second").await;
        let items = world.items(&session);
        assert_eq!(texts(&items, ItemKind::Text), ["one", "resumed: yes"], "{}: the new program continues the conversation", stub.id().as_str());
        assert!(second.join("log.jsonl").exists(), "{}: the message went to the program now chosen", stub.id().as_str());
        assert!(texts(&items, ItemKind::Error).is_empty() && texts(&items, ItemKind::Notice).is_empty());
        world.quit().await;
    }
}
