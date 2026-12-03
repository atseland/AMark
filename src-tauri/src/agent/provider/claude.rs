//! Claude Code (`claude`): finding and checking the CLI, its command line and MCP config, and the
//! provider that runs it. It speaks stream-json on stdin and stdout (`agent::parser`) and asks
//! before a tool that is not pre-allowed through the `approve` MCP tool.

use super::child::{self, ChildProcess, Input, Lines};
use super::{BoxFuture, CliStatus, Connection, ConsentPath, Descriptor, ModelChoice, Provider, ProviderId, SessionLink, SpawnRequest, UserMessage};
use crate::agent::message;
use crate::agent::parser;
use crate::error::{AppError, AppResult};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What Claude Code writes to stderr when `--resume` names a conversation it no longer has.
const NO_CONVERSATION: &str = "No conversation found with session ID";

pub const DESCRIPTOR: Descriptor = Descriptor {
    name: "Claude",
    product: "Claude Code",
    tool: "claude",
    install_url: "https://claude.com/claude-code",
    login_command: "claude auth login",
};

/// Discovery lives in `crate::tools` (override, `AMARK_CLAUDE_BIN`, PATH, login-shell PATH, known folders).
pub fn find_claude() -> Option<PathBuf> {
    crate::tools::find("claude")
}

pub fn parse_auth_status(stdout: &str) -> (bool, Option<String>) {
    match serde_json::from_str::<serde_json::Value>(stdout.trim()) {
        Ok(v) => (
            v.get("loggedIn").and_then(|b| b.as_bool()).unwrap_or(false),
            v.get("email").and_then(|s| s.as_str()).map(str::to_owned),
        ),
        Err(_) => (false, None),
    }
}

pub async fn cli_status(bin: Option<PathBuf>) -> CliStatus {
    let Some(bin) = bin else {
        return CliStatus {
            hint: Some(
                "Claude Code was not found. Install it (https://claude.com/claude-code), then run `claude auth login` in a terminal."
                    .into(),
            ),
            ..Default::default()
        };
    };
    let version = child::run_quick(&bin, &["--version"]).await.map(|s| s.trim().to_owned());
    let auth = child::run_quick(&bin, &["auth", "status"]).await;
    let (logged_in, email) = auth.as_deref().map(parse_auth_status).unwrap_or((false, None));
    CliStatus {
        found: true,
        path: Some(bin.display().to_string()),
        version,
        logged_in,
        email,
        hint: (!logged_in).then(|| "Sign in to Claude Code: open a terminal and run `claude auth login`, then try again.".into()),
        // Claude Code's stream-json has no version gate in AMark.
        compat: Default::default(),
    }
}

pub struct SpawnOptions<'a> {
    pub mcp_config: &'a Path,
    pub resume: Option<&'a str>,
    pub model: Option<&'a str>,
    pub allowed_tools: &'a [String],
    pub briefing: &'a str,
    /// AMark's own data (`private_data::places`): closed to Claude's own file tools too, since
    /// `Read`, `Glob` and `Grep` are pre-approved for any path.
    pub private: &'a [PathBuf],
}

/// Claude Code deny rules for `places`, for files and folders alike. A deny rule wins over every
/// allow rule and approval; it also holds for a symlink to such a file, for another spelling of its
/// case and for a `Grep` started above it (checked with Claude Code 2.1.333).
pub fn private_settings(places: &[PathBuf], temp: &Path) -> serde_json::Value {
    let mut paths: Vec<String> = Vec::new();
    // The token folders of every app run, not only this one.
    let tokens = [temp.join("amark-*"), crate::fsutil::canonical_path(temp).join("amark-*")];
    for p in places.iter().cloned().chain(places.iter().map(|p| crate::fsutil::canonical_path(p))).chain(tokens) {
        let p = p.display().to_string();
        if p.starts_with('/') && !paths.contains(&p) {
            paths.push(p);
        }
    }
    // `//path` is how a rule names an absolute path.
    let deny: Vec<String> = paths.iter().flat_map(|p| ["Read", "Edit"].into_iter().flat_map(move |tool| [format!("{tool}(/{p})"), format!("{tool}(/{p}/**)")])).collect();
    serde_json::json!({"permissions": {"deny": deny}})
}

pub fn build_args(o: &SpawnOptions) -> Vec<String> {
    let mut a: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--strict-mcp-config",
        "--permission-prompt-tool",
        "mcp__amark__approve",
        "--disallowedTools",
        "AskUserQuestion",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if !o.private.is_empty() {
        a.push("--settings".into());
        a.push(private_settings(o.private, &std::env::temp_dir()).to_string());
    }
    a.push("--mcp-config".into());
    a.push(o.mcp_config.display().to_string());
    a.push("--allowedTools".into());
    a.push(o.allowed_tools.join(","));
    a.push("--append-system-prompt".into());
    a.push(o.briefing.to_owned());
    if let Some(r) = o.resume {
        a.push("--resume".into());
        a.push(r.to_owned());
    }
    if let Some(m) = o.model {
        if !m.is_empty() && m != "default" {
            a.push("--model".into());
            a.push(m.to_owned());
        }
    }
    a
}

