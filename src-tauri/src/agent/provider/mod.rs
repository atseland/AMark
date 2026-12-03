//! The agents AMark can run, behind one interface.
//!
//! A [`Provider`] is one kind of agent (Claude Code today; Codex and Gemini over ACP next). It
//! finds the program, says whether it is signed in, and starts one local process per chat. The
//! running process is a [`Connection`]. What the agent does comes back through the
//! [`SessionLink`] as the shared [`Parsed`](super::parser::Parsed) events; from there on the items
//! reducer, persistence, the turn state machine and the chat panel are the same for every agent.
//!
//! # What a provider must guarantee
//!
//! ## Starting ([`Provider::spawn`])
//! - Start exactly one child process with [`child::command`] and [`child::ChildProcess`] (own
//!   process group, AMark's `AMARK_*` variables withheld, pipes wired), call
//!   [`SessionLink::attach`] once, then `ChildProcess::run`. Attach before running: output read
//!   before it would be dropped.
//! - Return only when [`Connection::send`] may be called. A protocol with a handshake (JSON-RPC
//!   `initialize`, `thread/start`, `session/new`) finishes it first, reading the replies in its
//!   [`child::Lines`] handler. If it fails, return the error: the manager kills the process.
//! - [`SpawnRequest::resume`] is the id this provider reported before (see below): continue that
//!   conversation. [`SpawnRequest::model`] is `None` for the agent's own default; a model change
//!   restarts the process with the resume id.
//! - Give the agent AMark's tools: the MCP server in [`SpawnRequest::mcp`], under the server name
//!   `amark`, with its bearer token, and with a tool-call timeout of at least
//!   [`McpAccess::timeout`] (a card may wait that long; a client that gives up cancels it). A
//!   token or a configuration file holding it is owner-only ([`child::write_mcp_config`]), is
//!   never logged and is removed in the `cleanup` of `ChildProcess::run`.
//! - Pass [`SpawnRequest::briefing`] once per conversation, and keep [`SpawnRequest::private`]
//!   (AMark's own data) closed to the agent's own file tools.
//! - Errors are sentences for the user: they appear in the chat with "Retry". AMark never handles
//!   credentials; say how to sign in instead.
//!
//! ## Events ([`SessionLink::event`])
//! - [`Parsed::Init`](super::parser::Parsed::Init) as soon as the conversation id is known, and
//!   before the first turn's `Result`: its `session_id` is stored as the resume id (an empty one
//!   is ignored) and `model` names the model in the usage line. It may be repeated every turn.
//! - A streamed block is `BlockStart`, any number of `TextDelta` / `ThinkingDelta`, `BlockStop`,
//!   keyed by `(message_id, index)`, unique within the process. A following `Assistant` with the
//!   same `message_id` does not add the text twice. Without streaming, `Assistant` alone is enough.
//! - A tool call: `Assistant` with `AssistantBlock::ToolUse { id, name, input }` (optionally after
//!   `BlockStart`), with `id` unique within the chat, then `ToolResults` for that id. The row
//!   should be reported before the call runs, but may arrive after an approval card for it; the
//!   two are matched by name and input.
//! - **Names and inputs are AMark's vocabulary** (the one Claude Code uses), because the cards,
//!   the policy check and the rows read them: AMark's tools are `mcp__amark__<tool>` with exactly
//!   the arguments sent to the MCP server; the agent's own tools are `Bash {command,
//!   description?}`, `Read {file_path}`, `Write {file_path, content}`, `Edit {file_path,
//!   old_string, new_string}`, `MultiEdit {file_path, edits}`, `Grep` / `Glob {pattern, path?}`,
//!   `WebFetch {url}`, `WebSearch {query}`. Anything else keeps its own name: its card offers
//!   Allow and Deny for the one call, nothing to remember. Only a name with the `mcp__amark__`
//!   prefix is ever treated as one of AMark's tools.
//! - Exactly one `Result` ends each message sent, also after an interrupt (then `is_error` may be
//!   true; the manager shows "Stopped." and no error). `is_error` otherwise shows `text` (or
//!   `subtype`) as the error. Usage and cost are what the agent reports; leave them zero when it
//!   reports none, and nothing is shown (no estimates). `cost_usd` is the cost of this turn.
//! - Events after the process was replaced are dropped by the link; a provider need not check.
//!
//! ## Messages and stopping ([`Connection`])
//! - `send` and `interrupt` are called while the manager holds its session lock: they only queue
//!   (never block, never call back into the link).
//! - One turn at a time: `send` is not called again before the turn's `Result`.
//! - `interrupt` asks the agent to end the current turn; without one it does nothing. If the turn
//!   id is not known yet, remember the request and send it when it is. If no `Result` follows
//!   within `turn::GRACE_SECS`, the manager kills the process group; the exit then ends the turn.
//! - The process ending is reported by `ChildProcess`; a provider reports nothing itself.
//!
//! ## Consent
//! - [`Provider::consent_path`] says who asks the user about AMark's tools. `PermissionHook`: the
//!   agent calls the `approve` MCP tool first (Claude's `--permission-prompt-tool`).
//!   `ServerSide`: the agent has no such hook; AMark's MCP server asks by itself before a call
//!   runs, with the same cards. Either way the server checks again on dispatch.
//! - The agent's **own** tools (shell, file writes) of a `ServerSide` provider: configure the
//!   agent to ask for each, and answer it with [`SessionLink::approve`] (from a task of its own,
//!   not from the line handler: it waits for the user; dropping the future withdraws the card).
//!   That runs the edit policy, the read-only shell tier, standing permissions and the card. Never
//!   forward an "always" to the agent's memory. A request of the agent about a call to the
//!   `amark` MCP server itself goes the same way and is allowed without a card, because the server
//!   asks when the call arrives; name it `mcp__amark__<tool>` only when the protocol attributes it
//!   to that server.
//! - Claude reads and searches files (`Read`, `Glob`, `Grep`) without asking, so do not ask the
//!   user about plain reads either; closing [`SpawnRequest::private`] to them is the provider's
//!   job (Claude: deny rules).
//! - A declined call gets the message in [`Decision::Deny`], passed on to the model when the
//!   protocol has room for it.
//!
//! ## Conversations the agent lost
//! If resuming fails because the agent no longer has the conversation, call
//! [`SessionLink::conversation_lost`] and never start a new conversation in its place: the message
//! may depend on what the agent no longer knows. The stored id is dropped, the chat says
//! [`CONVERSATION_LOST`] (whatever the provider then returns or reports), and the next message
//! starts a new conversation.
//!
//! ## Output
//! A line of stdout longer than [`child::MAX_FRAME`] ends the process (`child` does it): the turn
//! ends with [`child::TOO_LARGE`] and the next message continues the conversation.
//!
//! # Adding a provider
//! A module here implementing [`Provider`]; one line in [`Providers::standard`]; its binary in
//! `crate::tools::KNOWN`; its entry in `src/features/chat/agents.ts`; and a stub in
//! `agent/parity` (one line in `parity::stubs`).

