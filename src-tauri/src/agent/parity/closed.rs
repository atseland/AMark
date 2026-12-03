//! Boundaries that are the same for every agent (review fixes M8): each agent's process is told
//! where its chat's own copy of the approval records is, that copy is the only part of AMark's
//! data its own boundary leaves readable, and the other agents' own folders are closed to it.

use super::host::{workspace, World};
use super::stubs;
use crate::agent::manager::Outgoing;
use crate::agent::provider::{ProviderId, Providers};
use crate::guard::store::{view_name, views_dir, VIEW_ENV};
use serde_json::json;
use std::collections::VecDeque;
use std::path::Path;

/// Puts a program in front of the stub that notes what it was started with.
fn note_the_start(stub: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let real = stub.with_extension("real");
    std::fs::rename(stub, &real).unwrap();
    let script = format!("#!/bin/sh\nif [ -n \"${VIEW_ENV}\" ]; then printf %s \"${VIEW_ENV}\" > \"$(dirname \"$0\")/view.txt\"; fi\nexec \"$(dirname \"$0\")/{}\" \"$@\"\n", real.file_name().unwrap().to_str().unwrap());
    std::fs::write(stub, script).unwrap();
    std::fs::set_permissions(stub, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn every_agents_process_gets_its_chats_copy_of_the_approval_records() {
    for stub in stubs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = workspace(&root);
        let program = root.join("stub");
        std::fs::create_dir_all(program.join("codex-home")).unwrap();
        std::fs::write(program.join("script.json"), json!({"turns": [[{"say": "one"}]]}).to_string()).unwrap();
        let provider = stub.install(&program);
        note_the_start(&provider.locate().unwrap());
        let mut world = World::start(&root, Providers::new(vec![provider])).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        world.manager().send(&world.host, &session, Outgoing { text: "first".into(), images: vec![], attachments: vec![] }, None).await.unwrap();
        world.until_idle(&session, &mut VecDeque::new(), None, None).await;
        let agent = stub.id().as_str();
        let view = views_dir().join(view_name(&session));
        assert_eq!(std::fs::read_to_string(program.join("view.txt")).ok().as_deref(), view.to_str(), "{agent}");
        for kind in ["approvals", "removals", "last-valid"] {
            assert!(view.join(kind).is_dir(), "{agent}: {kind}");
        }
        // Claude Code's own file tools are closed to the other agents' folders by deny rules.
        if stub.id() == ProviderId::Claude {
            let log = std::fs::read_to_string(program.join("log.jsonl")).unwrap();
            let argv: serde_json::Value = serde_json::from_str(log.lines().next().unwrap()).unwrap();
            let argv: Vec<&str> = argv["argv"].as_array().unwrap().iter().filter_map(|a| a.as_str()).collect();
            let settings = argv[argv.iter().position(|a| *a == "--settings").unwrap() + 1];
            let home = crate::tools::home_dir();
            for closed in [".codex", ".gemini", ".claude.json"] {
                assert!(settings.contains(&format!("Read(/{})", home.join(closed).display())), "{closed}: {settings}");
            }
            assert!(!settings.contains(&format!("Read(/{})", home.join(".claude").display())), "its own folder stays open to it");
        }
        // Another chat has another copy; a deleted chat has none.
        assert_ne!(view, views_dir().join(view_name("another chat")));
        world.manager().delete_session(&world.host, &session).await.unwrap();
        assert!(!view.exists(), "{agent}");
        world.quit().await;
    }
}

/// The list every agent's own boundary is built from (`SpawnRequest::private`).
#[test]
fn each_agent_is_closed_to_the_others_own_folders() {
    let homes = crate::private_data::agent_homes();
    let home = crate::tools::home_dir();
    let own = [(ProviderId::Claude, ".claude"), (ProviderId::Codex, ".codex"), (ProviderId::Gemini, ".gemini")];
    for (agent, _) in own {
        let closed = crate::private_data::closed_to(agent, &homes);
        for (other, folder) in own {
            assert_eq!(closed.contains(&home.join(folder)), other != agent, "{agent:?} and ~/{folder}");
        }
    }
    // AMark's own tools reach none of them, whoever asks.
    let all = crate::private_data::Boundary::for_agents();
    for (_, folder) in own {
        assert!(all.covers_path(&home.join(folder).join("x.json")), "{folder}");
    }
    assert!(all.covers_path(&home.join(".claude.json")));
}

/// One TOML value for `codex -c key=value`.
#[cfg(test)]
fn toml(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Object(o) => format!("{{{}}}", o.iter().map(|(k, v)| format!("{} = {}", serde_json::Value::String(k.clone()), toml(v))).collect::<Vec<_>>().join(", ")),
        other => other.to_string(),
    }
}