/// The token is private to this process and maps to its chat session on the server (see
/// `mcp::auth`), so the session is deliberately not sent as a header. `timeout` (milliseconds) is
/// what makes an approval wait for the user, see `approvals::CLIENT_TOOL_TIMEOUT`.
pub fn mcp_config_json(url: &str, token: &str) -> serde_json::Value {
    serde_json::json!({
        "mcpServers": {
            "amark": {
                "type": "http",
                "url": url,
                "timeout": crate::agent::approvals::CLIENT_TOOL_TIMEOUT.as_millis() as u64,
                "headers": {
                    "Authorization": format!("Bearer {token}"),
                }
            }
        }
    })
}

/// The Claude Code provider.
#[derive(Default)]
pub struct Claude {
    /// Used instead of looking the program up (the parity suite's stub).
    bin: Option<PathBuf>,
}

impl Claude {
    #[cfg(test)]
    pub fn with_binary(bin: PathBuf) -> Claude {
        Claude { bin: Some(bin) }
    }

    fn find(&self) -> Option<PathBuf> {
        // A program given by path that is gone since reads as not found, as a looked-up one.
        match &self.bin {
            Some(bin) => Some(bin.clone()).filter(|b| b.exists()),
            None => find_claude(),
        }
    }
}

impl Provider for Claude {
    fn id(&self) -> ProviderId {
        ProviderId::Claude
    }

    fn descriptor(&self) -> &'static Descriptor {
        &DESCRIPTOR
    }

    fn consent_path(&self) -> ConsentPath {
        ConsentPath::PermissionHook
    }

    fn models(&self) -> Vec<ModelChoice> {
        [("default", "Default"), ("sonnet", "Sonnet"), ("opus", "Opus"), ("haiku", "Haiku")].into_iter().map(|(id, label)| ModelChoice::new(id, label)).collect()
    }

    fn locate(&self) -> AppResult<PathBuf> {
        self.find().ok_or_else(|| AppError::Other(DESCRIPTOR.not_found()))
    }

    fn status(&self) -> BoxFuture<'_, CliStatus> {
        Box::pin(cli_status(self.find()))
    }

    fn spawn(&self, request: SpawnRequest, link: SessionLink) -> BoxFuture<'_, AppResult<()>> {
        Box::pin(async move { spawn(request, link) })
    }

    fn shutdown(&self) {
        let _ = std::fs::remove_dir_all(child::config_dir());
    }
}

fn spawn(request: SpawnRequest, link: SessionLink) -> AppResult<()> {
    // The timeout written there is `McpAccess::timeout` (`approvals::CLIENT_TOOL_TIMEOUT`).
    let cfg_json = mcp_config_json(&request.mcp.url, &request.mcp.token);
    let cfg_path = child::write_mcp_config(&child::config_dir(), &cfg_json)?;
    let allowed = crate::mcp::registry::allowed_tools();
    let args = build_args(&SpawnOptions {
        mcp_config: &cfg_path,
        resume: request.resume.as_deref(),
        model: request.model.as_deref(),
        allowed_tools: &allowed,
        briefing: request.briefing,
        private: &request.private,
    });
    let mut cmd = child::command(&request.bin, &request.cwd);
    cmd.args(&args);
    // The same records for a check under every agent (Claude Code's commands have no sandbox).
    request.name_check_store(&mut cmd);
    let process = match ChildProcess::start(cmd) {
        Ok(p) => p,
        Err(e) => {
            let _ = std::fs::remove_file(&cfg_path);
            return Err(AppError::Other(format!("could not start Claude Code ({}): {e}", request.bin.display())));
        }
    };
    link.attach(Arc::new(StreamJson { input: process.input() }), process.handle());
    let lines = Arc::new(Output { link: link.clone() });
    process.run(link, lines, move || {
        let _ = std::fs::remove_file(&cfg_path);
    });
    Ok(())
}

/// The input side of a running `claude`.
struct StreamJson {
    input: Input,
}

impl Connection for StreamJson {
    fn encode(&self, message: &UserMessage) -> String {
        let content = message::user_content(&message.text, &message.images, &message.attachments);
        json!({"type": "user", "message": {"role": "user", "content": content}}).to_string()
    }

    fn send(&self, encoded: String) -> bool {
        self.input.line(encoded)
    }

    fn interrupt(&self) {
        let req = json!({"type": "control_request", "request_id": format!("int_{}", uuid::Uuid::new_v4()), "request": {"subtype": "interrupt"}});
        self.input.line(req.to_string());
    }
}

