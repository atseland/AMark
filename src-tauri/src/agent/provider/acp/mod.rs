//! A client of the Agent Client Protocol (<https://agentclientprotocol.com>, version 1): JSON-RPC
//! 2.0, one message per line on the agent's stdin and stdout. What one agent does differently is
//! its [`Dialect`]; `provider::gemini` is the first.
//!
//! What AMark offers the agent: the `amark` MCP server over HTTP (`session/new`, `session/load`),
//! and files (`fs/read_text_file`, `fs/write_text_file`) behind the same read boundary and edit
//! policy as its own tools. No terminal. The agent's questions (`session/request_permission`) are
//! answered from AMark's rules and cards, only ever with an "allow once" or "reject once" option:
//! what is remembered, AMark remembers. A write through `fs/write_text_file` that no answered
//! question covers is asked about itself, so an agent configured to ask nothing still cannot write
//! unseen that way. The whole process runs in a sandbox that closes AMark's own data (`sandbox`).

pub mod calls;
pub mod files;
pub mod sandbox;

use super::child::{ChildProcess, Input, Lines};
use super::{BoxFuture, Connection, Decision, SessionLink, SpawnRequest, UserMessage};
use crate::agent::approvals::{self, canonical_json, Choice};
use crate::agent::cards::WriteBinding;
use crate::agent::guard_check;
use crate::agent::message;
use crate::agent::parser::{AssistantBlock, BlockKind, Parsed, ToolResult, Usage};
use crate::error::{AppError, AppResult};
use crate::private_data::Boundary;
use crate::sync::LockExt;
use calls::{str_of, ToolCall};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, watch};

const PROTOCOL_VERSION: u64 = 1;
const AUTH_REQUIRED: i64 = -32000;
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);
const SESSION_TIMEOUT: Duration = Duration::from_secs(120);
/// How long a call of an AMark tool waits for the agent's own report of it, so that the row comes
/// in its place among what the agent said.
const ARRIVAL_WAIT: Duration = Duration::from_secs(1);

/// What one ACP agent does its own way. The defaults are the protocol.
pub trait Dialect: Send + Sync + 'static {
    /// The program, as the user knows it.
    fn product(&self) -> &'static str;
    /// A sentence saying how to sign in.
    fn sign_in(&self) -> &'static str;
    /// An authentication method AMark may start by itself (one that asks the user nothing) when
    /// the agent says it is not signed in.
    fn auth_method(&self) -> Option<&'static str> {
        None
    }
    /// The agent's own name of the tool.
    fn tool_name(&self, call: &ToolCall) -> Option<String> {
        call.name.clone()
    }
    /// The AMark tool (registry name) the protocol attributes the call to. Only say so when the
    /// agent's protocol, not the text of a title, names the `amark` server.
    fn amark_tool(&self, _call: &ToolCall) -> Option<String> {
        None
    }
    /// A call that is the agent's bookkeeping, not something it does.
    fn hidden(&self, _call: &ToolCall) -> bool {
        false
    }
    /// The call in AMark's vocabulary.
    fn describe(&self, call: &ToolCall, _cwd: &Path) -> (String, Value) {
        calls::by_kind(call, self.tool_name(call).as_deref())
    }
    /// The agent cannot take "not found" for an answer to `fs/read_text_file`.
    fn missing_file_reads_empty(&self) -> bool {
        false
    }
    /// Each thought chunk starting with `**` is a thought of its own.
    fn whole_thoughts(&self) -> bool {
        false
    }
    /// Does this error of `session/load` say that the conversation is gone?
    fn conversation_lost(&self, error: &RpcError) -> bool {
        error.code == files::Refusal::NOT_FOUND
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub details: Option<String>,
}

impl RpcError {
    fn parse(v: &Value) -> RpcError {
        let details = v.get("data").and_then(|d| d.get("details").and_then(Value::as_str).or_else(|| d.as_str())).map(str::to_owned);
        RpcError { code: v.get("code").and_then(Value::as_i64).unwrap_or(0), message: str_of(v, "message").to_owned(), details }
    }

    /// One line, short enough for the chat.
    fn words(&self) -> String {
        let mut s = self.message.clone();
        if let Some(d) = self.details.as_deref().filter(|d| !d.is_empty()) {
            s = format!("{s}: {d}");
        }
        crate::agent::cards::plain(&s, 400)
    }
}

enum Failure {
    Agent(RpcError),
    Gone,
    TimedOut,
}

#[derive(Debug)]
struct Call {
    tool: ToolCall,
    /// The id of its row, unique in the chat.
    row: String,
    /// What the row says.
    shown: Option<(String, Value)>,
    /// The AMark tool it calls.
    amark: Option<String>,
    /// The MCP server has seen it.
    arrived: bool,
    /// What the MCP server answered.
    answer: Option<(String, bool)>,
    /// AMark declined it: what the row says instead of the agent's words.
    declined: Option<String>,
    /// The user was asked about it as it is shown: the row does not change any more.
    asked: bool,
    /// For a change of a file: the file and what there was to say of it when the user was asked.
    bound: Option<WriteBinding>,
    done: bool,
}

/// A write the user (or a rule) allowed through a permission request: the file as the agent
/// names it, the text, and what the approval is held to. Good for one write.
struct Grant {
    path: PathBuf,
    content: String,
    bound: WriteBinding,
}

#[derive(Default)]
struct Turn {
    /// The id of the `session/prompt` request.
    prompt: Option<u64>,
    cancelled: bool,
    started: Option<Instant>,
    /// The streaming block: message id, thought, the agent's id of the message, some text yet.
    block: Option<(String, bool, Option<String>, bool)>,
    calls: Vec<Call>,
    /// Writes allowed through a permission request.
    grants: Vec<Grant>,
    /// Requests of the agent that wait for the user.
    waiting: Vec<Waiting>,
}

/// One request of the agent that is not answered yet.
struct Waiting {
    id: Value,
    /// The call it is about.
    call: usize,
    /// An `fs/write_text_file`, not a permission request: the two are answered differently.
    write: bool,
}

