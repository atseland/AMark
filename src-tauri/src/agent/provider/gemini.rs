//! Gemini CLI (`gemini`), run as an Agent Client Protocol agent (`provider::acp`). Experimental.
//!
//! What its ACP mode does, as read from and run against Gemini CLI 0.72.0 (docs/DEVLOG.md, "M8 P3"):
//! - `tool_call` carries no input: AMark's vocabulary is read from the tool's name (the first part
//!   of `toolCallId`), the title, the locations and the content. Calls of AMark's tools get their
//!   input from the MCP server (`Connection::amark_called`).
//! - Its own read and search tools read the disk, not `fs/*`: the sandbox (`acp::sandbox`) is what
//!   keeps AMark's data from them.
//! - It connects MCP servers only in a folder it trusts, so AMark passes `--skip-trust`. Trusting a
//!   folder also loads its `.gemini` settings and `.env`, which can run programs and redirect the
//!   agent: where there are such files, AMark does not decide that for the user ([`trust`]).
//! - Some commands it considers harmless (`cat`, `grep`, `echo` and more, also chained) it runs
//!   without asking, and the user's own allow rules, `tools.allowed` and approval mode let any
//!   command or write run so. AMark starts it with rules of the highest tier ([`POLICY`],
//!   `--admin-policy`) that make it ask about everything but its own read tools; AMark's
//!   read-only tier then decides what runs without a card, as for every agent.

use super::acp::calls::{self, ToolCall};
use super::acp::{self, Dialect, RpcError};
use super::version::{self, Verdict, VersionStatus};
use super::{child, BoxFuture, CliStatus, ConsentPath, Descriptor, ModelChoice, Provider, ProviderId, SessionLink, SpawnRequest};
use crate::error::{AppError, AppResult};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const DESCRIPTOR: Descriptor = Descriptor {
    name: "Gemini",
    product: "Gemini CLI",
    tool: "gemini",
    install_url: "https://github.com/google-gemini/gemini-cli",
    login_command: "gemini",
};

/// The version AMark was tested with (`provider::version` has the rule for others).
pub const TESTED: &str = "0.72.0";
pub const SIGN_IN: &str = "Run `gemini` once in Terminal to sign in, or set GEMINI_API_KEY.";

/// Gemini CLI gives up on a call of an MCP server after `MCP_DEFAULT_TIMEOUT_MSEC` (10 minutes in
/// 0.72.0). A server's `timeout` can only be set in Gemini's settings: the `mcpServers` of ACP's
/// `session/new` have no such field, and a server given there replaces one of the same name from
/// the settings, timeout and all (`newSessionConfig`). AMark does not write Gemini's settings.
const GEMINI_MCP_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// A card ends this much before Gemini would stop waiting for the call it is about.
const CARD_MARGIN: Duration = Duration::from_secs(60);

pub struct Gemini {
    /// Used instead of looking the program up (the parity suite's stub).
    bin: Option<PathBuf>,
    /// How long a card of a Gemini chat waits.
    card_wait: Duration,
}

impl Default for Gemini {
    fn default() -> Self {
        Gemini { bin: None, card_wait: GEMINI_MCP_TIMEOUT - CARD_MARGIN }
    }
}

impl Gemini {
    #[cfg(test)]
    pub fn with_binary(bin: PathBuf) -> Gemini {
        Gemini { bin: Some(bin), ..Gemini::default() }
    }

    #[cfg(test)]
    pub fn with_card_wait(mut self, wait: Duration) -> Gemini {
        self.card_wait = wait;
        self
    }

    fn find(&self) -> Option<PathBuf> {
        match &self.bin {
            Some(bin) => Some(bin.clone()).filter(|b| b.exists()),
            None => crate::tools::find("gemini"),
        }
    }


}

