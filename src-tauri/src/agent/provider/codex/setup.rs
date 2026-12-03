//! How a Codex conversation is set up: which versions AMark speaks to, the configuration override
//! that gives Codex AMark's tools and closes what agents never read, the check that Codex applied
//! it, and a user message in the protocol's form.
//!
//! The keys are those of Codex 0.172 (`codex app-server generate-json-schema`, the config keys
//! checked with `codex sandbox` and a real `thread/start`).

use crate::agent::message;
use crate::agent::provider::child;
use crate::agent::provider::version::{self, Verdict};
use crate::agent::provider::{McpAccess, ModelChoice, UserMessage};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

/// The version AMark was tested with. Patch releases of its minor version are accepted.
pub const TESTED: &str = "0.172.0";
/// The start of the name of AMark's permission profile in Codex's configuration.
const PROFILE: &str = "amark-";
/// Asked of Codex for every conversation: each command comes to AMark first (Codex 0.172 asks
/// also for `ls`), and AMark's own read-only tier says which run without a card. With
/// `on-request` Codex ran any command in its sandbox unasked.
pub const APPROVAL_POLICY: &str = "untrusted";
pub const OWN_SERVER: &str = "Your Codex configuration has an MCP server of its own named “amark” (mcp_servers.amark). In a chat AMark gives Codex its tools under that name, and Codex cannot hold both. Rename yours in Codex's config.toml (for example to amark-cli), then send the message again.";

/// A profile name nobody can know beforehand. Codex merges every configuration layer into a
/// profile of the same name, so with a fixed name the user's or a trusted project's
/// `config.toml` could add `"<AMark's data>/sources" = "read"` to it and open what AMark closed
/// (seen with Codex 0.172: the more specific entry wins).
pub fn profile_name() -> String {
    format!("{PROFILE}{}", uuid::Uuid::new_v4().simple())
}

/// Codex's features that would give the agent ways around AMark's cards (its own browser, apps
/// and plugins with MCP servers of their own, agents and goals that run turns by themselves) or
/// items the chat cannot show.
const OFF: &[&str] = &[
    "apps",
    "plugins",
    "skill_mcp_dependency_install",
    "multi_agent",
    "multi_agent_v2",
    "goals",
    "image_generation",
    "computer_use",
    "browser_use",
    "browser_use_external",
    "in_app_browser",
];

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// `userAgent` of `initialize` is `<client>/<codex version> (<system>) ...`.
pub fn version_of(user_agent: &str) -> &str {
    user_agent.split_whitespace().next().and_then(|w| w.split_once('/')).map(|(_, v)| v).unwrap_or("")
}

/// The version rule shared by every agent (`provider::version`), for Codex.
pub fn judge(user_agent: &str) -> Verdict {
    version::judge("Codex", version_of(user_agent), TESTED)
}