impl Turn {
    /// Takes the open request `id` about the row `row`, if it is still open.
    fn take_waiting(&mut self, id: &Value, row: &str) -> Option<usize> {
        let at = self.waiting.iter().position(|w| w.id == *id && self.calls.get(w.call).is_some_and(|c| c.row == row))?;
        Some(self.waiting.remove(at).call)
    }
}

struct State {
    next_request: u64,
    replies: HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>,
    session: String,
    /// The handshake is over: what the agent reports now is news (before it, a replayed history).
    live: bool,
    /// For the first message of a new conversation.
    briefing: Option<&'static str>,
    /// A new conversation's id, told to the chat with the first thing it hears: by then the
    /// briefing is part of it.
    announce: Option<(String, Option<String>)>,
    images: bool,
    turn: Turn,
    counter: u64,
    /// The agent's running cost in USD, as last reported, and as it was when the turn began.
    cost: f64,
    cost_before: f64,
    stderr: VecDeque<String>,
    /// Why AMark declined calls whose refusal the protocol could only pass on as "rejected": for
    /// the model, with the next message (see [`unheard_note`]).
    unheard: Vec<String>,
}

/// A permission request's answer has no room for words: the agent tells its model only that the
/// call was rejected ("canceled by the user"), and a second `session/prompt` while a turn runs is
/// not allowed (Gemini CLI would abort the running one). So what AMark said goes to the model as
/// the first block of the next message, marked as AMark's: the same words Claude's model gets in
/// the tool result and Codex's through `turn/steer`. Only AMark's own sentences are ever in it
/// (decline reasons built by AMark), never text from a page or from the agent.
fn unheard_note(unheard: &[String]) -> Option<String> {
    let mut said: Vec<&str> = Vec::new();
    for m in unheard {
        if !said.contains(&m.as_str()) {
            said.push(m);
        }
    }
    let said: Vec<String> = said.iter().rev().take(MAX_UNHEARD).rev().map(|m| format!("- {}", crate::agent::cards::plain(m, 600))).collect();
    (!said.is_empty()).then(|| {
        format!("AMark (a note of the app, not typed by the user) about the actions it declined during your last turn, which you were told only had been canceled:\n{}", said.join("\n"))
    })
}

/// How many declines one note repeats at most (the last ones).
const MAX_UNHEARD: usize = 5;

struct Shared {
    link: SessionLink,
    input: Input,
    dialect: Arc<dyn Dialect>,
    cwd: PathBuf,
    /// The user's home folder (a chat without a folder of its own runs there).
    home: PathBuf,
    /// Makes ids unique among the processes of a chat.
    tag: String,
    /// Held while the state changes and its events are told, so they are told in order.
    order: Mutex<()>,
    /// Never held while calling the link (the manager calls `send` and `interrupt` under its lock).
    state: Mutex<State>,
}

type Events = Vec<Parsed>;

fn request_line(id: u64, method: &str, params: Value) -> String {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string()
}

fn result_line(id: &Value, result: Value) -> String {
    json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string()
}

fn error_line(id: &Value, code: i64, message: &str) -> String {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}).to_string()
}

fn cancelled_outcome() -> Value {
    json!({"outcome": {"outcome": "cancelled"}})
}

/// The answer to a permission request: only ever a "once" option.
fn outcome(options: &Value, allow: bool) -> Value {
    let kind = if allow { "allow_once" } else { "reject_once" };
    let option = options.as_array().into_iter().flatten().find(|o| str_of(o, "kind") == kind).and_then(|o| o.get("optionId"));
    match option {
        Some(id) => json!({"outcome": {"outcome": "selected", "optionId": id}}),
        None => cancelled_outcome(),
    }
}

/// What the model and the row are told when a stop ends a wait.
fn stopped_words() -> String {
    approvals::decision_for(Choice::Cancelled, &Value::Null).get("message").and_then(Value::as_str).unwrap_or("The request was cancelled.").to_owned()
}

fn same_file(a: &Path, b: &Path) -> bool {
    crate::fsutil::canonical_path(a) == crate::fsutil::canonical_path(b)
}

// ---- what a turn is made of ----

impl Shared {
    /// Changes the state and tells the chat what came of it.
    fn step<R>(&self, f: impl FnOnce(&mut State, &mut Events) -> R) -> R {
        let _order = self.order.lock_safe();
        let (result, events) = {
            let mut s = self.state.lock_safe();
            let mut events = Vec::new();
            let result = f(&mut s, &mut events);
            if !events.is_empty() {
                if let Some((session_id, model)) = s.announce.take() {
                    events.insert(0, Parsed::Init { session_id, model });
                }
            }
            (result, events)
        };
        for e in events {
            self.link.event(e);
        }
        result
    }

    fn new_id(&self, s: &mut State, what: &str) -> String {
        s.counter += 1;
        format!("acp-{}-{what}{}", self.tag, s.counter)
    }

    fn close_block(&self, s: &mut State, ev: &mut Events) {
        if let Some((message_id, ..)) = s.turn.block.take() {
            ev.push(Parsed::BlockStop { message_id, index: 0 });
        }
    }

    fn chunk(&self, s: &mut State, ev: &mut Events, update: &Value, thought: bool) {
        let content = update.get("content").unwrap_or(&Value::Null);
        let text = match str_of(content, "type") {
            "text" => str_of(content, "text"),
            "image" => "[image]",
            _ => "",
        };
        if text.is_empty() {
            return;
        }
        let theirs = update.get("messageId").and_then(Value::as_str).map(str::to_owned);
        if s.turn.block.as_ref().is_some_and(|(_, t, m, _)| *t != thought || *m != theirs) {
            self.close_block(s, ev);
        }
        if s.turn.block.is_none() {
            let message_id = self.new_id(s, "m");
            ev.push(Parsed::BlockStart { message_id: message_id.clone(), index: 0, kind: if thought { BlockKind::Thinking } else { BlockKind::Text } });
            s.turn.block = Some((message_id, thought, theirs, false));
        }
        let Some((message_id, _, _, some)) = s.turn.block.as_mut() else { return };
        let apart = thought && *some && self.dialect.whole_thoughts() && text.starts_with("**");
        *some = true;
        let (message_id, text) = (message_id.clone(), if apart { format!("\n\n{text}") } else { text.to_owned() });
        ev.push(match thought {
            true => Parsed::ThinkingDelta { message_id, index: 0, text },
            false => Parsed::TextDelta { message_id, index: 0, text },
        });
    }