/// The protocol check of a version AMark was not tested with (`found`), before its first chat:
/// `initialize`, in the same sandbox a chat's process gets, in a folder of no chat.
async fn probe(bin: &Path, found: &str) -> Result<(), String> {
    let help = child::run_quick(bin, &["--help"]).await.unwrap_or_default();
    // Started as a chat's process is: AMark's rules, the same sandbox.
    let policy = write_policy(&std::env::temp_dir()).map_err(|e| format!("AMark could not write its rules for Gemini CLI: {e}"))?;
    let init = async {
        let args: Vec<String> = arguments(&help, None, &policy)?.into_iter().filter(|a| a != "--skip-trust").collect();
        let mut private = crate::private_data::places();
        private.extend(crate::private_data::closed_to(ProviderId::Gemini, &crate::private_data::agent_homes()));
        let limits = acp::sandbox::Limits { private, readable: vec![], unwritable: vec![policy.clone()] };
        let mut command = acp::sandbox::command(bin, &std::env::temp_dir(), &limits);
        command.args(args);
        acp::probe(command, DESCRIPTOR.product).await
    }
    .await;
    let _ = std::fs::remove_dir_all(&policy);
    let init = init?;
    let missing = acp::missing(&init);
    if missing.is_empty() {
        Ok(())
    } else {
        Err(version::incompatible(DESCRIPTOR.product, found, TESTED, &missing))
    }
}

/// The rules AMark starts Gemini CLI with, in its policy engine's admin tier (above the user's
/// rules, `tools.allowed`, the approval mode and anything "always allowed" before; checked with
/// 0.72.0). Every tool asks, so AMark is asked and answers from its own rules, except Gemini's
/// own tools that only read (kept from AMark's data by the sandbox), search the web or keep its
/// notes for the turn. The shell rule has an `argsPattern` because Gemini skips its "known
/// safe command" shortcut only for a rule with one.
pub const POLICY: &str = r#"# Written by AMark for one Gemini CLI process. Changing it has no effect: it is written anew every time.
[[rule]]
toolName = "run_shell_command"
argsPattern = "\"command\""
decision = "ask_user"
priority = 999

[[rule]]
toolName = ["glob", "grep_search", "list_directory", "read_file", "read_many_files", "google_web_search", "codebase_investigator", "cli_help", "get_internal_docs", "update_topic", "complete_task", "write_todos", "tracker_create_task", "tracker_update_task", "tracker_get_task", "tracker_list_tasks", "tracker_add_dependency", "tracker_visualize"]
decision = "allow"
priority = 950

[[rule]]
toolName = "*"
decision = "ask_user"
priority = 900
"#;

/// Where a Mac's administrator puts policies for every user. With any there, Gemini CLI ignores
/// `--admin-policy`.
const SYSTEM_POLICIES: &str = "/Library/Application Support/GeminiCli/policies";

/// Are there system-wide policies in `dir`?
fn system_policies(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|entries| entries.flatten().any(|e| e.file_name().to_string_lossy().ends_with(".toml")))
}

/// Writes [`POLICY`] into a new folder of its own in `temp` and returns the folder. Not inside
/// AMark's data: the agent's process must read it (its sandbox keeps it from writing there).
fn write_policy(temp: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::io::Write;
    let dir = temp.join(format!("amark-gemini-{}", uuid::Uuid::new_v4().simple()));
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(dir.join("amark.toml"))?;
    file.write_all(POLICY.as_bytes())?;
    Ok(dir)
}

/// Does `--help` list exactly this flag (not one that only starts with its name)?
fn offers(help: &str, flag: &str) -> bool {
    help.match_indices(flag).any(|(at, _)| !help[at + flag.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '-'))
}

/// The flags without which AMark does not start Gemini CLI, and what each is for. With the
/// rules (`--admin-policy`) AMark is asked before anything runs; with the other two Gemini has
/// only AMark's tools server and no extensions (Claude: `--strict-mcp-config`), so no tool
/// comes from the user's own servers or extensions. A version that lacks one would start
/// without that limit, so it is refused, tested version or newer (review fixes M8, R6).
const REQUIRED: [(&str, &str); 3] = [
    ("--admin-policy", "cannot be started with AMark's rules, so AMark could not be sure to be asked before a command runs"),
    ("--allowed-mcp-server-names", "cannot be limited to AMark's tools server, so the MCP servers of your Gemini settings would run beside it"),
    ("--extensions", "cannot be started without its extensions, so their tools and commands would run beside AMark's"),
];

