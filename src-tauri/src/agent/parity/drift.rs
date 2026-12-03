//! Protocol drift: the same rule and the same words for every agent with a version gate (Codex,
//! Gemini; `provider::version`). A newer version runs after a real protocol check and the chat says
//! once that it is untested; an older one, or a newer one whose protocol lacks what AMark uses, is
//! refused with what to do. Each case runs for both stubs.

use super::claude::write_python_stub;
use super::host::{workspace, World};
use crate::agent::items::{Item, ItemKind};
use crate::agent::manager::Outgoing;
use crate::agent::provider::codex::Codex;
use crate::agent::provider::gemini::Gemini;
use crate::agent::provider::{version, Provider, ProviderId, Providers};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::Arc;

struct Agent {
    id: ProviderId,
    product: &'static str,
    tested: &'static str,
    /// The setting file and value that break what AMark uses of the protocol.
    broken: (&'static str, &'static str),
}

const AGENTS: [Agent; 2] = [
    Agent { id: ProviderId::Codex, product: "Codex", tested: "0.172.0", broken: ("schema_lacks", "turn/steer") },
    Agent { id: ProviderId::Gemini, product: "Gemini CLI", tested: "0.72.0", broken: ("protocol", "2") },
];

/// Two messages in one chat of `agent` whose stub reports `settings`; the items and the status.
async fn run(agent: &Agent, settings: &[(&str, &str)]) -> (Vec<Item>, crate::agent::provider::CliStatus) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let ws = workspace(&root);
    let stub = root.join("stub");
    std::fs::create_dir_all(stub.join("codex-home")).unwrap();
    std::fs::write(stub.join("script.json"), json!({"turns": [[{"say": "one"}], [{"say": "two"}]]}).to_string()).unwrap();
    for (file, value) in settings {
        std::fs::write(stub.join(file), value).unwrap();
    }
    let provider: Arc<dyn Provider> = match agent.id {
        ProviderId::Codex => Arc::new(Codex::with_binary(write_python_stub(&stub, "codex", include_str!("stub_codex.py")))),
        _ => Arc::new(Gemini::with_binary(write_python_stub(&stub, "gemini", include_str!("stub_gemini.py")))),
    };
    let status = provider.status().await;
    let mut world = World::start(&root, Providers::new(vec![provider])).await;
    let session = world.manager().create_session(&world.host, agent.id, Some(ws.display().to_string()), None).unwrap().id;
    for text in ["first", "second"] {
        world.manager().send(&world.host, &session, Outgoing { text: text.into(), images: vec![], attachments: vec![] }, None).await.unwrap();
        world.until_idle(&session, &mut VecDeque::new(), None, None).await;
    }
    let items = world.items(&session);
    world.quit().await;
    (items, status)
}

fn texts(items: &[Item], kind: ItemKind) -> Vec<String> {
    items.iter().filter(|i| i.kind == kind).filter_map(|i| i.text.clone()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tested_version_runs_without_a_word() {
    for a in &AGENTS {
        let (items, status) = run(a, &[]).await;
        assert_eq!(texts(&items, ItemKind::Text), ["one", "two"], "{}", a.product);
        assert!(texts(&items, ItemKind::Notice).is_empty() && texts(&items, ItemKind::Error).is_empty());
        assert_eq!((status.compat.tested.as_deref(), &status.compat.note, &status.compat.refused), (Some(a.tested), &None, &None));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_version_that_passes_the_check_runs_and_says_once_it_is_untested() {
    for a in &AGENTS {
        let newer = if a.id == ProviderId::Codex { "0.180.2" } else { "0.80.2" };
        let (items, status) = run(a, &[("version", newer)]).await;
        let note = version::untested(a.product, newer, a.tested);
        assert!(note.starts_with(&format!("{} {newer} has not been tested with AMark (tested with {})", a.product, a.tested)), "{note}");
        assert_eq!(texts(&items, ItemKind::Notice), std::slice::from_ref(&note), "{}: once per chat", a.product);
        assert_eq!(texts(&items, ItemKind::Text), ["one", "two"]);
        assert_eq!((status.compat.note.as_deref(), status.compat.refused.as_deref()), (Some(note.as_str()), None));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_version_whose_protocol_changed_is_refused_with_what_to_do() {
    for a in &AGENTS {
        let newer = if a.id == ProviderId::Codex { "0.180.2" } else { "0.80.2" };
        let (items, status) = run(a, &[("version", newer), a.broken]).await;
        let errors = texts(&items, ItemKind::Error);
        let lead = format!("{} {newer} has not been tested with AMark (tested with {}), and its protocol has changed where AMark needs it", a.product, a.tested);
        assert!(!errors.is_empty() && errors.iter().all(|e| e.contains(&lead) && e.contains(&format!("Install {} {}", a.product, a.tested))), "{}: {errors:?}", a.product);
        assert!(texts(&items, ItemKind::Text).is_empty());
        assert!(status.compat.refused.as_deref().is_some_and(|r| r.contains(&lead)), "{status:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_version_is_refused_in_the_same_words() {
    for a in &AGENTS {
        let older = if a.id == ProviderId::Codex { "0.171.4" } else { "0.71.4" };
        let (items, status) = run(a, &[("version", older)]).await;
        let want = format!("{} {older} is older than the version AMark was tested with ({}). Update {}.", a.product, a.tested, a.product);
        let errors = texts(&items, ItemKind::Error);
        assert!(!errors.is_empty() && errors.iter().all(|e| e.contains(&want)), "{}: {errors:?}", a.product);
        assert_eq!(status.compat.refused.as_deref(), Some(want.as_str()));
    }
}