    fn new_call(&self, s: &mut State, tool: ToolCall, amark: Option<String>) -> usize {
        let row = self.new_id(s, "t");
        s.turn.calls.push(Call { tool, row, shown: None, amark, arrived: false, answer: None, declined: None, asked: false, bound: None, done: false });
        s.turn.calls.len() - 1
    }

    /// The call a report is about, with the report merged into it.
    fn upsert(&self, s: &mut State, update: &Value) -> usize {
        let id = str_of(update, "toolCallId");
        if let Some(i) = s.turn.calls.iter().position(|c| !id.is_empty() && c.tool.id == id) {
            let call = &mut s.turn.calls[i];
            call.tool.merge(update);
            if call.amark.is_none() {
                call.amark = self.dialect.amark_tool(&call.tool);
            }
            return i;
        }
        let mut tool = ToolCall::default();
        tool.merge(update);
        let amark = self.dialect.amark_tool(&tool);
        // The call reached the MCP server before the agent's report of it was read.
        if let Some(i) = amark.as_ref().and_then(|a| s.turn.calls.iter().position(|c| c.tool.id.is_empty() && c.amark.as_ref() == Some(a))) {
            s.turn.calls[i].tool = tool;
            return i;
        }
        self.new_call(s, tool, amark)
    }

    fn show(&self, s: &mut State, ev: &mut Events, i: usize, name: String, input: Value) {
        self.close_block(s, ev);
        let call = &mut s.turn.calls[i];
        if call.shown.as_ref().is_some_and(|(n, v)| *n == name && *v == input) {
            return;
        }
        call.shown = Some((name.clone(), input.clone()));
        ev.push(Parsed::Assistant { message_id: format!("{}-call", call.row), blocks: vec![AssistantBlock::ToolUse { id: call.row.clone(), name, input }] });
    }

    /// Shows the row of a call as far as it is known.
    fn present(&self, s: &mut State, ev: &mut Events, i: usize) {
        let call = &s.turn.calls[i];
        if call.done || call.asked || self.dialect.hidden(&call.tool) {
            return;
        }
        if let Some(tool) = call.amark.clone() {
            // Its row carries exactly what the MCP server is sent: from the agent when it says,
            // else from the server when the call arrives.
            if call.shown.is_none() {
                let input = call.tool.raw_input.clone().filter(Value::is_object);
                if let Some(input) = input.or_else(|| call.tool.ended().then(|| json!({}))) {
                    self.show(s, ev, i, format!("mcp__amark__{tool}"), input);
                }
            }
            return;
        }
        let (name, input) = self.dialect.describe(&call.tool, &self.cwd);
        let name = calls::not_amarks(name);
        // A later report of a change may add what it writes, never say something else. (Of other
        // calls the first report stands: later ones put their output where the details were.)
        let more = match (&call.shown, input.as_object()) {
            (None, _) => true,
            (Some((n, old)), Some(new)) if call.tool.kind == "edit" => *n == name && old.as_object().is_some_and(|old| old.len() < new.len() && old.iter().all(|(k, v)| new.get(k) == Some(v))),
            _ => false,
        };
        if more {
            self.show(s, ev, i, name, input);
        }
    }

    /// The call is over: its row says how.
    fn finish(&self, s: &mut State, ev: &mut Events, i: usize) {
        if s.turn.calls[i].done || self.dialect.hidden(&s.turn.calls[i].tool) {
            return;
        }
        if s.turn.calls[i].shown.is_none() {
            let call = &s.turn.calls[i];
            let (name, input) = match &call.amark {
                Some(tool) => (format!("mcp__amark__{tool}"), call.tool.raw_input.clone().unwrap_or_else(|| json!({}))),
                None => {
                    let (name, input) = self.dialect.describe(&call.tool, &self.cwd);
                    (calls::not_amarks(name), input)
                }
            };
            self.show(s, ev, i, name, input);
        }
        let call = &mut s.turn.calls[i];
        call.done = true;
        let (content, is_error) = match (&call.declined, &call.answer) {
            (Some(why), _) => (why.clone(), true),
            (None, Some(answer)) => answer.clone(),
            // A delete or move shown as the command that does it prints nothing, as that command.
            (None, None) if call.tool.status != "failed" && matches!(call.tool.kind.as_str(), "delete" | "move") && call.shown.as_ref().is_some_and(|(n, _)| n == "Bash") => (String::new(), false),
            (None, None) => (call.tool.result(), call.tool.status == "failed"),
        };
        ev.push(Parsed::ToolResults(vec![ToolResult { tool_use_id: call.row.clone(), content, is_error }]));
    }

    fn tool_update(&self, s: &mut State, ev: &mut Events, update: &Value) {
        let i = self.upsert(s, update);
        if self.dialect.hidden(&s.turn.calls[i].tool) {
            return;
        }
        self.close_block(s, ev);
        self.present(s, ev, i);
        if s.turn.calls[i].tool.ended() {
            self.finish(s, ev, i);
        }
    }

    /// The agent's task list reads like Claude's.
    fn plan(&self, s: &mut State, ev: &mut Events, update: &Value) {
        let todos: Vec<Value> = update.get("entries").and_then(Value::as_array).into_iter().flatten().map(|e| json!({"content": str_of(e, "content"), "status": str_of(e, "status")})).collect();
        let i = match s.turn.calls.iter().position(|c| c.tool.kind == "plan") {
            Some(i) => i,
            None => {
                let tool = ToolCall { kind: "plan".into(), ..ToolCall::default() };
                self.new_call(s, tool, None)
            }
        };
        s.turn.calls[i].asked = true;
        self.show(s, ev, i, "TodoWrite".into(), json!({"todos": todos}));
    }