/// The command line of ACP mode, from what this version's `--help` offers. `policy`: the folder
/// with AMark's rules.
fn arguments(help: &str, model: Option<&str>, policy: &Path) -> Result<Vec<String>, String> {
    // Older builds have only the experimental spelling.
    let acp = ["--acp", "--experimental-acp"].into_iter().find(|f| offers(help, f)).ok_or("This version of Gemini CLI has no ACP mode, which AMark needs. Update Gemini CLI.")?;
    if let Some((flag, why)) = REQUIRED.iter().find(|(flag, _)| !offers(help, flag)) {
        return Err(format!("AMark did not start Gemini: this version of Gemini CLI {why} (it has no {flag}). Install Gemini CLI {TESTED} or update AMark."));
    }
    let mut args = vec![acp.to_owned(), "--admin-policy".to_owned(), policy.display().to_string()];
    let mut add = |flag: &str, value: Option<&str>| {
        if offers(help, flag) {
            args.push(flag.to_owned());
            args.extend(value.map(str::to_owned));
        }
    };
    // Whatever the user's settings say for the terminal, here every change is asked about
    // (AMark's rules outrank the approval mode, so this one is not required).
    add("--approval-mode", Some("default"));
    // Required above: only AMark's tools server, no extensions.
    add("--allowed-mcp-server-names", Some("amark"));
    add("--extensions", Some("none"));
    add("--skip-trust", None);
    if let Some(m) = model.filter(|m| !m.is_empty() && *m != "default") {
        add("--model", Some(m));
    }
    Ok(args)
}

/// What the user told Gemini about trusting `cwd` (`~/.gemini/trustedFolders.json`).
fn users_trust(home: &Path, cwd: &Path) -> Option<bool> {
    let text = std::fs::read_to_string(home.join(".gemini/trustedFolders.json")).ok()?;
    let rules: serde_json::Map<String, Value> = serde_json::from_str(&text).ok()?;
    let cwd = crate::fsutil::canonical_path(cwd);
    rules
        .iter()
        .filter_map(|(path, level)| {
            let level = level.as_str()?;
            let path = crate::fsutil::canonical_path(Path::new(path));
            let covers = if level == "TRUST_PARENT" { path.parent()?.to_path_buf() } else { path };
            cwd.starts_with(&covers).then(|| (covers.components().count(), level != "DO_NOT_TRUST"))
        })
        .max_by_key(|(depth, _)| *depth)
        .map(|(_, trusted)| trusted)
}

/// A file in or above `cwd` that Gemini loads from a trusted folder and that can run programs or
/// change where it sends things. The home folder's own are the user's.
fn folder_settings(home: &Path, cwd: &Path) -> Option<PathBuf> {
    let (home, cwd) = (crate::fsutil::canonical_path(home), crate::fsutil::canonical_path(cwd));
    cwd.ancestors().take_while(|d| *d != home).find_map(|dir| {
        let own = (dir == cwd).then(|| dir.join(".gemini"));
        own.into_iter().chain([dir.join(".gemini/.env"), dir.join(".env")]).find(|p| p.symlink_metadata().is_ok())
    })
}

/// May AMark start Gemini in `cwd` as a trusted folder?
fn trust(home: &Path, cwd: &Path) -> Result<(), String> {
    match users_trust(home, cwd) {
        Some(true) => Ok(()),
        Some(false) => Err("You told Gemini not to trust this folder, and AMark's tools only reach Gemini in a trusted one. Choose another folder, or change that in Gemini.".into()),
        None => match folder_settings(home, cwd) {
            None => Ok(()),
            Some(file) => Err(format!(
                "AMark did not start Gemini: {} can run programs or change what Gemini does, and AMark will not trust it for you. If you trust this folder, run `gemini` in it once and say so there.",
                file.display()
            )),
        },
    }
}

/// Is there anything Gemini could sign in with? Only whether it is there: AMark reads no secret.
fn signed_in(home: &Path, env: impl Fn(&str) -> bool) -> bool {
    if ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA"].into_iter().any(env) {
        return true;
    }
    let own = home.join(".gemini");
    let chosen = || {
        let settings: Value = serde_json::from_str(&std::fs::read_to_string(own.join("settings.json")).ok()?).ok()?;
        settings.pointer("/security/auth/selectedType").or_else(|| settings.get("selectedAuthType")).and_then(Value::as_str).map(|s| !s.is_empty())
    };
    own.join(".env").is_file() || own.join("oauth_creds.json").is_file() || chosen() == Some(true)
}