pub mod acp;
pub mod child;
pub mod claude;
pub mod codex;
pub mod gemini;
pub mod version;

pub use super::host::BoxFuture;
pub use super::manager::{Decision, SessionLink};

use super::items::Attachment;
use super::message::Image;
use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// Which agent a chat talks to. A chat keeps it for good.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ProviderId {
    #[default]
    Claude,
    Codex,
    Gemini,
}

impl ProviderId {
    /// As stored in `agent_sessions.provider` and used by the frontend.
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderId::Claude => "claude",
            ProviderId::Codex => "codex",
            ProviderId::Gemini => "gemini",
        }
    }

    pub fn parse(s: &str) -> Option<ProviderId> {
        [ProviderId::Claude, ProviderId::Codex, ProviderId::Gemini].into_iter().find(|p| p.as_str() == s)
    }
}

/// Who asks the user before one of AMark's tools that needs consent runs.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConsentPath {
    /// The agent calls the `approve` MCP tool before the tool.
    #[default]
    PermissionHook,
    /// AMark's MCP server asks when the call arrives.
    ServerSide,
}

impl ConsentPath {
    pub fn as_str(self) -> &'static str {
        match self {
            ConsentPath::PermissionHook => "permission_hook",
            ConsentPath::ServerSide => "server_side",
        }
    }

    pub fn parse(s: &str) -> Option<ConsentPath> {
        [ConsentPath::PermissionHook, ConsentPath::ServerSide].into_iter().find(|p| p.as_str() == s)
    }
}