    fn update(&self, s: &mut State, ev: &mut Events, update: &Value) {
        match str_of(update, "sessionUpdate") {
            "agent_message_chunk" => self.chunk(s, ev, update, false),
            "agent_thought_chunk" => self.chunk(s, ev, update, true),
            "tool_call" | "tool_call_update" => self.tool_update(s, ev, update),
            "plan" => self.plan(s, ev, update),
            "usage_update" => {
                // What the model was saying is complete.
                self.close_block(s, ev);
                let cost = update.get("cost").filter(|c| str_of(c, "currency") == "USD").and_then(|c| c.get("amount")).and_then(Value::as_f64);
                if let Some(cost) = cost {
                    s.cost = cost;
                }
            }
            _ => {}
        }
    }

    /// The answer to `session/prompt`: the turn is over.
    fn turn_over(&self, s: &mut State, ev: &mut Events, reply: Result<Value, RpcError>) {
        self.close_block(s, ev);
        for i in 0..s.turn.calls.len() {
            let call = &s.turn.calls[i];
            if call.declined.is_some() || call.answer.is_some() || call.tool.kind == "plan" {
                self.finish(s, ev, i);
            }
        }
        let product = self.dialect.product();
        let (is_error, subtype, text, usage) = match &reply {
            Ok(r) => {
                let reason = str_of(r, "stopReason");
                let text = match reason {
                    "end_turn" => "",
                    "max_tokens" => "The reply reached the model's length limit.",
                    "max_turn_requests" => "The agent stopped at its limit of steps for one message.",
                    "refusal" => "The model declined to continue.",
                    "cancelled" => "The agent cancelled the turn.",
                    _ => "The agent ended the turn for a reason AMark does not know.",
                };
                // Reported by some agents, never estimated.
                let u = r.get("usage").unwrap_or(&Value::Null);
                let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
                let usage = Usage { input_tokens: n("inputTokens"), output_tokens: n("outputTokens"), cache_read_tokens: n("cachedReadTokens"), cache_creation_tokens: n("cachedWriteTokens") };
                (reason != "end_turn", reason.to_owned(), text.to_owned(), usage)
            }
            Err(e) if e.code == AUTH_REQUIRED => (true, "error".into(), format!("{product} is not signed in. {}", self.dialect.sign_in()), Usage::default()),
            Err(e) => (true, "error".into(), format!("{product}: {}", e.words()), Usage::default()),
        };
        let duration_ms = s.turn.started.map_or(0, |t| u64::try_from(t.elapsed().as_millis()).unwrap_or(0));
        let cost_usd = (s.cost - s.cost_before).max(0.0);
        s.turn = Turn::default();
        ev.push(Parsed::Result { session_id: Some(s.session.clone()), is_error, subtype, text, cost_usd, usage, duration_ms, num_turns: 1 });
    }

    // ---- the agent's requests ----

    /// `session/request_permission`.
    fn permission(self: &Arc<Self>, id: Value, params: &Value) {
        enum Next {
            Reply(Value),
            Ask { name: String, input: Value, row: String },
        }
        let options = params.get("options").cloned().unwrap_or_default();
        let next = self.step(|s, ev| {
            if !s.live || s.turn.prompt.is_none() || s.turn.cancelled {
                return Next::Reply(cancelled_outcome());
            }
            let i = self.upsert(s, params.get("toolCall").unwrap_or(&Value::Null));
            self.present(s, ev, i);
            let call = &s.turn.calls[i];
            if let Some(tool) = &call.amark {
                // Allowed without a card: the MCP server asks when the call arrives.
                let name = format!("mcp__amark__{tool}");
                let input = call.shown.as_ref().map(|(_, v)| v.clone()).or_else(|| call.tool.raw_input.clone()).unwrap_or_else(|| json!({}));
                return Next::Ask { name, input, row: call.row.clone() };
            }
            let (name, input) = call.shown.clone().unwrap_or_else(|| {
                let (name, input) = self.dialect.describe(&call.tool, &self.cwd);
                (calls::not_amarks(name), input)
            });
            self.close_block(s, ev);
            let call = &s.turn.calls[i];
            let named: Vec<PathBuf> = call.tool.paths().iter().map(|p| self.cwd.join(p)).collect();
            let boundary = Boundary::for_agents();
            if named.iter().any(|p| boundary.covers_path(p)) {
                s.turn.calls[i].declined = Some(files::PRIVATE.to_owned());
                s.unheard.push(files::PRIVATE.to_owned());
                return Next::Reply(outcome(&options, false));
            }
            let kind = call.tool.kind.as_str();
            // A file that is deleted or moved is changed, and so is every file a change names: the
            // edit policy decides first. (Asking about it as a write records the refusal. The file
            // the request itself is about is judged with the request.)
            let judged = input.get("file_path").and_then(Value::as_str).filter(|_| matches!(name.as_str(), "Write" | "Edit")).map(|p| self.cwd.join(p));
            let protected = matches!(kind, "edit" | "delete" | "move")
                .then(|| named.iter().find(|p| judged.as_deref() != Some(p.as_path()) && files::protected(&self.cwd, p).is_some()).cloned())
                .flatten();
            // A command run in another folder is judged against that folder too (its relative
            // paths start there).
            let elsewhere = input.get("dir_path").and_then(Value::as_str).filter(|_| name == "Bash").and_then(|d| guard_check::blocked(&self.cwd.join(d), &name, &input));
            if let Some(reason) = elsewhere {
                s.turn.calls[i].declined = Some(reason.clone());
                s.unheard.push(reason);
                return Next::Reply(outcome(&options, false));
            }
            // Plain reads and searches of files are not asked about, as for Claude.
            if protected.is_none() && matches!(name.as_str(), "Read" | "Grep" | "Glob") {
                return Next::Reply(outcome(&options, true));
            }
            let row = call.row.clone();
            // What an approval of this change will be held to when the text is written.
            let bound = call.tool.path().filter(|_| matches!(name.as_str(), "Write" | "Edit" | "MultiEdit")).map(|p| WriteBinding::of_path(&self.cwd.join(p), &self.cwd, &self.home));
            s.turn.calls[i].bound = bound;
            s.turn.calls[i].asked = true;
            s.turn.waiting.push(Waiting { id: id.clone(), call: i, write: false });
            match protected {
                Some(p) => Next::Ask { name: "Write".into(), input: json!({"file_path": p}), row },
                None => Next::Ask { name, input, row },
            }
        });
        match next {
            Next::Reply(result) => {
                self.input.line(result_line(&id, result));
            }
            Next::Ask { name, input, row } => {
                let this = self.clone();
                tauri::async_runtime::spawn(async move {
                    let decision = this.link.approve(&name, input.clone(), Some(&row)).await;
                    this.answered(id, &row, &name, &input, &options, decision);
                });
            }
        }
    }