/// What AMark uses of the protocol, by the schema file that must name it: the requests it sends,
/// the notifications it reads, the requests it answers and the answers it gives them.
const USED: &[(&str, &[&str])] = &[
    ("ClientRequest.json", &["initialize", "account/read", "config/read", "model/list", "thread/start", "thread/resume", "turn/start", "turn/interrupt", "turn/steer"]),
    ("ClientNotification.json", &["initialized"]),
    (
        "ServerNotification.json",
        &[
            "item/started",
            "item/completed",
            "item/agentMessage/delta",
            "item/reasoning/summaryTextDelta",
            "item/reasoning/textDelta",
            "item/commandExecution/outputDelta",
            "item/fileChange/outputDelta",
            "thread/tokenUsage/updated",
            "turn/started",
            "turn/completed",
        ],
    ),
    ("ServerRequest.json", &["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]),
    ("CommandExecutionRequestApprovalResponse.json", &["accept", "decline", "cancel"]),
    ("FileChangeRequestApprovalResponse.json", &["accept", "decline", "cancel"]),
];

/// The parameters AMark sets, by the definition in the v2 schema bundle that must have them.
const FIELDS: &[(&str, &[&str])] = &[
    ("ThreadStartParams", &["cwd", "approvalPolicy", "approvalsReviewer", "developerInstructions", "config", "model"]),
    ("ThreadResumeParams", &["threadId", "cwd", "approvalPolicy", "approvalsReviewer", "developerInstructions", "config", "model"]),
    ("TurnStartParams", &["threadId", "input"]),
    ("TurnSteerParams", &["threadId", "expectedTurnId", "input"]),
    ("TurnInterruptParams", &["threadId", "turnId"]),
];

fn enum_values(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(o) => {
            if let Some(Value::Array(values)) = o.get("enum") {
                out.extend(values.iter().filter_map(Value::as_str).map(str::to_owned));
            }
            o.values().for_each(|v| enum_values(v, out));
        }
        Value::Array(a) => a.iter().for_each(|v| enum_values(v, out)),
        _ => {}
    }
}

/// What AMark uses that a schema bundle (`codex app-server generate-json-schema --out <dir>`)
/// does not offer; empty: all of it is there.
pub fn missing_in_schema(dir: &Path) -> Vec<String> {
    let read = |name: &str| std::fs::read_to_string(dir.join(name)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let mut missing = Vec::new();
    for (file, names) in USED {
        let mut found = Vec::new();
        if let Some(v) = read(file) {
            enum_values(&v, &mut found);
        }
        missing.extend(names.iter().filter(|n| !found.iter().any(|f| f == *n)).map(|n| (*n).to_owned()));
    }
    let bundle = read("codex_app_server_protocol.v2.schemas.json").unwrap_or(Value::Null);
    for (definition, fields) in FIELDS {
        let props = bundle.pointer(&format!("/definitions/{definition}/properties")).and_then(Value::as_object);
        missing.extend(fields.iter().filter(|f| !props.is_some_and(|p| p.contains_key(**f))).map(|f| format!("{definition}.{f}")));
    }
    missing
}

/// The check a newer Codex must pass before it runs: the schema of its protocol, generated by the
/// program itself, offers everything AMark uses. `Err`: the sentence for the user.
pub async fn check_newer(bin: &Path, user_agent: &str) -> Result<(), String> {
    let found = version_of(user_agent);
    let dir = tempfile::Builder::new().prefix("amark-codex-schema-").tempdir().map_err(|e| format!("AMark could not check this Codex: {e}"))?;
    let out = dir.path().to_str().unwrap_or_default().to_owned();
    child::run_quick(bin, &["app-server", "generate-json-schema", "--out", &out]).await;
    let missing = missing_in_schema(dir.path());
    if missing.is_empty() {
        Ok(())
    } else {
        Err(version::incompatible("Codex", found, TESTED, &missing))
    }
}

/// What the agent's sandbox may not read, and the parts of those places it still needs.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Closed {
    pub deny: Vec<PathBuf>,
    pub read: Vec<PathBuf>,
}

/// AMark's own data and the other agents' own folders (`private`: `SpawnRequest::private`), the
/// token folders of every AMark run, Claude Code's settings and sign-in, and Codex's own folder
/// (`codex_home`, and `~/.codex` when that is another one) except what a sandboxed command needs
/// from it: skills, the shell snapshot and the helper programs Codex puts on `PATH`. `check`:
/// what of AMark's data stays readable: the chat's own copy of the approval records
/// (`guard::store::VIEW_ENV`).
pub fn closed_places(private: &[PathBuf], check: &[PathBuf], home: &Path, codex_home: &Path, temp: &Path, bin: &Path) -> Closed {
    let real = |p: &Path| crate::fsutil::canonical_path(p);
    let mut out = Closed::default();
    let mut codex_homes = vec![codex_home.to_path_buf()];
    if real(&home.join(".codex")) != real(codex_home) {
        codex_homes.push(home.join(".codex"));
    }
    let mut wanted: Vec<PathBuf> = private.to_vec();
    wanted.extend([home.join(".claude"), home.join(".claude.json")]);
    // The sign-in and the settings (which may hold tokens) wherever a link leads them.
    for dir in &codex_homes {
        wanted.extend(["auth.json", ".credentials.json", "config.toml"].map(|f| dir.join(f)));
    }
    wanted.extend(codex_homes);
    // The folders with the MCP tokens of other runs of AMark (a pattern, as Claude's deny rules).
    wanted.extend([temp.join("amark-*"), temp.join("amark-*/**")]);
    for p in wanted {
        for p in [p.clone(), real(&p)] {
            if p.is_absolute() && p.to_str().is_some() && !out.deny.contains(&p) {
                out.deny.push(p);
            }
        }
    }
    let mut needed: Vec<PathBuf> = ["skills", "shell_snapshots", "tmp", "packages"].iter().map(|d| codex_home.join(d)).collect();
    needed.extend(check.iter().cloned());
    // A Codex installed inside its own folder must still be able to start its helpers.
    if let Some(dir) = real(bin).parent().filter(|d| d.starts_with(real(codex_home)) && *d != real(codex_home)) {
        needed.push(dir.to_path_buf());
    }
    for p in needed {
        for p in [p.clone(), real(&p)] {
            if p.is_absolute() && p.to_str().is_some() && !out.read.contains(&p) {
                out.read.push(p);
            }
        }
    }
    out
}

/// The `config` override of `thread/start` and `thread/resume`. `others`: the MCP servers of the
/// user's own configuration, which are switched off (Claude's `--strict-mcp-config`).
/// `check_store`: the chat's copy of the approval records, named to every command Codex runs
/// whatever the user's `shell_environment_policy` lets through.
pub fn config(mcp: &McpAccess, closed: &Closed, others: &[String], profile: &str, check_store: Option<&Path>) -> Value {
    let mut filesystem = Map::new();
    for (paths, access) in [(&closed.deny, "deny"), (&closed.read, "read")] {
        for p in paths.iter().filter_map(|p| p.to_str()) {
            filesystem.insert(p.to_owned(), json!(access));
        }
    }
    let mut servers = Map::new();
    for name in others.iter().filter(|n| *n != "amark") {
        servers.insert(name.clone(), json!({"enabled": false}));
    }
    servers.insert(
        "amark".to_owned(),
        json!({
            "url": mcp.url,
            "http_headers": {"Authorization": format!("Bearer {}", mcp.token)},
            // A card may wait for hours.
            "tool_timeout_sec": mcp.timeout.as_secs(),
            // AMark's server asks the user itself (`ConsentPath::ServerSide`).
            "default_tools_approval_mode": "approve",
            "enabled": true,
            // Without AMark's tools there is no conversation.
            "required": true,
        }),
    );
    let mut config = json!({
        "default_permissions": profile,
        "permissions": {profile: {"extends": ":read-only", "filesystem": filesystem}},
        "mcp_servers": servers,
        "features": OFF.iter().map(|f| ((*f).to_owned(), json!(false))).collect::<Map<_, _>>(),
        // Never "live": that would fetch addresses the model chooses, without a card.
        "web_search": "cached",
    });
    if let Some(dir) = check_store.and_then(Path::to_str) {
        config["shell_environment_policy"] = json!({"set": {crate::guard::store::VIEW_ENV: dir}});
    }
    config
}

/// The parameters of `thread/start`, or with `resume` of `thread/resume`. No `sandbox` field:
/// Codex does not take it together with a permission profile; the profile extends `:read-only`.
pub fn thread_params(cwd: &Path, resume: Option<&str>, model: Option<&str>, briefing: &str, config: Value) -> Value {
    let mut p = json!({
        "cwd": cwd,
        "developerInstructions": briefing,
        "approvalPolicy": APPROVAL_POLICY,
        "approvalsReviewer": "user",
        "config": config,
    });
    if let Some(m) = model.filter(|m| !m.is_empty() && *m != "default") {
        p["model"] = json!(m);
    }
    if let Some(id) = resume {
        p["threadId"] = json!(id);
        p["excludeTurns"] = json!(true);
    }
    p
}

/// Did Codex set the conversation up as asked? Anything else (an older or newer protocol, a
/// managed configuration that overrides AMark's) must not run.
pub fn confirm(response: &Value, profile_name: &str) -> Result<(), String> {
    let sandbox = response.get("sandbox").unwrap_or(&Value::Null);
    let profile = response.get("activePermissionProfile").unwrap_or(&Value::Null);
    let mut wrong = Vec::new();
    if text(response, "approvalPolicy") != APPROVAL_POLICY || text(response, "approvalsReviewer") != "user" {
        wrong.push("asking you for approval");
    }
    if text(sandbox, "type") != "readOnly" || sandbox.get("networkAccess") == Some(&Value::Bool(true)) {
        wrong.push("the read-only sandbox");
    }
    if !profile_name.starts_with(PROFILE) || text(profile, "id") != profile_name || text(profile, "extends") != ":read-only" {
        wrong.push("AMark's read boundary");
    }
    if wrong.is_empty() {
        return Ok(());
    }
    Err(format!(
        "Codex did not set this conversation up with {}, so AMark will not use it. Check for managed settings of Codex (requirements.toml); AMark was tested with Codex {TESTED}.",
        wrong.join(" and ")
    ))
}

/// The input of `turn/start`: images, then attached text, then what the user typed.
pub fn input(message: &UserMessage) -> Value {
    let mut out: Vec<Value> = message
        .images
        .iter()
        .map(|i| json!({"type": "image", "url": format!("data:{};base64,{}", i.mime, base64::engine::general_purpose::STANDARD.encode(&i.bytes))}))
        .collect();
    out.extend(message.attachments.iter().map(|a| json!({"type": "text", "text": message::attachment_block(a)})));
    if !message.text.trim().is_empty() || out.is_empty() {
        out.push(json!({"type": "text", "text": message.text}));
    }
    Value::Array(out)
}

/// The picker's entries: `default`, then what `model/list` offers.
pub fn models(list: &Value) -> Vec<ModelChoice> {
    let mut out = vec![ModelChoice::new("default", "Default")];
    for m in list.get("data").and_then(Value::as_array).into_iter().flatten() {
        let id = text(m, "model");
        if id.is_empty() || m.get("hidden") == Some(&Value::Bool(true)) || out.iter().any(|c| c.id == id) {
            continue;
        }
        let label = text(m, "displayName");
        out.push(ModelChoice::new(id, if label.is_empty() { id } else { label }));
    }
    out
}

/// Offered until Codex has been asked (`model/list`).
pub fn fixed_models() -> Vec<ModelChoice> {
    [("default", "Default"), ("gpt-6.2-sol", "GPT-6.2-Sol"), ("gpt-6.2-astra", "GPT-6.2-Astra")].into_iter().map(|(id, label)| ModelChoice::new(id, label)).collect()
}

/// `account/read`: signed in, and the address shown for it.
pub fn account(response: &Value) -> (bool, Option<String>) {
    let account = response.get("account").filter(|a| !a.is_null());
    let needed = response.get("requiresOpenaiAuth") != Some(&Value::Bool(false));
    (account.is_some() || !needed, account.and_then(|a| a.get("email")).and_then(Value::as_str).map(str::to_owned))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::items::Attachment;
    use crate::agent::message::Image;
    use std::time::Duration;

    #[test]
    fn the_tested_minor_version_runs_a_newer_one_is_checked_an_older_one_refused() {
        assert_eq!(judge("amark/0.172.0 (Mac OS 27.2.1; arm64) unknown (amark; 0.1.0)"), Verdict::Tested);
        assert_eq!(judge("amark/0.172.9 (x)"), Verdict::Tested);
        assert_eq!(judge("amark/0.173.0 (x)"), Verdict::Newer);
        assert_eq!(judge("amark/1.172.0"), Verdict::Newer);
        for other in ["amark/0.171.0 (x)", "nonsense", ""] {
            let Verdict::Refused(e) = judge(other) else { panic!("{other}") };
            assert!(e.contains("Codex") && e.contains("0.172.0"), "{e}");
        }
    }

    #[test]
    fn the_schema_of_the_tested_codex_has_what_amark_uses() {
        // Generated by `codex app-server generate-json-schema` 0.172.0 and cut down to what is checked.
        let dir = tempfile::tempdir().unwrap();
        let names = |list: &[&str]| json!({"oneOf": list.iter().map(|m| json!({"properties": {"method": {"enum": [m]}}})).collect::<Vec<_>>()});
        for (file, list) in USED {
            std::fs::write(dir.path().join(file), names(list).to_string()).unwrap();
        }
        let defs: Map<String, Value> = FIELDS.iter().map(|(d, f)| ((*d).to_owned(), json!({"properties": f.iter().map(|f| ((*f).to_owned(), json!({}))).collect::<Map<_, _>>()}))).collect();
        std::fs::write(dir.path().join("codex_app_server_protocol.v2.schemas.json"), json!({"definitions": defs}).to_string()).unwrap();
        assert!(missing_in_schema(dir.path()).is_empty());
        std::fs::write(dir.path().join("ClientRequest.json"), names(&["initialize", "thread/start"]).to_string()).unwrap();
        assert!(missing_in_schema(dir.path()).contains(&"turn/steer".to_owned()));
        assert_eq!(missing_in_schema(&dir.path().join("nothing")).len(), USED.iter().map(|u| u.1.len()).sum::<usize>() + FIELDS.iter().map(|f| f.1.len()).sum::<usize>());
    }

    /// The real program's schema, when `AMARK_REAL_CODEX` names it.
    #[tokio::test]
    #[ignore = "needs a real codex (AMARK_REAL_CODEX=<path>)"]
    async fn real_codex_schema_has_what_amark_uses() {
        let bin = std::path::PathBuf::from(std::env::var("AMARK_REAL_CODEX").unwrap());
        check_newer(&bin, &format!("amark/{TESTED}")).await.unwrap();
    }

    fn mcp() -> McpAccess {
        McpAccess { url: "http://127.0.0.1:5/mcp".into(), token: "tok".into(), timeout: Duration::from_secs(43800) }
    }

    #[test]
    fn the_override_closes_private_places_and_gives_only_amarks_server() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().canonicalize().unwrap();
        let data = home.join("Library/Application Support/com.atseland.amark");
        let codex = home.join("codex-elsewhere");
        // What the manager hands over: AMark's data and the other agents' own folders.
        let mut private = vec![data.clone()];
        private.extend(crate::private_data::closed_to(crate::agent::provider::ProviderId::Codex, &crate::private_data::agent_homes_in(&home, &|_| None)));
        let view = data.join("policy/views/0123456789abcdef0123456789abcdef");
        let closed = closed_places(&private, std::slice::from_ref(&view), &home, &codex, &home.join("tmp"), Path::new("/opt/codex/bin/codex"));
        for p in [data.clone(), home.join(".claude"), home.join(".claude.json"), home.join(".gemini"), home.join(".config/gcloud/application_default_credentials.json"), codex.clone(), home.join(".codex"), home.join("tmp/amark-*"), home.join("tmp/amark-*/**")] {
            assert!(closed.deny.contains(&p), "{p:?} in {closed:?}");
        }
        assert!(closed.read.contains(&codex.join("skills")) && !closed.read.iter().any(|p| p.starts_with(home.join(".codex"))), "{closed:?}");
        let name = profile_name();
        assert!(name.starts_with("amark-") && name.len() > 30 && name != profile_name(), "{name}");
        let c = config(&mcp(), &closed, &["theirs".into(), "dotted.name".into(), "amark".into()], &name, Some(&view));
        assert_eq!(c["shell_environment_policy"]["set"]["AMARK_CHECK_STORE"], view.to_str().unwrap());
        assert!(config(&mcp(), &closed, &[], &name, None).get("shell_environment_policy").is_none());
        assert_eq!(c["default_permissions"], name.as_str());
        assert_eq!(c["permissions"].as_object().unwrap().len(), 1);
        let profile = &c["permissions"][&name];
        assert_eq!(profile["extends"], ":read-only");
        assert_eq!(profile["filesystem"][data.to_str().unwrap()], "deny");
        assert_eq!(profile["filesystem"][codex.join("skills").to_str().unwrap()], "read");
        // Of AMark's data only the chat's own copy of the approval records is readable: not the
        // shared store, whose records are of every project (review fixes M8, R3).
        let open: Vec<&String> = profile["filesystem"].as_object().unwrap().iter().filter(|(k, v)| Path::new(k).starts_with(&data) && *v == "read").map(|(k, _)| k).collect();
        assert_eq!(open, [view.to_str().unwrap()], "{open:?}");
        for shared in ["policy/approvals", "policy/removals", "policy/last-valid", "policy", "policy/views"] {
            assert!(profile["filesystem"].get(data.join(shared).to_str().unwrap()).is_none(), "{shared}");
        }
        assert_eq!(c["mcp_servers"]["theirs"], json!({"enabled": false}));
        assert_eq!(c["mcp_servers"]["dotted.name"], json!({"enabled": false}));
        let ours = &c["mcp_servers"]["amark"];
        assert_eq!(ours["http_headers"]["Authorization"], "Bearer tok");
        assert_eq!((ours["tool_timeout_sec"].as_u64(), ours["enabled"].as_bool()), (Some(43800), Some(true)));
        assert_eq!(c["web_search"], "cached");
        assert!(OFF.iter().all(|f| c["features"][f] == false));
    }

    #[test]
    fn a_linked_sign_in_file_is_closed_where_it_really_lies() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().canonicalize().unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::create_dir_all(home.join("dotfiles")).unwrap();
        std::fs::write(home.join("dotfiles/auth.json"), "x").unwrap();
        std::os::unix::fs::symlink(home.join("dotfiles/auth.json"), home.join(".codex/auth.json")).unwrap();
        let closed = closed_places(&[], &[], &home, &home.join(".codex"), &home.join("tmp"), Path::new("/opt/codex"));
        assert!(closed.deny.contains(&home.join("dotfiles/auth.json")), "{closed:?}");
    }

    #[test]
    fn a_codex_installed_in_its_own_folder_stays_runnable() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().canonicalize().unwrap();
        let bin = home.join(".codex/standalone/bin/codex");
        let closed = closed_places(&[], &[], &home, &home.join(".codex"), &home.join("tmp"), &bin);
        assert!(closed.read.contains(&home.join(".codex/standalone/bin")), "{closed:?}");
        assert!(!closed.read.contains(&home.join(".codex")));
    }

    #[test]
    fn thread_parameters_carry_the_briefing_and_never_a_sandbox_mode() {
        let p = thread_params(Path::new("/w"), None, Some("default"), "BRIEF", json!({}));
        assert_eq!((p["developerInstructions"].as_str(), p["approvalPolicy"].as_str(), p["cwd"].as_str()), (Some("BRIEF"), Some("untrusted"), Some("/w")));
        assert!(p.get("model").is_none() && p.get("threadId").is_none() && p.get("sandbox").is_none());
        let p = thread_params(Path::new("/w"), Some("t1"), Some("gpt-x"), "BRIEF", json!({}));
        assert_eq!((p["threadId"].as_str(), p["model"].as_str(), p["developerInstructions"].as_str()), (Some("t1"), Some("gpt-x"), Some("BRIEF")));
    }

    #[test]
    fn a_conversation_codex_set_up_otherwise_is_refused() {
        let good = json!({"approvalPolicy": "untrusted", "approvalsReviewer": "user", "sandbox": {"type": "readOnly", "networkAccess": false}, "activePermissionProfile": {"id": "amark-1f", "extends": ":read-only"}});
        assert_eq!(confirm(&good, "amark-1f"), Ok(()));
        assert!(confirm(&good, "amark-2e").is_err(), "another profile than the one AMark sent");
        for (key, value) in [
            ("approvalPolicy", json!("never")),
            ("approvalPolicy", json!("on-request")),
            ("activePermissionProfile", json!({"id": "amark-1f", "extends": ":workspace"})),
            ("approvalsReviewer", json!("auto_review")),
            ("sandbox", json!({"type": "dangerFullAccess"})),
            ("sandbox", json!({"type": "readOnly", "networkAccess": true})),
            ("activePermissionProfile", Value::Null),
            ("activePermissionProfile", json!({"id": ":read-only"})),
        ] {
            let mut bad = good.clone();
            bad[key] = value;
            assert!(confirm(&bad, "amark-1f").unwrap_err().contains("AMark will not use it"), "{bad}");
        }
    }

    #[test]
    fn a_message_is_images_attachments_and_text() {
        let m = UserMessage { text: "look".into(), images: vec![Image { mime: "image/png", bytes: vec![1, 2, 3], name: None }], attachments: vec![Attachment { label: "a.md".into(), text: "x".into() }] };
        let v = input(&m);
        assert_eq!(v[0], json!({"type": "image", "url": "data:image/png;base64,AQID"}));
        assert!(v[1]["text"].as_str().unwrap().contains("a.md"));
        assert_eq!(v[2], json!({"type": "text", "text": "look"}));
        let only_image = UserMessage { text: " ".into(), images: m.images.clone(), attachments: vec![] };
        assert_eq!(input(&only_image).as_array().unwrap().len(), 1);
    }

    #[test]
    fn models_and_account_as_codex_reports_them() {
        let list = json!({"data": [{"model": "gpt-a", "displayName": "GPT-A", "hidden": false}, {"model": "secret", "hidden": true}]});
        assert_eq!(models(&list), [ModelChoice::new("default", "Default"), ModelChoice::new("gpt-a", "GPT-A")]);
        assert_eq!(account(&json!({"account": null, "requiresOpenaiAuth": true})), (false, None));
        assert_eq!(account(&json!({"account": {"type": "chatgpt", "email": "a@b.c"}, "requiresOpenaiAuth": true})), (true, Some("a@b.c".into())));
        assert_eq!(account(&json!({"account": null, "requiresOpenaiAuth": false})), (true, None));
        assert_eq!(account(&json!({"account": {"type": "apiKey"}})), (true, None));
    }
}