/// The output side.
struct Output {
    link: SessionLink,
}

impl Lines for Output {
    fn stdout(&self, line: &str) {
        if let Some(ev) = parser::parse_line(line) {
            // Claude Code says it on stderr and in the `errors` of the result that ends the turn
            // (2.1.333); stdout comes in order, so the result says why.
            if matches!(ev, parser::Parsed::Result { .. }) && line.contains(NO_CONVERSATION) {
                self.link.conversation_lost();
            }
            self.link.event(ev);
        }
    }

    fn stderr(&self, line: &str) {
        if line.contains(NO_CONVERSATION) {
            self.link.conversation_lost();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::provider::child::write_mcp_config;

    #[test]
    fn parses_auth_status() {
        assert_eq!(parse_auth_status(r#"{"loggedIn":true,"email":"a@b.c"}"#), (true, Some("a@b.c".into())));
        assert_eq!(parse_auth_status(r#"{"loggedIn":false}"#), (false, None));
        assert_eq!(parse_auth_status("Not logged in"), (false, None));
    }

    #[test]
    fn args_include_required_flags() {
        let allowed = vec!["Read".to_string(), "mcp__amark__get_ui_state".to_string()];
        let cfg = PathBuf::from("/tmp/c.json");
        let private = vec![PathBuf::from("/Users/me/Library/Application Support/com.atseland.amark")];
        let args = build_args(&SpawnOptions { mcp_config: &cfg, resume: Some("sid-1"), model: Some("haiku"), allowed_tools: &allowed, briefing: "BRIEF", private: &private });
        let has = |s: &str| args.iter().any(|a| a == s);
        assert!(has("--input-format") && has("--include-partial-messages") && has("--strict-mcp-config"));
        let pos = |s: &str| args.iter().position(|a| a == s).unwrap();
        assert_eq!(args[pos("--permission-prompt-tool") + 1], "mcp__amark__approve");
        assert_eq!(args[pos("--resume") + 1], "sid-1");
        assert_eq!(args[pos("--model") + 1], "haiku");
        assert_eq!(args[pos("--allowedTools") + 1], "Read,mcp__amark__get_ui_state");
        assert_eq!(args[pos("--append-system-prompt") + 1], "BRIEF");
        assert_eq!(args[pos("--mcp-config") + 1], "/tmp/c.json");
        let settings: serde_json::Value = serde_json::from_str(&args[pos("--settings") + 1]).unwrap();
        let deny: Vec<&str> = settings["permissions"]["deny"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        for rule in ["Read(//Users/me/Library/Application Support/com.atseland.amark)", "Read(//Users/me/Library/Application Support/com.atseland.amark/**)", "Edit(//Users/me/Library/Application Support/com.atseland.amark/**)"] {
            assert!(deny.contains(&rule), "{rule} in {deny:?}");
        }
        assert!(deny.iter().any(|r| r.starts_with("Read(//") && r.ends_with("amark-*/**)")), "token folders: {deny:?}");
    }

    #[test]
    fn default_model_adds_no_flag_and_no_resume_flag_when_new() {
        let cfg = PathBuf::from("/c");
        let args = build_args(&SpawnOptions { mcp_config: &cfg, resume: None, model: Some("default"), allowed_tools: &[], briefing: "", private: &[] });
        assert!(!args.iter().any(|a| a == "--model" || a == "--resume"));
    }

    #[test]
    fn mcp_config_folder_must_be_a_real_private_folder() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let cfg = mcp_config_json("http://127.0.0.1:1/mcp", "tok");
        // A link planted at the predictable name: the token must not be written through it.
        let elsewhere = d.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let link = d.path().join("amark-123");
        std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
        assert!(write_mcp_config(&link, &cfg).is_err());
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0);
        // An existing folder that is too open is closed before anything is written.
        let open = d.path().join("amark-124");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o777)).unwrap();
        let p = write_mcp_config(&open, &cfg).unwrap();
        assert_eq!(std::fs::metadata(&open).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        // A second config in the same run works (the marker already exists).
        write_mcp_config(&open, &cfg).unwrap();
    }

    #[test]
    fn mcp_config_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let cfg = mcp_config_json("http://127.0.0.1:1/mcp", "tok");
        assert!(cfg["mcpServers"]["amark"]["headers"].get("X-Amark-Session").is_none(), "the session comes from the token, not a header");
        // Without this Claude Code gives up on a pending approval after 60 s.
        assert_eq!(cfg["mcpServers"]["amark"]["timeout"].as_u64(), Some(crate::agent::approvals::CLIENT_TOOL_TIMEOUT.as_millis() as u64));
        let p = write_mcp_config(d.path(), &cfg).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        let back: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
        assert_eq!(back["mcpServers"]["amark"]["headers"]["Authorization"], "Bearer tok");
    }
}