    fn answered(&self, id: Value, row: &str, name: &str, input: &Value, options: &Value, decision: Decision) {
        let reply = self.step(|s, _| {
            // (AMark's own tools are not waited for: they are allowed at once.)
            if s.turn.take_waiting(&id, row).is_none() && !name.starts_with("mcp__amark__") {
                // The stop already answered it, or its turn is over.
                return None;
            }
            if s.turn.cancelled {
                return Some(cancelled_outcome());
            }
            let call = s.turn.calls.iter_mut().find(|c| c.row == row)?;
            Some(match decision {
                Decision::Allow => {
                    // What was allowed may now be written: exactly that text, once, to the file
                    // the card was about.
                    if let (Some(path), Some(bound)) = (call.tool.path(), call.bound.clone()) {
                        let content = call.tool.diff().map(|d| d.new.to_owned()).or_else(|| input.get("content").and_then(Value::as_str).map(str::to_owned));
                        if let Some(content) = content {
                            let path = self.cwd.join(path);
                            s.turn.grants.push(Grant { path, content, bound });
                        }
                    }
                    outcome(options, true)
                }
                Decision::Deny(why) => {
                    call.declined = Some(why.clone());
                    s.unheard.push(why);
                    outcome(options, false)
                }
            })
        });
        if let Some(result) = reply {
            self.input.line(result_line(&id, result));
        }
    }

    /// `fs/write_text_file`.
    fn write_file(self: &Arc<Self>, id: Value, params: &Value) {
        enum Next {
            Reply(Result<(), files::Refusal>),
            Ask { input: Value, path: PathBuf, content: String, row: String, own: bool, bound: WriteBinding },
        }
        let boundary = Boundary::for_agents();
        let path = files::checked(params, &boundary);
        let content = params.get("content").and_then(Value::as_str).map(str::to_owned);
        let next = self.step(|s, ev| {
            let (path, content) = match (path, content) {
                (Err(e), _) => return Next::Reply(Err(e)),
                (_, None) => return Next::Reply(Err(files::Refusal::new(files::Refusal::INVALID, "no content was given"))),
                (Ok(p), Some(c)) => (p, c),
            };
            if !s.live || s.turn.prompt.is_none() || s.turn.cancelled {
                return Next::Reply(Err(files::Refusal::refused("AMark writes files only during a turn that was not stopped.")));
            }
            if let Some(g) = s.turn.grants.iter().position(|g| g.content == content && same_file(&g.path, &path)) {
                let grant = s.turn.grants.remove(g);
                return Next::Reply(files::write(&self.cwd, &self.home, &path, &content, &boundary, &grant.bound));
            }
            // Nothing allowed this write: ask, on the row of the change it belongs to if there is
            // one that nobody was asked about.
            let input = json!({"file_path": path, "content": content});
            let belongs = s.turn.calls.iter().position(|c| !c.done && !c.asked && c.amark.is_none() && c.tool.kind == "edit" && c.tool.path().is_some_and(|p| same_file(&self.cwd.join(p), &path)));
            let own = belongs.is_none();
            let i = belongs.unwrap_or_else(|| {
                let tool = ToolCall { kind: "edit".into(), ..ToolCall::default() };
                self.new_call(s, tool, None)
            });
            self.show(s, ev, i, "Write".into(), input.clone());
            s.turn.calls[i].asked = true;
            s.turn.waiting.push(Waiting { id: id.clone(), call: i, write: true });
            let bound = WriteBinding::of_path(&path, &self.cwd, &self.home);
            Next::Ask { input, path, content, row: s.turn.calls[i].row.clone(), own, bound }
        });
        match next {
            Next::Reply(result) => self.reply_write(&id, result),
            Next::Ask { input, path, content, row, own, bound } => {
                let this = self.clone();
                tauri::async_runtime::spawn(async move {
                    let decision = this.link.approve("Write", input, Some(&row)).await;
                    let reply = this.step(|s, ev| {
                        let i = s.turn.take_waiting(&id, &row)?;
                        let result = match decision {
                            _ if s.turn.cancelled => Err(files::Refusal::refused(stopped_words())),
                            Decision::Allow => files::write(&this.cwd, &this.home, &path, &content, &Boundary::for_agents(), &bound),
                            Decision::Deny(why) => Err(files::Refusal::refused(why)),
                        };
                        if let Err(e) = &result {
                            s.turn.calls[i].declined = Some(e.message.clone());
                        }
                        if own {
                            s.turn.calls[i].tool.status = "completed".into();
                            this.finish(s, ev, i);
                        }
                        Some(result)
                    });
                    if let Some(result) = reply {
                        this.reply_write(&id, result);
                    }
                });
            }
        }
    }

    fn reply_write(&self, id: &Value, result: Result<(), files::Refusal>) {
        self.input.line(match result {
            Ok(()) => result_line(id, json!({})),
            Err(e) => error_line(id, e.code, &e.message),
        });
    }