/// One entry of the model picker. The id `default` means the agent's own default.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ModelChoice {
    pub id: String,
    pub label: String,
}

impl ModelChoice {
    pub fn new(id: &str, label: &str) -> ModelChoice {
        ModelChoice { id: id.to_owned(), label: label.to_owned() }
    }
}

/// What the chat says when the agent lost the conversation it was asked to continue
/// ([`SessionLink::conversation_lost`]): the same words for every agent.
pub const CONVERSATION_LOST: &str = "The agent could not continue the earlier conversation, so this message was not sent. Send it again to start a new conversation.";

/// What a provider is called, for the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Descriptor {
    /// The agent: "Claude".
    pub name: &'static str,
    /// The program the user installs: "Claude Code".
    pub product: &'static str,
    /// The program's name for `crate::tools` (Settings > Tools).
    pub tool: &'static str,
    pub install_url: &'static str,
    /// The command that signs the user in, run in a terminal by the user.
    pub login_command: &'static str,
}

impl Descriptor {
    /// The program is not there (never installed, removed, or moved since a chat used it): the
    /// same sentence for every agent.
    pub fn not_found(&self) -> String {
        format!("{} was not found. Install it ({}), then sign in with `{}` in a terminal.", self.product, self.install_url, self.login_command)
    }
}

/// Whether the agent's program is there and signed in.
#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub found: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub logged_in: bool,
    pub email: Option<String>,
    pub hint: Option<String>,
    /// How this version stands to the one AMark was tested with (`version`).
    #[serde(flatten)]
    pub compat: version::VersionStatus,
}

/// How the agent reaches AMark's tools: for this process only.
#[derive(Clone)]
pub struct McpAccess {
    /// Streamable HTTP.
    pub url: String,
    /// Sent as `Authorization: Bearer <token>`. It stands for this chat; revoked when the process ends.
    pub token: String,
    /// The shortest tool-call timeout the client may have (see `approvals::CLIENT_TOOL_TIMEOUT`).
    #[allow(dead_code)] // Claude's config file takes the constant itself.
    pub timeout: Duration,
}

/// What a new process of a chat is started with.
#[derive(Clone)]
pub struct SpawnRequest {
    /// What [`Provider::locate`] found.
    pub bin: PathBuf,
    /// The chat's working folder (it exists).
    pub cwd: PathBuf,
    /// The id of the conversation to continue; `None`: a new one.
    pub resume: Option<String>,
    /// `None`: the agent's default.
    pub model: Option<String>,
    /// What the agent is told about AMark (`agent::briefing`).
    pub briefing: &'static str,
    pub mcp: McpAccess,
    /// What the agent's own tools and commands must not reach: AMark's own data
    /// (`private_data::places`), the other agents' own folders and this agent's sign-in files
    /// (`private_data::closed_to`).
    pub private: Vec<PathBuf>,
    /// This chat's read-only copy of the approval records a pre-commit `amark check` needs
    /// (`guard::store::VIEW_ENV`), inside `private`: the agent's process gets the variable, and
    /// its sandbox may read this one folder of AMark's data. `None`: it could not be made.
    pub check_store: Option<PathBuf>,
}

impl SpawnRequest {
    /// Tells the agent's process (and what it starts) where the chat's copy of the approval
    /// records is.
    pub fn name_check_store(&self, command: &mut tokio::process::Command) {
        if let Some(dir) = &self.check_store {
            command.env(crate::guard::store::VIEW_ENV, dir);
        }
    }
}

/// A user message, as typed: the provider puts it into its protocol.
pub struct UserMessage {
    pub text: String,
    pub images: Vec<Image>,
    /// Text attached next to what was typed; `message::attachment_block` words one.
    pub attachments: Vec<Attachment>,
}