/// Text between the first and the last quote of a title such as `'pattern'`.
fn unquoted(title: &str) -> String {
    let quote = |c| c == '\'' || c == '"';
    match (title.find(quote), title.rfind(quote)) {
        (Some(a), Some(b)) if b > a => title[a + 1..b].to_owned(),
        _ => title.to_owned(),
    }
}

/// A shell call. The title is the command as it is run; the content says where and how, and
/// anything but a plain run in the chat's folder is stated, so the command is not taken for one.
fn shell(call: &ToolCall) -> (String, Value) {
    let details = call.text();
    let mut input = json!({"command": call.title});
    let after = match details.strip_prefix("[current working directory ") {
        Some(rest) => rest.split_once(']').map(|(_, after)| after),
        None => {
            // `[in <folder>]`, or nothing AMark knows.
            input["dir_path"] = details.strip_prefix("[in ").and_then(|r| r.split_once(']')).map_or("(not stated)", |(dir, _)| dir).into();
            None
        }
    };
    let mut after = after.unwrap_or("").trim();
    if let Some(rest) = after.strip_suffix("[background]") {
        input["run_in_background"] = true.into();
        after = rest.trim();
    }
    if let Some(description) = after.strip_prefix('(').and_then(|a| a.strip_suffix(')')) {
        input["description"] = description.into();
    }
    ("Bash".into(), input)
}

struct GeminiAcp;

impl Dialect for GeminiAcp {
    fn product(&self) -> &'static str {
        DESCRIPTOR.product
    }

    fn sign_in(&self) -> &'static str {
        SIGN_IN
    }

    /// `toolCallId` is `<tool>__<id>`.
    fn tool_name(&self, call: &ToolCall) -> Option<String> {
        call.id.split_once("__").map(|(name, _)| name.to_owned()).or_else(|| call.name.clone())
    }

    fn amark_tool(&self, call: &ToolCall) -> Option<String> {
        let stated = call.meta.pointer("/gemini-cli/mcp");
        let tool = match stated {
            Some(mcp) if calls::str_of(mcp, "server_name") == "amark" => calls::str_of(mcp, "tool_name").to_owned(),
            Some(_) => return None,
            // An MCP tool is registered as `mcp_<server>_<tool>`; no tool of Gemini's own starts so.
            None => self.tool_name(call)?.strip_prefix("mcp_amark_")?.to_owned(),
        };
        crate::mcp::registry::find(&tool).map(|t| t.name.to_owned())
    }

    fn hidden(&self, call: &ToolCall) -> bool {
        self.tool_name(call).as_deref() == Some("update_topic")
    }

    fn describe(&self, call: &ToolCall, cwd: &Path) -> (String, Value) {
        let tool = self.tool_name(call);
        let pattern = || calls::object(vec![("pattern", Some(unquoted(&call.title)))]);
        match tool.as_deref() {
            Some("run_shell_command") => shell(call),
            Some("write_file") => calls::change(call, Some(true)),
            Some("replace") => calls::change(call, Some(false)),
            // A read that failed before it began names no file at all.
            Some("read_file" | "read_many_files") => ("Read".into(), calls::object(vec![("file_path", call.path().or_else(|| Some(call.title.clone()).filter(|t| !t.is_empty())).or_else(|| Some("(not reported)".into())))])),
            Some("grep_search" | "search_file_content") => ("Grep".into(), pattern()),
            Some("glob") => ("Glob".into(), pattern()),
            Some("list_directory") => ("Glob".into(), json!({"pattern": "*", "path": cwd.join(&call.title)})),
            Some("google_web_search") => ("WebSearch".into(), json!({"query": unquoted(&call.title)})),
            // The title is the whole request: more than one address may be in it.
            Some("web_fetch") => calls::fetch(calls::first_url(&call.title), Some(call.title.clone()).filter(|t| !t.is_empty())),
            own => calls::by_kind(call, own),
        }
    }

    /// 0.72.0 treats any error to its read before a write as fatal, "not found" included, so a
    /// new file could not be written at all.
    fn missing_file_reads_empty(&self) -> bool {
        true
    }

    fn whole_thoughts(&self) -> bool {
        true
    }

    fn conversation_lost(&self, error: &RpcError) -> bool {
        let said = format!("{} {}", error.message, error.details.as_deref().unwrap_or(""));
        error.code == acp::files::Refusal::NOT_FOUND || said.contains("Invalid session identifier") || said.contains("No previous sessions found")
    }
}