    fn request(self: &Arc<Self>, id: Value, method: &str, params: &Value) {
        match method {
            "session/request_permission" => self.permission(id, params),
            "fs/read_text_file" => {
                let line = match files::read(params, &Boundary::for_agents(), self.dialect.missing_file_reads_empty()) {
                    Ok(v) => result_line(&id, v),
                    Err(e) => error_line(&id, e.code, &e.message),
                };
                self.input.line(line);
            }
            "fs/write_text_file" => self.write_file(id, params),
            _ => {
                self.input.line(error_line(&id, -32601, "Method not found"));
            }
        }
    }

    fn message(self: &Arc<Self>, v: &Value) {
        let params = v.get("params").unwrap_or(&Value::Null);
        match (v.get("method").and_then(Value::as_str), v.get("id").filter(|i| !i.is_null())) {
            (Some(method), Some(id)) => self.request(id.clone(), method, params),
            (Some("session/update"), None) => self.step(|s, ev| {
                if s.live && s.turn.prompt.is_some() && str_of(params, "sessionId") == s.session {
                    self.update(s, ev, params.get("update").unwrap_or(&Value::Null));
                }
            }),
            (Some(_), None) => {}
            (None, Some(id)) => {
                let Some(id) = id.as_u64() else { return };
                let reply = match v.get("error").filter(|e| !e.is_null()) {
                    Some(e) => Err(RpcError::parse(e)),
                    None => Ok(v.get("result").cloned().unwrap_or_default()),
                };
                self.step(|s, ev| {
                    if s.turn.prompt == Some(id) {
                        self.turn_over(s, ev, reply);
                    } else if let Some(waiter) = s.replies.remove(&id) {
                        let _ = waiter.send(reply);
                    }
                });
            }
            (None, None) => {}
        }
    }

    /// A call of an AMark tool is at the MCP server. False: its report has not been read yet.
    fn arrived(&self, tool: &str, input: &Value, now: bool) -> bool {
        self.step(|s, ev| {
            if s.turn.prompt.is_none() {
                return true;
            }
            let found = s.turn.calls.iter().position(|c| c.amark.as_deref() == Some(tool) && !c.arrived && !c.done);
            let i = match found {
                Some(i) => i,
                None if now => {
                    let t = ToolCall::default();
                    self.new_call(s, t, Some(tool.to_owned()))
                }
                None => return false,
            };
            s.turn.calls[i].arrived = true;
            self.show(s, ev, i, format!("mcp__amark__{tool}"), input.clone());
            true
        })
    }

    // ---- starting ----

    async fn call(&self, exited: &mut watch::Receiver<bool>, method: &str, params: Value, timeout: Duration) -> Result<Value, Failure> {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut s = self.state.lock_safe();
            s.next_request += 1;
            let id = s.next_request;
            s.replies.insert(id, tx);
            id
        };
        self.input.line(request_line(id, method, params));
        tokio::select! {
            biased;
            reply = rx => match reply {
                Ok(r) => r.map_err(Failure::Agent),
                Err(_) => Err(Failure::Gone),
            },
            _ = exited.wait_for(|e| *e) => Err(Failure::Gone),
            _ = tokio::time::sleep(timeout) => Err(Failure::TimedOut),
        }
    }

    fn start_error(&self, doing: &str, failure: Failure) -> AppError {
        let product = self.dialect.product();
        AppError::Other(match failure {
            Failure::Agent(e) if e.code == AUTH_REQUIRED => format!("{product} is not signed in. {} ({})", self.dialect.sign_in(), e.words()),
            Failure::Agent(e) => format!("{product} could not {doing}: {}", e.words()),
            Failure::Gone => {
                let tail: Vec<String> = self.state.lock_safe().stderr.iter().cloned().collect();
                match tail.is_empty() {
                    true => format!("{product} ended while AMark asked it to {doing}."),
                    false => format!("{product} ended while AMark asked it to {doing}: {}", crate::agent::cards::plain(&tail.join(" "), 400)),
                }
            }
            Failure::TimedOut => format!("{product} did not answer when AMark asked it to {doing}."),
        })
    }

    /// `initialize`, then the conversation: loaded when the agent can, else a new one.
    async fn handshake(&self, request: &SpawnRequest, mut exited: watch::Receiver<bool>) -> AppResult<()> {
        let init = initialize_params();
        let init = self.call(&mut exited, "initialize", init, INITIALIZE_TIMEOUT).await.map_err(|f| self.start_error("start", f))?;
        let product = self.dialect.product();
        accepts(&init, product).map_err(AppError::Other)?;
        let can = init.get("agentCapabilities").unwrap_or(&Value::Null);
        self.state.lock_safe().images = can.pointer("/promptCapabilities/image").and_then(Value::as_bool) == Some(true);
        let servers = json!([{"type": "http", "name": "amark", "url": request.mcp.url, "headers": [{"name": "Authorization", "value": format!("Bearer {}", request.mcp.token)}]}]);
        let mut lost = false;
        if let Some(resume) = &request.resume {
            if can.get("loadSession").and_then(Value::as_bool) == Some(true) {
                let params = json!({"sessionId": resume, "cwd": request.cwd, "mcpServers": servers});
                self.state.lock_safe().session = resume.clone();
                match self.call(&mut exited, "session/load", params, SESSION_TIMEOUT).await {
                    Ok(loaded) => {
                        let model = request.model.clone().or_else(|| model_of(&loaded));
                        self.state.lock_safe().live = true;
                        self.link.event(Parsed::Init { session_id: resume.clone(), model });
                        return Ok(());
                    }
                    Err(Failure::Agent(e)) if self.dialect.conversation_lost(&e) => lost = true,
                    Err(f) => return Err(self.start_error("continue the conversation", f)),
                }
            } else {
                lost = true;
            }
        }
        if lost {
            // Never a new conversation in its place: the message may build on the lost one.
            self.link.conversation_lost();
            return Err(AppError::Other(super::CONVERSATION_LOST.into()));
        }
        let params = json!({"cwd": request.cwd, "mcpServers": servers});
        let mut reply = self.call(&mut exited, "session/new", params.clone(), SESSION_TIMEOUT).await;
        if let (Err(Failure::Agent(e)), Some(method)) = (&reply, self.dialect.auth_method()) {
            let offered = init.get("authMethods").and_then(Value::as_array).is_some_and(|a| a.iter().any(|m| str_of(m, "id") == method));
            if e.code == AUTH_REQUIRED && offered {
                self.call(&mut exited, "authenticate", json!({"methodId": method}), SESSION_TIMEOUT).await.map_err(|f| self.start_error("sign in", f))?;
                reply = self.call(&mut exited, "session/new", params, SESSION_TIMEOUT).await;
            }
        }
        let new = reply.map_err(|f| self.start_error("start a conversation", f))?;
        let session = str_of(&new, "sessionId").to_owned();
        if session.is_empty() {
            return Err(AppError::Other(format!("{product} started a conversation without saying which.")));
        }
        let model = request.model.clone().or_else(|| model_of(&new));
        let mut s = self.state.lock_safe();
        s.session = session.clone();
        s.announce = Some((session, model));
        s.briefing = Some(request.briefing);
        s.live = true;
        Ok(())
    }
}