/// A running agent process of one chat. See the module notes.
pub trait Connection: Send + Sync + 'static {
    /// The protocol's form of a message. Called outside the manager's lock (encoding images takes
    /// a moment); the result goes to `send`.
    fn encode(&self, message: &UserMessage) -> String;
    /// Queues one message (as `encode` gave it) and so starts a turn. False: the process takes no
    /// more input.
    fn send(&self, encoded: String) -> bool;
    /// Asks the agent to stop the turn it is on.
    fn interrupt(&self);
    /// The process is about to be killed on purpose: queue a goodbye, if the protocol has one.
    fn close(&self) {}
    /// A call of an AMark tool made with this process's token is at the MCP server, with exactly
    /// these arguments. It runs (and its card comes) when this resolves: for a provider whose
    /// protocol does not carry the arguments, which reports the row here.
    fn amark_called(&self, _tool: &str, _input: &Value) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }
    /// What the MCP server answered that call, before the agent hears it.
    fn amark_answered(&self, _tool: &str, _input: &Value, _text: &str, _is_error: bool) {}
}

pub trait Provider: Send + Sync + 'static {
    fn id(&self) -> ProviderId;
    fn descriptor(&self) -> &'static Descriptor;
    fn consent_path(&self) -> ConsentPath;
    /// The models a chat may pick; the first is `default`.
    fn models(&self) -> Vec<ModelChoice>;
    /// The program to run, else a sentence saying how to install it.
    fn locate(&self) -> AppResult<PathBuf>;
    /// Finds the program and asks it for its version and login state.
    fn status(&self) -> BoxFuture<'_, CliStatus>;
    /// Starts a process for a chat. See the module notes for what must hold on return.
    fn spawn(&self, request: SpawnRequest, link: SessionLink) -> BoxFuture<'_, AppResult<()>>;
    /// The app is quitting, after every process was told to end: remove what is left behind.
    fn shutdown(&self) {}
    /// The longest the agent waits for a call that waits for the user, when that is shorter than
    /// AMark's own limit (`approvals::APPROVAL_TIMEOUT`) and cannot be raised: a card then expires
    /// a margin before the agent would give up, so that AMark, not the agent, ends the wait and
    /// says so in the same words for every agent. `None`: the agent waits as long as AMark.
    fn card_wait(&self) -> Option<Duration> {
        None
    }
}

/// The providers of a session manager.
#[derive(Clone)]
pub struct Providers(Vec<Arc<dyn Provider>>);

impl Providers {
    /// What the app offers. Adding an agent is one line here.
    pub fn standard() -> Providers {
        Providers::new(vec![Arc::new(claude::Claude::default()), Arc::new(codex::Codex::default()), Arc::new(gemini::Gemini::default())])
    }

    pub fn new(list: Vec<Arc<dyn Provider>>) -> Providers {
        Providers(list)
    }

    pub fn get(&self, id: ProviderId) -> Option<Arc<dyn Provider>> {
        self.0.iter().find(|p| p.id() == id).cloned()
    }

    pub fn iter(&self) -> impl Iterator<Item = &Arc<dyn Provider>> {
        self.0.iter()
    }
}

impl Default for Providers {
    fn default() -> Self {
        Providers::standard()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_consent_paths_round_trip_as_stored() {
        for p in [ProviderId::Claude, ProviderId::Codex, ProviderId::Gemini] {
            assert_eq!(ProviderId::parse(p.as_str()), Some(p));
            assert_eq!(serde_json::to_value(p).unwrap(), serde_json::json!(p.as_str()));
        }
        for c in [ConsentPath::PermissionHook, ConsentPath::ServerSide] {
            assert_eq!(ConsentPath::parse(c.as_str()), Some(c));
            assert_eq!(serde_json::to_value(c).unwrap(), serde_json::json!(c.as_str()));
        }
        assert_eq!(ProviderId::parse("other"), None);
    }

    #[test]
    fn claude_is_offered_and_asks_through_its_permission_hook() {
        let all = Providers::standard();
        assert_eq!(all.iter().map(|p| p.id()).collect::<Vec<_>>(), [ProviderId::Claude, ProviderId::Codex, ProviderId::Gemini]);
        let claude = all.get(ProviderId::Claude).unwrap();
        assert_eq!(claude.consent_path(), ConsentPath::PermissionHook);
        assert_eq!(claude.models()[0].id, "default");
        assert!(crate::tools::KNOWN.contains(&claude.descriptor().tool));
        let gemini = all.get(ProviderId::Gemini).unwrap();
        assert_eq!(gemini.consent_path(), ConsentPath::ServerSide);
        assert_eq!(gemini.models()[0].id, "default");
        assert!(crate::tools::KNOWN.contains(&gemini.descriptor().tool));
    }
}