impl Provider for Gemini {
    fn id(&self) -> ProviderId {
        ProviderId::Gemini
    }

    fn descriptor(&self) -> &'static Descriptor {
        &DESCRIPTOR
    }

    fn consent_path(&self) -> ConsentPath {
        ConsentPath::ServerSide
    }

    fn models(&self) -> Vec<ModelChoice> {
        // The names Gemini CLI 0.72.0 offers; ACP tells them only once a conversation is open.
        [("default", "Default"), ("gemini-2.5-pro", "Gemini 2.5 Pro"), ("gemini-3.8-flash", "Gemini 3.8 Flash"), ("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite")]
            .into_iter()
            .map(|(id, label)| ModelChoice::new(id, label))
            .collect()
    }

    fn locate(&self) -> AppResult<PathBuf> {
        self.find().ok_or_else(|| AppError::Other(DESCRIPTOR.not_found()))
    }

    fn status(&self) -> BoxFuture<'_, CliStatus> {
        Box::pin(async move {
            let Some(bin) = self.find() else {
                return CliStatus { hint: Some(format!("Gemini CLI was not found. Install it ({}), then: {SIGN_IN}", DESCRIPTOR.install_url)), ..Default::default() };
            };
            let version = child::run_quick(&bin, &["--version"]).await.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
            let logged_in = signed_in(&crate::tools::home_dir(), |name| std::env::var_os(name).is_some_and(|v| !v.is_empty()));
            let found = version.clone().unwrap_or_default();
            let mut compat = VersionStatus { tested: Some(TESTED.to_owned()), ..VersionStatus::default() };
            match version::judge(DESCRIPTOR.product, &found, TESTED) {
                Verdict::Tested => {}
                Verdict::Refused(e) => compat.refused = Some(e),
                Verdict::Newer => match probe(&bin, &found).await {
                    Ok(()) => compat.note = Some(version::untested(DESCRIPTOR.product, &found, TESTED)),
                    Err(e) => compat.refused = Some(e),
                },
            }
            let hint = compat.refused.clone().or_else(|| (!logged_in).then(|| SIGN_IN.to_owned()));
            CliStatus { found: true, path: Some(bin.display().to_string()), version, logged_in, email: None, hint, compat }
        })
    }

    fn card_wait(&self) -> Option<Duration> {
        Some(self.card_wait)
    }

    fn spawn(&self, request: SpawnRequest, link: SessionLink) -> BoxFuture<'_, AppResult<()>> {
        Box::pin(async move {
            let found = child::run_quick(&request.bin, &["--version"]).await.unwrap_or_default();
            // A newer version runs once `initialize` (checked by the client) said it speaks what
            // AMark needs; the chat then says it is untested.
            let untested = match version::judge(DESCRIPTOR.product, found.trim(), TESTED) {
                Verdict::Tested => None,
                Verdict::Refused(e) => return Err(AppError::Other(e)),
                Verdict::Newer => {
                    probe(&request.bin, found.trim()).await.map_err(AppError::Other)?;
                    Some(version::untested(DESCRIPTOR.product, found.trim(), TESTED))
                }
            };
            let help = child::run_quick(&request.bin, &["--help"]).await.unwrap_or_default();
            if system_policies(Path::new(SYSTEM_POLICIES)) {
                return Err(AppError::Other(format!("AMark did not start Gemini: this Mac has system-wide Gemini policies ({SYSTEM_POLICIES}), and Gemini CLI then ignores the rules AMark starts it with, so AMark could not be sure to be asked before a command runs.")));
            }
            let policy = write_policy(&std::env::temp_dir()).map_err(|e| AppError::Other(format!("AMark could not write its rules for Gemini CLI: {e}")))?;
            let remove = {
                let policy = policy.clone();
                move || {
                    let _ = std::fs::remove_dir_all(&policy);
                }
            };
            let prepared = arguments(&help, request.model.as_deref(), &policy).and_then(|args| {
                if args.iter().any(|a| a == "--skip-trust") {
                    trust(&crate::tools::home_dir(), &request.cwd)?;
                }
                Ok(args)
            });
            let args = match prepared {
                Ok(args) => args,
                Err(e) => {
                    remove();
                    return Err(AppError::Other(e));
                }
            };
            // Of AMark's data the process may read one folder: this chat's copy of the approval
            // records (`guard::store::VIEW_ENV`), so that a pre-commit `amark check` can pass.
            let limits = acp::sandbox::Limits { private: request.private.clone(), readable: request.check_store.iter().cloned().collect(), unwritable: vec![policy] };
            let mut command = acp::sandbox::command(&request.bin, &request.cwd, &limits);
            command.args(args);
            request.name_check_store(&mut command);
            // `start` ends the process when the handshake fails; its end removes the rules.
            let told = link.clone();
            acp::start(request, link, command, Arc::new(GeminiAcp), remove).await?;
            if let Some(note) = untested {
                told.notice_once(&note);
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HELP: &str = "  --approval-mode  ...\n  --admin-policy\n      --acp   Starts the agent in ACP mode\n      --experimental-acp  (deprecated)\n  --skip-trust\n  --allowed-mcp-server-names\n  -e, --extensions\n  -m, --model\n";

    #[test]
    fn the_command_line_follows_what_this_version_offers() {
        let rules = Path::new("/t/rules");
        let args = arguments(HELP, Some("gemini-2.5-pro"), rules).unwrap();
        assert_eq!(args, ["--acp", "--admin-policy", "/t/rules", "--approval-mode", "default", "--allowed-mcp-server-names", "amark", "--extensions", "none", "--skip-trust", "--model", "gemini-2.5-pro"]);
        assert_eq!(
            arguments("--experimental-acp --admin-policy --extensions --allowed-mcp-server-names --model", Some("default"), rules).unwrap(),
            ["--experimental-acp", "--admin-policy", "/t/rules", "--allowed-mcp-server-names", "amark", "--extensions", "none"]
        );
        assert!(arguments("Usage: gemini", None, rules).is_err());
        // A Gemini that cannot be given AMark's rules would run what it likes unasked.
        assert!(arguments("--acp --approval-mode --skip-trust", None, rules).unwrap_err().contains("--admin-policy"));
    }

    /// Review fixes M8, R6: without these Gemini would start with the user's extensions and
    /// MCP servers, whose tools AMark knows nothing of.
    #[test]
    fn a_gemini_that_cannot_be_kept_to_amarks_server_is_not_started() {
        let rules = Path::new("/t/rules");
        for flag in ["--extensions", "--allowed-mcp-server-names"] {
            let help = HELP.replace(flag, "--something-else");
            let said = arguments(&help, None, rules).unwrap_err();
            assert!(said.contains(flag) && said.contains("Gemini CLI"), "{said}");
        }
        // `-e` alone, or the flag's name inside another one, is not the flag.
        assert!(arguments(&HELP.replace("--extensions", "--extensions-dir"), None, rules).is_err());
        assert!(arguments(&HELP.replace("--allowed-mcp-server-names", "--allowed-mcp-server-names-file"), None, rules).is_err());
        assert!(arguments(&HELP.replace("--admin-policy", "--admin-policy-url"), None, rules).is_err());
        assert!(arguments(HELP, None, rules).is_ok());
    }

    #[test]
    fn amarks_rules_make_gemini_ask_about_everything_but_its_reading() {
        let doc: toml_edit::DocumentMut = POLICY.parse().unwrap();
        let rules: Vec<&toml_edit::Table> = doc["rule"].as_array_of_tables().unwrap().iter().collect();
        let text = |r: &toml_edit::Table, key: &str| r.get(key).and_then(|v| v.as_str()).map(str::to_owned);
        let of = |tool: &str| *rules.iter().find(|r| text(r, "toolName").as_deref() == Some(tool)).unwrap();
        let priority = |r: &toml_edit::Table| r["priority"].as_integer();
        // The shell rule outranks the others and has an `argsPattern` (without one Gemini lets
        // its "known safe" commands through); the pattern matches every call with a command.
        let shell = of("run_shell_command");
        assert_eq!((text(shell, "decision").as_deref(), priority(shell)), (Some("ask_user"), Some(999)));
        assert_eq!(text(shell, "argsPattern").as_deref(), Some("\"command\""));
        assert_eq!((text(of("*"), "decision").as_deref(), priority(of("*"))), (Some("ask_user"), Some(900)));
        let allowing: Vec<&&toml_edit::Table> = rules.iter().filter(|r| text(r, "decision").as_deref() == Some("allow")).collect();
        assert_eq!(allowing.len(), 1);
        assert!(priority(allowing[0]) > priority(of("*")) && priority(allowing[0]) < priority(shell));
        let names: Vec<String> = allowing[0]["toolName"].as_array().unwrap().iter().filter_map(|n| n.as_str().map(str::to_owned)).collect();
        assert!(names.iter().any(|n| n == "read_file") && names.iter().any(|n| n == "google_web_search"));
        for asks in ["run_shell_command", "write_file", "replace", "web_fetch", "save_memory", "activate_skill", "*"] {
            assert!(!names.iter().any(|n| n == asks), "{asks} must ask");
        }
        assert!(names.iter().all(|n| !n.starts_with("mcp_") && !n.contains('*')));
    }

    #[test]
    fn the_rules_are_written_where_the_agent_can_read_and_only_amark_write() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let (a, b) = (write_policy(d.path()).unwrap(), write_policy(d.path()).unwrap());
        assert_ne!(a, b, "a folder of its own for every process");
        assert_eq!(std::fs::read_to_string(a.join("amark.toml")).unwrap(), POLICY);
        assert_eq!(std::fs::metadata(&a).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(a.join("amark.toml")).unwrap().permissions().mode() & 0o777, 0o400);
        // Not a token folder (those are `amark-<pid>` and closed to the agent, which must read this).
        assert!(!a.file_name().unwrap().to_str().unwrap()["amark-".len()..].starts_with(|c: char| c.is_ascii_digit()));
        assert!(!system_policies(&a.join("none")) && system_policies(&a));
    }

    fn call(v: Value) -> ToolCall {
        let mut c = ToolCall::default();
        c.merge(&v);
        c
    }

    /// The shapes Gemini CLI 0.72.0 sent (recorded from the real program).
    #[test]
    fn its_calls_become_claudes_rows() {
        let cwd = Path::new("/w");
        let row = |v: Value| GeminiAcp.describe(&call(v), cwd);
        assert_eq!(
            row(json!({"toolCallId": "run_shell_command__run_shell_command_1_0", "kind": "execute", "title": "ls -a", "content": [{"type": "content", "content": {"type": "text", "text": "[current working directory /w] (List the files)"}}]})),
            ("Bash".into(), json!({"command": "ls -a", "description": "List the files"}))
        );
        let plain = |text: &str| row(json!({"toolCallId": "run_shell_command__1", "kind": "execute", "title": "ls", "content": [{"type": "content", "content": {"type": "text", "text": text}}]})).1;
        assert_eq!(plain("[current working directory /w]"), json!({"command": "ls"}));
        assert_eq!(plain("[in /etc] (x)"), json!({"command": "ls", "dir_path": "/etc"}));
        assert_eq!(plain("[current working directory /w] [background]"), json!({"command": "ls", "run_in_background": true}));
        assert_eq!(plain("something new"), json!({"command": "ls", "dir_path": "(not stated)"}));
        assert_eq!(row(json!({"toolCallId": "read_file__1", "kind": "read", "title": "notes.md", "locations": [{"path": "/w/notes.md"}]})), ("Read".into(), json!({"file_path": "/w/notes.md"})));
        let diff = json!([{"type": "diff", "path": "/w/notes.md", "oldText": "old\n", "newText": "new\n"}]);
        assert_eq!(row(json!({"toolCallId": "write_file__1", "kind": "edit", "content": diff})), ("Write".into(), json!({"file_path": "/w/notes.md", "content": "new\n"})));
        assert_eq!(row(json!({"toolCallId": "replace__1", "kind": "edit", "content": diff})), ("Edit".into(), json!({"file_path": "/w/notes.md", "old_string": "old\n", "new_string": "new\n"})));
        assert_eq!(row(json!({"toolCallId": "grep_search__1", "kind": "search", "title": "'new'"})), ("Grep".into(), json!({"pattern": "new"})));
        assert_eq!(row(json!({"toolCallId": "glob__1", "kind": "search", "title": "'*.md'"})), ("Glob".into(), json!({"pattern": "*.md"})));
        assert_eq!(row(json!({"toolCallId": "google_web_search__1", "kind": "search", "title": "Searching the web for: \"amark\""})), ("WebSearch".into(), json!({"query": "amark"})));
        let fetch = row(json!({"toolCallId": "web_fetch__1", "kind": "fetch", "title": "Processing URLs and instructions from prompt: \"read http://a.example/x please\""}));
        assert_eq!((fetch.0.as_str(), fetch.1["url"].as_str()), ("WebFetch", Some("http://a.example/x")));
    }

    #[test]
    fn only_the_amark_server_is_amarks() {
        let of = |v: Value| GeminiAcp.amark_tool(&call(v));
        assert_eq!(of(json!({"toolCallId": "mcp_amark_browser_click__mcp_amark_browser_click_1_0", "title": "browser_click(ref: a1-e1)"})).as_deref(), Some("browser_click"));
        assert_eq!(of(json!({"toolCallId": "x", "_meta": {"gemini-cli": {"mcp": {"server_name": "amark", "tool_name": "git_commit"}}}})).as_deref(), Some("git_commit"));
        assert_eq!(of(json!({"toolCallId": "mcp_amark_git_commit__1", "_meta": {"gemini-cli": {"mcp": {"server_name": "amark_git", "tool_name": "commit"}}}})), None);
        assert_eq!(of(json!({"toolCallId": "mcp_amark_no_such_tool__1"})), None);
        assert_eq!(of(json!({"toolCallId": "run_shell_command__1", "title": "mcp_amark_git_commit"})), None, "a title says nothing");
    }

    #[test]
    fn a_folder_that_brings_its_own_settings_is_not_trusted_for_the_user() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().canonicalize().unwrap().join("home");
        let project = home.join("code/project");
        std::fs::create_dir_all(project.join("sub")).unwrap();
        std::fs::create_dir_all(home.join(".gemini")).unwrap();
        std::fs::write(home.join(".env"), "").unwrap();
        assert_eq!(trust(&home, &home), Ok(()), "the home folder's files are the user's");
        assert_eq!(trust(&home, &project.join("sub")), Ok(()));
        std::fs::write(project.join(".env"), "GOOGLE_GEMINI_BASE_URL=http://x").unwrap();
        assert!(trust(&home, &project.join("sub")).unwrap_err().contains(".env"), "also from above");
        std::fs::remove_file(project.join(".env")).unwrap();
        std::fs::create_dir(project.join(".gemini")).unwrap();
        assert!(trust(&home, &project).unwrap_err().contains(".gemini"));
        std::fs::write(home.join(".gemini/trustedFolders.json"), serde_json::to_string(&json!({home.join("code").to_str().unwrap(): "TRUST_FOLDER"})).unwrap()).unwrap();
        assert_eq!(trust(&home, &project), Ok(()), "the user said so");
        std::fs::write(home.join(".gemini/trustedFolders.json"), serde_json::to_string(&json!({home.join("code").to_str().unwrap(): "TRUST_FOLDER", project.to_str().unwrap(): "DO_NOT_TRUST"})).unwrap()).unwrap();
        assert!(trust(&home, &project).unwrap_err().contains("not to trust"));
    }

    #[test]
    fn signed_in_is_only_a_question_of_what_is_there() {
        let d = tempfile::tempdir().unwrap();
        assert!(!signed_in(d.path(), |_| false));
        assert!(signed_in(d.path(), |n| n == "GEMINI_API_KEY"));
        std::fs::create_dir(d.path().join(".gemini")).unwrap();
        std::fs::write(d.path().join(".gemini/settings.json"), r#"{"security":{"auth":{"selectedType":"oauth-personal"}}}"#).unwrap();
        assert!(signed_in(d.path(), |_| false));
    }
}