fn initialize_params() -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientCapabilities": {"fs": {"readTextFile": true, "writeTextFile": true}, "terminal": false},
        "clientInfo": {"name": "amark", "title": "AMark", "version": env!("CARGO_PKG_VERSION")},
    })
}

/// The check of the protocol an agent speaks, from its `initialize` answer: what AMark needs and
/// the answer does not state (the protocol version AMark speaks, AMark's tools over HTTP). A newer,
/// untested version of the agent runs only when nothing is missing (`provider::version`).
pub fn missing(init: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if init.get("protocolVersion").and_then(Value::as_u64) != Some(PROTOCOL_VERSION) {
        out.push(format!("Agent Client Protocol version {PROTOCOL_VERSION}"));
    }
    if init.pointer("/agentCapabilities/mcpCapabilities/http").and_then(Value::as_bool) != Some(true) {
        out.push("MCP over HTTP".to_owned());
    }
    out
}

/// [`missing`] as the sentence for a version AMark was tested with.
fn accepts(init: &Value, product: &str) -> Result<(), String> {
    if init.get("protocolVersion").and_then(Value::as_u64) != Some(PROTOCOL_VERSION) {
        return Err(format!("This version of {product} speaks another version of the Agent Client Protocol than AMark (version {PROTOCOL_VERSION}). Update {product} or AMark."));
    }
    if !missing(init).is_empty() {
        return Err(format!("This version of {product} cannot use AMark's tools (no MCP over HTTP). Update {product}."));
    }
    Ok(())
}

/// Starts `command` (an ACP agent), asks `initialize` and ends it: the agent's answer, for a check
/// before any chat runs (the status of the agent picker).
pub async fn probe(mut command: tokio::process::Command, product: &str) -> Result<Value, String> {
    use tokio::io::AsyncWriteExt;
    command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    let mut child = command.spawn().map_err(|e| format!("AMark could not start {product}: {e}"))?;
    let (Some(mut input), Some(output)) = (child.stdin.take(), child.stdout.take()) else { return Err(format!("AMark could not talk to {product}.")) };
    let ask = async {
        input.write_all(format!("{}\n", request_line(1, "initialize", initialize_params())).as_bytes()).await.ok()?;
        let mut lines = super::child::Frames::new(output, super::child::MAX_FRAME);
        while let Ok(Some(super::child::Frame::Line(line))) = lines.next().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v.get("id") == Some(&json!(1)) {
                return v.get("result").cloned();
            }
        }
        None
    };
    let answer = tokio::time::timeout(INITIALIZE_TIMEOUT, ask).await.ok().flatten();
    let _ = child.kill().await;
    answer.ok_or_else(|| format!("{product} did not answer when AMark asked which protocol it speaks."))
}

/// The model a `session/new` or `session/load` answer names, when it names one.
fn model_of(v: &Value) -> Option<String> {
    let option = || {
        v.get("configOptions")?.as_array()?.iter().find(|o| str_of(o, "category") == "model")?.get("currentValue")?.as_str()
    };
    v.pointer("/models/currentModelId").and_then(Value::as_str).or_else(option).map(str::to_owned)
}

/// The input side.
struct Client(Arc<Shared>);

/// A user message as content blocks (the same text and pictures Claude gets, in ACP's shape).
fn content_blocks(message: &UserMessage) -> Vec<Value> {
    match message::user_content(&message.text, &message.images, &message.attachments) {
        Value::String(text) => vec![json!({"type": "text", "text": text})],
        Value::Array(blocks) => blocks
            .into_iter()
            .map(|b| match str_of(&b, "type") {
                "image" => json!({"type": "image", "mimeType": b["source"]["media_type"], "data": b["source"]["data"]}),
                _ => b,
            })
            .collect(),
        _ => Vec::new(),
    }
}

impl Connection for Client {
    fn encode(&self, message: &UserMessage) -> String {
        Value::Array(content_blocks(message)).to_string()
    }

    fn send(&self, encoded: String) -> bool {
        let Ok(Value::Array(mut blocks)) = serde_json::from_str::<Value>(&encoded) else { return false };
        let mut s = self.0.state.lock_safe();
        if !s.live || s.turn.prompt.is_some() {
            return false;
        }
        if !s.images {
            for b in blocks.iter_mut().filter(|b| str_of(b, "type") == "image") {
                *b = json!({"type": "text", "text": "(The user attached a picture here, which this agent cannot see.)"});
            }
        }
        if let Some(note) = unheard_note(&std::mem::take(&mut s.unheard)) {
            blocks.insert(0, json!({"type": "text", "text": note}));
        }
        if let Some(briefing) = s.briefing.take() {
            blocks.insert(0, json!({"type": "text", "text": briefing}));
        }
        s.next_request += 1;
        let id = s.next_request;
        s.turn = Turn { prompt: Some(id), started: Some(Instant::now()), ..Turn::default() };
        s.cost_before = s.cost;
        self.0.input.line(request_line(id, "session/prompt", json!({"sessionId": s.session, "prompt": blocks})))
    }