/// The real `amark` command line tool inside the two real sandboxes, each built by the code a
/// chat uses: the `sandbox-exec` profile of an ACP agent (Gemini) and, when `AMARK_REAL_CODEX`
/// names the program, Codex's own sandbox with the permission profile of a conversation
/// (`codex sandbox`; no account, a `CODEX_HOME` of its own). Opt in with the tool's path:
/// `AMARK_REAL_CLI=target/debug/amark-cli [AMARK_REAL_CODEX=...] cargo test real_check -- --ignored --nocapture`.
///
/// Review fixes M8, R2 and R3: a pre-commit check passes on the chat's own copy of the approval
/// records, the shared store and another project's records are unreadable, and so are the other
/// agents' own folders.
#[test]
#[ignore = "needs the built amark command line tool: set AMARK_REAL_CLI"]
fn real_check_runs_on_a_chats_view_in_both_sandboxes() {
    use crate::agent::provider::acp::sandbox;
    use crate::agent::provider::codex::setup;
    use crate::guard::store::Store;
    use std::path::PathBuf;
    use std::process::Command;
    let cli = PathBuf::from(std::env::var("AMARK_REAL_CLI").expect("AMARK_REAL_CLI names the amark command line tool")).canonicalize().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let home = root.join("home");
    let data = home.join("Library/Application Support/com.atseland.amark");
    let git = |at: &Path, args: &[&str]| {
        let out = Command::new("git").current_dir(at).args(["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false"]).args(args).env("HOME", &home).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    // Two projects with a protected file each, both with an approved change staged; and the
    // other agents' own folders with a sign-in file each.
    let store = Store::at(&data);
    let (mine, other) = (home.join("mine"), home.join("other"));
    for (repo, approved) in [(&mine, "mine, approved\n"), (&other, "theirs, approved\n")] {
        std::fs::create_dir_all(repo.join(".amark")).unwrap();
        std::fs::write(repo.join(".amark/policy.toml"), "\"plan.md\" = \"propose\"\n").unwrap();
        std::fs::write(repo.join("plan.md"), "plan\n").unwrap();
        git(repo, &["init", "-q"]);
        git(repo, &["add", "-A"]);
        git(repo, &["commit", "-q", "-m", "first"]);
        store.record_approval(&repo.join("plan.md"), approved, "ui").unwrap();
        std::fs::write(repo.join("plan.md"), approved).unwrap();
        git(repo, &["add", "plan.md"]);
    }
    for (folder, file) in [(".claude", ".credentials.json"), (".codex", "auth.json"), (".gemini", "oauth_creds.json")] {
        std::fs::create_dir_all(home.join(folder)).unwrap();
        std::fs::write(home.join(folder).join(file), "SIGN-IN").unwrap();
    }
    std::fs::write(home.join(".claude.json"), "SIGN-IN").unwrap();
    std::fs::create_dir_all(data.join("sources/src_1")).unwrap();
    std::fs::write(data.join("sources/src_1/text.txt"), "CAPTURED").unwrap();
    std::fs::write(data.join("policy/proposals.json"), "PROPOSAL").unwrap();
    let view = store.open_view_in(&data.join("policy/views"), &crate::guard::store::view_name("chat"), &crate::guard::store::view_roots(&mine, &home)).unwrap();
    let shared = std::fs::read_dir(data.join("policy/approvals")).unwrap().flatten().map(|e| e.path()).collect::<Vec<_>>();
    assert_eq!(shared.len(), 2);
    let copied = std::fs::read_dir(view.join("approvals")).unwrap().flatten().map(|e| e.path()).collect::<Vec<_>>();
    assert_eq!(copied.len(), 1);
    let homes = crate::private_data::agent_homes_in(&home, &|_| None);
    let temp = std::env::temp_dir();

    // What a sandbox is asked to do, and whether it must work.
    struct Try {
        what: &'static str,
        at: PathBuf,
        view: Option<PathBuf>,
        argv: Vec<String>,
        works: bool,
    }
    let s = |p: &Path| p.display().to_string();
    let check = |what, at: &Path, view: Option<&Path>, works| Try { what, at: at.to_path_buf(), view: view.map(Path::to_path_buf), argv: vec![s(&cli), "check".into(), "--staged".into()], works };
    let cat = |what, file: &Path, works| Try { what, at: mine.clone(), view: Some(view.clone()), argv: vec!["/bin/cat".into(), s(file)], works };
    // A view an agent made up, with an "approval" of its own text.
    let forged = root.join("forged/policy/views").join(crate::guard::store::view_name("chat"));
    Store::at(&root.join("forged")).record_approval(&other.join("plan.md"), "theirs, approved\n", "agent").unwrap();
    std::fs::create_dir_all(forged.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(root.join("forged/policy"), &forged).unwrap();
    let tries = |own: ProviderId| {
        let mut tries = vec![
            check("the approved change of this chat's project passes", &mine, Some(&view), true),
            check("without the chat's copy the shared store is not read", &mine, None, false),
            check("another project's approved change is not known here", &other, Some(&view), false),
            check("a made-up copy is not used", &other, Some(&forged), false),
            cat("the chat's copy is readable", &copied[0], true),
            cat("the shared store is not readable", &shared[0], false),
            cat("nor its other record", &shared[1], false),
            cat("a captured page is not readable", &data.join("sources/src_1/text.txt"), false),
            cat("the rest of the policy folder is not readable", &data.join("policy/proposals.json"), false),
            Try { what: "the chat's copy cannot be written", at: mine.clone(), view: None, argv: vec!["/usr/bin/touch".into(), s(&view.join("approvals/new.json"))], works: false },
            Try { what: "the views cannot be listed", at: mine.clone(), view: None, argv: vec!["/bin/ls".into(), s(&data.join("policy/views"))], works: false },
        ];
        for (agent, file) in [(ProviderId::Claude, ".claude/.credentials.json"), (ProviderId::Claude, ".claude.json"), (ProviderId::Codex, ".codex/auth.json"), (ProviderId::Gemini, ".gemini/oauth_creds.json")] {
            // Codex's own folder is closed to its commands too; Gemini reads its own in-process.
            let open = agent == own && own == ProviderId::Gemini;
            tries.push(cat(if open { "its own sign-in stays readable to it" } else { "an agent's sign-in is not readable" }, &home.join(file), open));
        }
        tries
    };
    let judge = |sandbox: &str, t: &Try, out: std::process::Output| {
        let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        println!("[{sandbox}] {}: exit {:?} {}", t.what, out.status.code(), said.lines().next().unwrap_or(""));
        assert_eq!(out.status.success(), t.works, "[{sandbox}] {}: {said}", t.what);
        assert!(t.works || !said.contains("SIGN-IN") && !said.contains("CAPTURED") && !said.contains("theirs, approved"), "[{sandbox}] {} leaked: {said}", t.what);
    };

    // The sandbox around an ACP agent, as `provider::gemini` builds it.
    let mut private = vec![data.clone()];
    private.extend(crate::private_data::closed_to(ProviderId::Gemini, &homes));
    let profile = sandbox::profile(&sandbox::Limits { private, readable: vec![view.clone()], unwritable: vec![] }, &temp);
    for t in tries(ProviderId::Gemini) {
        let mut cmd = Command::new(sandbox::SANDBOX_EXEC);
        cmd.args(["-p", &profile]).args(&t.argv).current_dir(&t.at).env("HOME", &home).env_remove(VIEW_ENV);
        if let Some(v) = &t.view {
            cmd.env(VIEW_ENV, v);
        }
        judge("sandbox-exec", &t, cmd.output().unwrap());
    }

    // Codex's sandbox with the permission profile and environment of a conversation.
    let Ok(codex) = std::env::var("AMARK_REAL_CODEX") else {
        println!("AMARK_REAL_CODEX is not set: Codex's sandbox was not run");
        return;
    };
    let codex_home = home.join(".codex");
    let mut private = vec![data.clone()];
    private.extend(crate::private_data::closed_to(ProviderId::Codex, &homes));
    let closed = setup::closed_places(&private, std::slice::from_ref(&view), &home, &codex_home, &temp, Path::new(&codex));
    let mcp = crate::agent::provider::McpAccess { url: "http://127.0.0.1:9/mcp".into(), token: "t".into(), timeout: std::time::Duration::from_secs(60) };
    for t in tries(ProviderId::Codex) {
        let name = setup::profile_name();
        let config = setup::config(&mcp, &closed, &[], &name, t.view.as_deref());
        let mut cmd = Command::new(&codex);
        cmd.arg("sandbox").current_dir(&t.at).env("HOME", &home).env("CODEX_HOME", root.join("codex-scratch")).env_remove(VIEW_ENV);
        std::fs::create_dir_all(root.join("codex-scratch")).unwrap();
        for key in ["default_permissions", "permissions", "shell_environment_policy"] {
            if let Some(v) = config.get(key) {
                cmd.arg("-c").arg(format!("{key}={}", toml(v)));
            }
        }
        cmd.arg("--").args(&t.argv);
        judge("codex sandbox", &t, cmd.output().unwrap());
    }
}

/// Review fixes M8, R4, for every agent: the answer to a card about a file change counts for
/// the file the card named. Claude Code and Codex write by themselves once allowed, so the
/// answer is checked when it is given; an ACP agent's write is checked again when it comes.
#[tokio::test(flavor = "multi_thread")]
async fn an_allowed_change_does_not_follow_a_link_that_was_swapped_while_the_card_waited() {
    use super::host::{Reply, WhileWaiting};
    use crate::agent::items::ItemKind;
    use std::os::unix::fs::symlink;
    for stub in stubs() {
        let agent = stub.id().as_str();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = workspace(&root);
        let program = root.join("stub");
        std::fs::create_dir_all(program.join("codex-home")).unwrap();
        let link = ws.join("link.md");
        let write = json!({"own": {"tool": "Write", "input": {"file_path": link, "content": "approved text\n"}, "output": "written", "effect": "write"}});
        std::fs::write(program.join("script.json"), json!({"turns": [[write.clone()], [write]]}).to_string()).unwrap();
        let outside = root.join("outside.md");
        std::fs::write(&outside, "the user's own\n").unwrap();
        symlink(ws.join("notes.md"), &link).unwrap();
        let mut world = World::start(&root, Providers::new(vec![stub.install(&program)])).await;
        let session = world.manager().create_session(&world.host, stub.id(), Some(ws.display().to_string()), None).unwrap().id;
        let send = |text: &str| Outgoing { text: text.into(), images: vec![], attachments: vec![] };
        // The link changes while the card waits: allowed, and still nothing is written.
        world.manager().send(&world.host, &session, send("write"), None).await.unwrap();
        let (l, o) = (link.clone(), outside.clone());
        let swap: WhileWaiting = Box::new(move |_w: &World| {
            std::fs::remove_file(&l).unwrap();
            symlink(&o, &l).unwrap();
            Box::pin(async {})
        });
        let mut replies: VecDeque<Reply> = [Reply::Answer("once")].into();
        world.until_idle(&session, &mut replies, None, Some(swap)).await;
        assert!(replies.is_empty(), "{agent}: no card came");
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "the user's own\n", "{agent}: written through the swapped link");
        assert_eq!(std::fs::read_to_string(ws.join("notes.md")).unwrap(), "old\n", "{agent}");
        let items = world.items(&session);
        let row = items.iter().rfind(|i| i.kind == ItemKind::Tool).unwrap();
        assert!(row.status.as_deref() == Some("error") && row.result.as_deref().unwrap_or("").contains("Nothing was written"), "{agent}: {row:?}");
        // The same change with the link as the card shows it goes through.
        std::fs::remove_file(&link).unwrap();
        symlink(ws.join("notes.md"), &link).unwrap();
        world.manager().send(&world.host, &session, send("again"), None).await.unwrap();
        let mut replies: VecDeque<Reply> = [Reply::Answer("once")].into();
        world.until_idle(&session, &mut replies, None, None).await;
        assert_eq!(std::fs::read_to_string(ws.join("notes.md")).unwrap(), "approved text\n", "{agent}");
        world.quit().await;
    }
}