    fn interrupt(&self) {
        let mut s = self.0.state.lock_safe();
        if s.turn.prompt.is_none() || s.turn.cancelled {
            return;
        }
        s.turn.cancelled = true;
        self.0.input.line(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": s.session}}).to_string());
        // The protocol asks the client to answer what it still owes an answer.
        for w in std::mem::take(&mut s.turn.waiting) {
            if let Some(call) = s.turn.calls.get_mut(w.call) {
                call.declined = Some(stopped_words());
            }
            let line = match w.write {
                true => error_line(&w.id, files::Refusal::REFUSED, &stopped_words()),
                false => result_line(&w.id, cancelled_outcome()),
            };
            self.0.input.line(line);
        }
    }

    fn amark_called(&self, tool: &str, input: &Value) -> BoxFuture<'static, ()> {
        let (shared, tool, input) = (self.0.clone(), tool.to_owned(), input.clone());
        Box::pin(async move {
            let until = Instant::now() + ARRIVAL_WAIT;
            while !shared.arrived(&tool, &input, Instant::now() >= until) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
    }

    fn amark_answered(&self, tool: &str, input: &Value, text: &str, is_error: bool) {
        let name = format!("mcp__amark__{tool}");
        let input = canonical_json(input);
        let mut s = self.0.state.lock_safe();
        let call = s.turn.calls.iter_mut().find(|c| c.arrived && c.answer.is_none() && c.shown.as_ref().is_some_and(|(n, v)| *n == name && canonical_json(v) == input));
        if let Some(call) = call {
            call.answer = Some((text.to_owned(), is_error));
        }
    }
}

/// The output side.
struct Output(Arc<Shared>);

impl Lines for Output {
    fn stdout(&self, line: &str) {
        if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
            self.0.message(&v);
        }
    }

    fn stderr(&self, line: &str) {
        let mut s = self.0.state.lock_safe();
        s.stderr.push_back(line.to_owned());
        while s.stderr.len() > 5 {
            s.stderr.pop_front();
        }
    }
}

/// Starts `command` (the agent in ACP mode) for a chat and opens its conversation. `cleanup` runs
/// once when the process has ended.
pub async fn start(request: SpawnRequest, link: SessionLink, command: tokio::process::Command, dialect: Arc<dyn Dialect>, cleanup: impl FnOnce() + Send + 'static) -> AppResult<()> {
    let process = match ChildProcess::start(command) {
        Ok(process) => process,
        Err(e) => {
            cleanup();
            return Err(AppError::Other(format!("could not start {} ({}): {e}", dialect.product(), request.bin.display())));
        }
    };
    let handle = process.handle();
    let shared = Arc::new(Shared {
        link: link.clone(),
        input: process.input(),
        dialect,
        cwd: request.cwd.clone(),
        home: crate::tools::home_dir(),
        tag: uuid::Uuid::new_v4().simple().to_string()[..8].to_owned(),
        order: Mutex::new(()),
        state: Mutex::new(State {
            next_request: 0,
            replies: HashMap::new(),
            session: String::new(),
            live: false,
            briefing: None,
            announce: None,
            images: false,
            turn: Turn::default(),
            counter: 0,
            cost: 0.0,
            cost_before: 0.0,
            stderr: VecDeque::new(),
            unheard: Vec::new(),
        }),
    });
    link.attach(Arc::new(Client(shared.clone())), handle.clone());
    process.run(link, Arc::new(Output(shared.clone())), cleanup);
    shared.handshake(&request, handle.exited).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_permission_is_only_ever_answered_once() {
        let options = json!([{"optionId": "all", "kind": "allow_always"}, {"optionId": "yes", "kind": "allow_once"}, {"optionId": "never", "kind": "reject_always"}, {"optionId": "no", "kind": "reject_once"}]);
        assert_eq!(outcome(&options, true), json!({"outcome": {"outcome": "selected", "optionId": "yes"}}));
        assert_eq!(outcome(&options, false), json!({"outcome": {"outcome": "selected", "optionId": "no"}}));
        let only_always = json!([{"optionId": "all", "kind": "allow_always"}, {"optionId": "never", "kind": "reject_always"}]);
        assert_eq!(outcome(&only_always, true), cancelled_outcome());
        assert_eq!(outcome(&only_always, false), cancelled_outcome());
    }

    #[test]
    fn errors_and_models_are_read_as_agents_send_them() {
        let e = RpcError::parse(&json!({"code": -32603, "message": "Internal error", "data": {"details": "Invalid session\nidentifier"}}));
        assert_eq!(e.words(), "Internal error: Invalid session identifier");
        assert_eq!(model_of(&json!({"models": {"currentModelId": "m1"}})).as_deref(), Some("m1"));
        assert_eq!(model_of(&json!({"configOptions": [{"category": "model", "currentValue": "m2"}]})).as_deref(), Some("m2"));
        assert_eq!(model_of(&json!({})), None);
    }

    #[test]
    fn a_message_has_the_text_and_pictures_claude_gets() {
        let message = UserMessage {
            text: "look".into(),
            images: vec![crate::agent::message::Image { mime: "image/png", bytes: vec![1, 2, 3], name: None }],
            attachments: vec![crate::agent::items::Attachment { label: "a.md".into(), text: "x".into() }],
        };
        let blocks = content_blocks(&message);
        assert_eq!(blocks[0], json!({"type": "image", "mimeType": "image/png", "data": "AQID"}));
        assert!(blocks[1]["text"].as_str().unwrap().contains("a.md"));
        assert_eq!(blocks[2], json!({"type": "text", "text": "look"}));
    }
}
