//! What `codex app-server` reports, put into AMark's vocabulary: its notifications become the
//! shared [`Parsed`] events and its items the rows of Claude's tools. Pure: no process, no app.
//!
//! Shapes (Codex 0.172, `codex app-server generate-json-schema`): `item/started` and
//! `item/completed` carry a `ThreadItem` (`agentMessage`, `reasoning`, `commandExecution`,
//! `fileChange`, `mcpToolCall`, `webSearch`, `imageView`, ...), text streams as
//! `item/agentMessage/delta` and `item/reasoning/*Delta`, tokens as `thread/tokenUsage/updated`,
//! and `turn/completed` ends a turn.

use crate::agent::parser::{AssistantBlock, BlockKind, Parsed, ToolResult, Usage};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Most command output kept while it streams (the completed item normally has all of it).
const MAX_OUTPUT: usize = 200_000;
/// The result of a call whose end Codex did not report.
const UNREPORTED: &str = "Codex reported no result for this before the turn ended. A command the sandbox stopped after your approval ends this way; so can one that is still running.";
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// The shells macOS ships, where it ships them (`/bin` is on the sealed system volume; there is
/// no `/usr/bin/sh`, `bash` or `zsh` on a Mac). Compared as text: no other spelling counts.
const SYSTEM_SHELLS: [&str; 3] = ["/bin/sh", "/bin/bash", "/bin/zsh"];

/// The shell that Codex wraps a command in is not part of what the model asked to run:
/// `/bin/zsh -lc 'ls -a'` is the command `ls -a`. Anything else stays as it is.
///
/// Only a shell of the system, named by exactly its full path, is taken for the wrapper
/// ([`SYSTEM_SHELLS`]). A program that only has a shell's name (`sh`, `./bash`, `/work/bin/zsh`)
/// is what Codex would start, and it can do anything with the script it is handed: the read-only
/// tier must then judge the whole line (which is never in the tier) and the card must show the
/// real program.
pub fn unwrap_shell(command: &str) -> String {
    if let Some(words) = split_words(command) {
        if let [shell, flag, script] = words.as_slice() {
            if SYSTEM_SHELLS.contains(&shell.as_str()) && matches!(flag.as_str(), "-c" | "-lc") {
                return script.clone();
            }
        }
    }
    command.to_owned()
}

/// POSIX words of a quoted argument list (as Codex joins an argv). `None`: a quote is not closed.
fn split_words(s: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' | '\n' => out.extend(word.take()),
            '\'' => {
                let w = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c => w.push(c),
                    }
                }
            }
            '"' => {
                let w = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => match chars.next()? {
                            c @ ('"' | '\\' | '$' | '`') => w.push(c),
                            '\n' => {}
                            c => {
                                w.push('\\');
                                w.push(c);
                            }
                        },
                        c => w.push(c),
                    }
                }
            }
            '\\' => word.get_or_insert_with(String::new).push(chars.next()?),
            c => word.get_or_insert_with(String::new).push(c),
        }
    }
    out.extend(word);
    Some(out)
}

/// One word as a shell would read it back.
pub fn quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-".contains(c)) {
        return s.to_owned();
    }
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The `Bash` input of a command Codex runs in `at`. The read-only tier judges paths against the
/// chat's folder, so a command run elsewhere says so (and is then more than one plain command).
pub fn bash_input(command: &str, at: Option<&str>, chat: &Path) -> Value {
    let command = unwrap_shell(command);
    let elsewhere = at.filter(|a| !a.is_empty()).filter(|a| {
        let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        real(Path::new(a)) != real(chat)
    });
    match elsewhere {
        Some(dir) => json!({"command": format!("cd {} && {command}", quote(dir))}),
        None => json!({"command": command}),
    }
}

/// A command Codex itself describes as nothing but a read of one file or a search (its
/// `commandActions`) is the row Claude Code's own tool makes for that: `Read {file_path}`,
/// `Grep {pattern, path}`. Only the row: any approval request about it is still about the command.
fn read_or_search(item: &Value, cwd: &Path) -> Option<(&'static str, Value)> {
    let [action] = item.get("commandActions").and_then(Value::as_array)?.as_slice() else { return None };
    let at = item.get("cwd").and_then(Value::as_str).map(PathBuf::from).unwrap_or_else(|| cwd.to_path_buf());
    let full = |p: &str| at.join(p).display().to_string();
    match text(action, "type") {
        "read" if !text(action, "path").is_empty() => Some(("Read", json!({"file_path": full(text(action, "path"))}))),
        "search" if !text(action, "query").is_empty() => {
            let mut input = json!({"pattern": text(action, "query")});
            if let Some(p) = action.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()) {
                input["path"] = Value::String(full(p));
            }
            Some(("Grep", input))
        }
        _ => None,
    }
}

/// The hunks of a unified diff as (old text, new text), context included.
pub fn hunks(diff: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut inside = false;
    // Which sides the line before went to, for "\ No newline at end of file".
    let mut last = (false, false);
    for line in diff.split_inclusive('\n') {
        if line.starts_with("@@") {
            out.push(Default::default());
            inside = true;
            last = (false, false);
            continue;
        }
        let Some((old, new)) = out.last_mut().filter(|_| inside) else { continue };
        let mut chars = line.chars();
        match chars.next() {
            Some(' ') => {
                old.push_str(chars.as_str());
                new.push_str(chars.as_str());
                last = (true, true);
            }
            Some('-') => {
                old.push_str(chars.as_str());
                last = (true, false);
            }
            Some('+') => {
                new.push_str(chars.as_str());
                last = (false, true);
            }
            Some('\\') => {
                for (on, s) in [(last.0, old), (last.1, new)] {
                    if on && s.ends_with('\n') {
                        s.pop();
                    }
                }
            }
            // Anything else ends the diff (Codex appends "Moved to: ..." after a blank line).
            _ => inside = false,
        }
    }
    out
}

/// One row of the chat: a tool call in AMark's vocabulary.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub id: String,
    pub name: String,
    pub input: Value,
}

impl Row {
    pub fn started(&self) -> Parsed {
        Parsed::Assistant { message_id: self.id.clone(), blocks: vec![AssistantBlock::ToolUse { id: self.id.clone(), name: self.name.clone(), input: self.input.clone() }] }
    }

    pub fn result(&self, content: impl Into<String>, is_error: bool) -> Parsed {
        Parsed::ToolResults(vec![ToolResult { tool_use_id: self.id.clone(), content: content.into(), is_error }])
    }
}

/// The rows of one `fileChange`: `Write` for a new (or replaced) file, `Edit` / `MultiEdit` for a
/// patch, and for what AMark's file tools cannot say (deleting, moving) the command that does it,
/// so that the edit policy and the card judge it as what it is.
fn file_rows(changes: &Value) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    for change in changes.as_array().into_iter().flatten() {
        let path = text(change, "path");
        let diff = text(change, "diff");
        let kind = change.get("kind").unwrap_or(&Value::Null);
        match text(kind, "type") {
            "add" => out.push(("Write".to_owned(), json!({"file_path": path, "content": diff}))),
            "delete" => out.push(("Bash".to_owned(), json!({"command": format!("rm -- {}", quote(path))}))),
            _ => {
                let moved = kind.get("move_path").and_then(Value::as_str).filter(|m| !m.is_empty());
                let parts = hunks(diff);
                match parts.as_slice() {
                    [(old, new)] => out.push(("Edit".to_owned(), json!({"file_path": path, "old_string": old, "new_string": new}))),
                    // A patch AMark cannot read is still a change of this file.
                    [] if moved.is_none() => out.push(("Edit".to_owned(), json!({"file_path": path, "old_string": "", "new_string": diff}))),
                    [] => {}
                    many => {
                        let edits: Vec<Value> = many.iter().map(|(old, new)| json!({"old_string": old, "new_string": new})).collect();
                        out.push(("MultiEdit".to_owned(), json!({"file_path": path, "edits": edits})));
                    }
                }
                if let Some(to) = moved {
                    out.push(("Bash".to_owned(), json!({"command": format!("mv -- {} {}", quote(path), quote(to))})));
                }
            }
        }
    }
    out
}

/// The name of a tool of an MCP server. Only the `amark` server's tools get the `mcp__amark__`
/// prefix, whatever another server or its tools are called.
pub fn mcp_name(server: &str, tool: &str) -> String {
    let name = format!("mcp__{server}__{tool}");
    if server != "amark" && name.starts_with("mcp__amark__") {
        return format!("other_{name}");
    }
    name
}

/// The text of an MCP result's content blocks, as Claude's rows show it.
fn mcp_text(content: &Value) -> String {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| match text(b, "type") {
            "text" => Some(text(b, "text").to_owned()),
            "image" => Some("[image]".to_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

struct Stream {
    kind: BlockKind,
    /// Reasoning: the summary streams; raw reasoning of the same item is then left out.
    summary: bool,
}

/// The state of one process's conversation that translating needs.
pub struct Translator {
    pub thread_id: String,
    pub model: Option<String>,
    /// The chat's folder.
    pub cwd: PathBuf,
    /// Items by their key (turn and item id), as last reported.
    items: HashMap<String, Value>,
    streams: HashMap<String, Stream>,
    output: HashMap<String, String>,
    /// Rows AMark refused, with what it said.
    declined: HashMap<String, String>,
    reported: HashSet<String>,
    /// Rows that have their result.
    ended: HashSet<String>,
    usage: Usage,
    /// The conversation's token total at the last report, to count each report once.
    total: u64,
}

fn key(turn: &str, item: &str) -> String {
    format!("{turn}:{item}")
}

impl Translator {
    pub fn new(cwd: PathBuf) -> Translator {
        Translator { thread_id: String::new(), model: None, cwd, items: HashMap::new(), streams: HashMap::new(), output: HashMap::new(), declined: HashMap::new(), reported: HashSet::new(), ended: HashSet::new(), usage: Usage::default(), total: 0 }
    }

    /// A new turn: nothing counted yet.
    pub fn begin_turn(&mut self) {
        self.items.clear();
        self.streams.clear();
        self.output.clear();
        self.declined.clear();
        self.reported.clear();
        self.ended.clear();
        self.usage = Usage::default();
    }

    /// The rows of a tool item (none for text, reasoning and what the chat does not show).
    pub fn rows(&self, turn: &str, item: &Value) -> Vec<Row> {
        let id = key(turn, text(item, "id"));
        let one = |name: &str, input: Value| vec![Row { id: id.clone(), name: name.to_owned(), input }];
        match text(item, "type") {
            "commandExecution" if text(item, "source") != "userShell" => match read_or_search(item, &self.cwd) {
                Some((name, input)) => one(name, input),
                None => one("Bash", bash_input(text(item, "command"), item.get("cwd").and_then(Value::as_str), &self.cwd)),
            },
            "fileChange" => {
                let rows = file_rows(item.get("changes").unwrap_or(&Value::Null));
                let single = rows.len() == 1;
                rows.into_iter().enumerate().map(|(n, (name, input))| Row { id: if single { id.clone() } else { format!("{id}#{n}") }, name, input }).collect()
            }
            "mcpToolCall" => {
                let args = item.get("arguments").filter(|a| !a.is_null()).cloned().unwrap_or_else(|| json!({}));
                one(&mcp_name(text(item, "server"), text(item, "tool")), args)
            }
            "webSearch" => {
                let action = item.get("action").unwrap_or(&Value::Null);
                match (action.get("url").and_then(Value::as_str), text(item, "query")) {
                    (Some(url), _) => one("WebFetch", json!({"url": url})),
                    (None, "") => vec![],
                    (None, query) => one("WebSearch", json!({"query": query})),
                }
            }
            "imageView" => one("Read", json!({"file_path": text(item, "path")})),
            "dynamicToolCall" => one(text(item, "tool"), item.get("arguments").cloned().unwrap_or(Value::Null)),
            _ => vec![],
        }
    }

    /// The item `item` of `turn` as last reported.
    pub fn item(&self, turn: &str, item: &str) -> Option<&Value> {
        self.items.get(&key(turn, item))
    }

    /// The event that adds `row`, unless the chat has it already.
    pub fn announce(&mut self, row: &Row) -> Option<Parsed> {
        self.reported.insert(row.id.clone()).then(|| row.started())
    }

    /// The row has its result already.
    pub fn ended(&mut self, row: &str) {
        self.ended.insert(row.to_owned());
    }

    /// AMark refused the call of this row: its result is what AMark said.
    pub fn declined(&mut self, row: &str, message: &str) {
        self.declined.insert(row.to_owned(), message.to_owned());
    }

    /// One notification of the current conversation.
    pub fn notification(&mut self, method: &str, p: &Value) -> Vec<Parsed> {
        let turn = text(p, "turnId");
        match method {
            "item/started" => self.started(turn, p.get("item").unwrap_or(&Value::Null)),
            "item/completed" => self.completed(turn, p.get("item").unwrap_or(&Value::Null)),
            "item/agentMessage/delta" => self.delta(key(turn, text(p, "itemId")), BlockKind::Text, text(p, "delta"), false),
            "item/reasoning/summaryTextDelta" => self.delta(key(turn, text(p, "itemId")), BlockKind::Thinking, text(p, "delta"), true),
            "item/reasoning/textDelta" => {
                let id = key(turn, text(p, "itemId"));
                if self.streams.get(&id).is_some_and(|s| s.summary) {
                    return vec![];
                }
                self.delta(id, BlockKind::Thinking, text(p, "delta"), false)
            }
            "item/reasoning/summaryPartAdded" => {
                let id = key(turn, text(p, "itemId"));
                if !self.streams.contains_key(&id) {
                    return vec![];
                }
                vec![Parsed::ThinkingDelta { message_id: id, index: 0, text: "\n\n".into() }]
            }
            "item/fileChange/patchUpdated" => {
                let id = key(turn, text(p, "itemId"));
                let mut item = self.items.get(&id).cloned().unwrap_or_else(|| json!({"type": "fileChange", "id": text(p, "itemId")}));
                item["changes"] = p.get("changes").cloned().unwrap_or_else(|| json!([]));
                self.started(turn, &item)
            }
            "item/commandExecution/outputDelta" | "item/fileChange/outputDelta" => {
                let out = self.output.entry(key(turn, text(p, "itemId"))).or_default();
                if out.len() < MAX_OUTPUT {
                    out.push_str(text(p, "delta"));
                }
                vec![]
            }
            "thread/tokenUsage/updated" => {
                self.count(p.get("tokenUsage").unwrap_or(&Value::Null));
                vec![]
            }
            _ => vec![],
        }
    }

    fn delta(&mut self, id: String, kind: BlockKind, delta: &str, summary: bool) -> Vec<Parsed> {
        if delta.is_empty() {
            return vec![];
        }
        let mut out = Vec::new();
        let stream = self.streams.entry(id.clone()).or_insert_with(|| {
            out.push(Parsed::BlockStart { message_id: id.clone(), index: 0, kind: kind.clone() });
            Stream { kind: kind.clone(), summary: false }
        });
        stream.summary |= summary;
        out.push(match stream.kind {
            BlockKind::Thinking => Parsed::ThinkingDelta { message_id: id, index: 0, text: delta.to_owned() },
            _ => Parsed::TextDelta { message_id: id, index: 0, text: delta.to_owned() },
        });
        out
    }

    fn started(&mut self, turn: &str, item: &Value) -> Vec<Parsed> {
        let rows = self.rows(turn, item);
        self.items.insert(key(turn, text(item, "id")), item.clone());
        rows.iter()
            .map(|r| {
                self.reported.insert(r.id.clone());
                r.started()
            })
            .collect()
    }

    fn completed(&mut self, turn: &str, item: &Value) -> Vec<Parsed> {
        let id = key(turn, text(item, "id"));
        match text(item, "type") {
            "agentMessage" => return self.close(id, AssistantBlock::Text(text(item, "text").to_owned())),
            "reasoning" => {
                let join = |k: &str| item.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n\n")).filter(|s| !s.is_empty());
                return self.close(id, AssistantBlock::Thinking(join("summary").or_else(|| join("content")).unwrap_or_default()));
            }
            _ => {}
        }
        let rows = self.rows(turn, item);
        self.items.insert(id.clone(), item.clone());
        let mut out = Vec::new();
        for row in &rows {
            // A row not reported at the start (or whose input is only known now).
            if !self.reported.contains(&row.id) || text(item, "type") == "webSearch" {
                self.reported.insert(row.id.clone());
                out.push(row.started());
            }
            let (content, is_error) = self.outcome(&id, row, item);
            self.ended.insert(row.id.clone());
            out.push(row.result(content, is_error));
        }
        out
    }

    /// The end of a streamed block; without one, the whole block.
    fn close(&mut self, id: String, whole: AssistantBlock) -> Vec<Parsed> {
        if self.streams.remove(&id).is_some() {
            return vec![Parsed::BlockStop { message_id: id, index: 0 }];
        }
        match &whole {
            AssistantBlock::Text(t) | AssistantBlock::Thinking(t) if t.is_empty() => vec![],
            _ => vec![Parsed::Assistant { message_id: id, blocks: vec![whole] }],
        }
    }

    /// What a finished tool item's row says.
    fn outcome(&self, item_key: &str, row: &Row, item: &Value) -> (String, bool) {
        if let Some(message) = self.declined.get(&row.id) {
            return (message.clone(), true);
        }
        let status = text(item, "status");
        let streamed = || self.output.get(item_key).cloned().unwrap_or_default();
        match text(item, "type") {
            "commandExecution" => {
                let out = item.get("aggregatedOutput").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(streamed);
                let code = item.get("exitCode").and_then(Value::as_i64);
                let failed = status != "completed" || code.is_some_and(|c| c != 0);
                let out = match (out.is_empty(), code, status) {
                    (true, _, "declined") => "Codex did not run this command.".to_owned(),
                    (true, Some(c), _) if c != 0 => format!("Exit code {c}"),
                    _ => out,
                };
                (out, failed)
            }
            "fileChange" => {
                let out = streamed();
                match status {
                    // A file row says what it did in AMark's words (`items::result_line`); a
                    // delete or move reads as the command that does it, which prints nothing.
                    "completed" => (out, false),
                    _ if out.is_empty() => ("Codex did not apply this change.".to_owned(), true),
                    _ => (out, true),
                }
            }
            "mcpToolCall" => {
                let result = item.get("result").filter(|r| !r.is_null()).map(|r| mcp_text(r.get("content").unwrap_or(&Value::Null)));
                let error = item.get("error").and_then(|e| e.get("message")).and_then(Value::as_str);
                (result.filter(|r| !r.is_empty()).or_else(|| error.map(str::to_owned)).unwrap_or_default(), status != "completed")
            }
            "dynamicToolCall" => (mcp_text(item.get("contentItems").unwrap_or(&Value::Null)), status == "failed"),
            _ => (String::new(), false),
        }
    }

    /// Adds one token report (`last` is the model request it is about) to the turn's usage.
    fn count(&mut self, usage: &Value) {
        let n = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
        let total = usage.get("total").map(|t| n(t, "totalTokens")).unwrap_or(0);
        if total != 0 && total == self.total {
            return;
        }
        self.total = total;
        let last = usage.get("last").unwrap_or(&Value::Null);
        let (read, written) = (n(last, "cachedInputTokens"), n(last, "cacheWriteInputTokens"));
        self.usage.input_tokens += n(last, "inputTokens").saturating_sub(read + written);
        self.usage.cache_read_tokens += read;
        self.usage.cache_creation_tokens += written;
        self.usage.output_tokens += n(last, "outputTokens");
    }

    /// What ends the turn `turn` (a `Turn` object): a result for every call Codex started and
    /// never reported the end of, then the turn's `Result`.
    pub fn finish(&mut self, turn: &Value) -> Vec<Parsed> {
        let mut out = Vec::new();
        if text(turn, "status") != "interrupted" {
            let mut open: Vec<Row> = Vec::new();
            for (key, item) in &self.items {
                let of = key.split(':').next().unwrap_or("");
                open.extend(self.rows(of, item).into_iter().filter(|r| self.reported.contains(&r.id) && !self.ended.contains(&r.id)));
            }
            open.sort_by(|a, b| a.id.cmp(&b.id));
            out.extend(open.iter().map(|r| match self.declined.get(&r.id) {
                Some(message) => r.result(message.clone(), true),
                None => r.result(UNREPORTED, true),
            }));
        }
        out.push(self.result(turn));
        out
    }

    /// The `Result` of the turn `turn` says.
    pub fn result(&mut self, turn: &Value) -> Parsed {
        let status = text(turn, "status");
        let error = turn.get("error").filter(|e| !e.is_null());
        let (is_error, subtype, message) = match status {
            "completed" => (false, "success", String::new()),
            "interrupted" => (true, "interrupted", "Codex stopped the turn before it was finished.".to_owned()),
            _ => (true, "error", error.map(failure).unwrap_or_else(|| "Codex could not finish the turn.".to_owned())),
        };
        Parsed::Result {
            session_id: Some(self.thread_id.clone()),
            is_error,
            subtype: subtype.to_owned(),
            text: message,
            // Codex reports tokens, never a price.
            cost_usd: 0.0,
            usage: std::mem::take(&mut self.usage),
            duration_ms: turn.get("durationMs").and_then(Value::as_u64).unwrap_or(0),
            num_turns: 0,
        }
    }
}

/// A turn's error as a sentence the chat panel recognises (`src/features/chat/errors.ts`).
pub fn failure(error: &Value) -> String {
    let message = text(error, "message").trim();
    let said = |lead: &str| if message.is_empty() { lead.to_owned() } else { format!("{lead} {message}") };
    match error.get("codexErrorInfo").and_then(Value::as_str) {
        Some("unauthorized") => said("Codex is not logged in."),
        Some("usageLimitExceeded" | "sessionBudgetExceeded" | "apiKeySpendLimitExceeded" | "projectSpendLimitExceeded" | "organizationSpendLimitExceeded") => said("Codex usage limit reached."),
        Some("rateLimitExceeded") => said("Codex hit a rate limit."),
        Some("serverOverloaded") => said("Codex's service is overloaded."),
        Some("contextWindowExceeded") => said("This chat no longer fits the model's context window."),
        _ if message.is_empty() => "Codex could not finish the turn.".to_owned(),
        _ => message.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::items::{ItemKind, Reducer};

    fn translator() -> Translator {
        let mut t = Translator::new(PathBuf::from("/work"));
        t.thread_id = "th".into();
        t
    }

    fn feed(t: &mut Translator, r: &mut Reducer, method: &str, params: Value) {
        for ev in t.notification(method, &params) {
            r.apply(&ev);
        }
    }

    fn item(t: &mut Translator, r: &mut Reducer, method: &str, item: Value) {
        feed(t, r, method, json!({"threadId": "th", "turnId": "tu", "item": item}));
    }

    #[test]
    fn the_shell_wrapper_is_not_part_of_the_command() {
        for (given, wanted) in [
            ("/bin/zsh -lc ls", "ls"),
            ("/bin/zsh -lc 'ls -a'", "ls -a"),
            (r#"/bin/bash -lc "echo \"hi\" \$HOME""#, r#"echo "hi" $HOME"#),
            (r#"/bin/zsh -lc 'echo '\''a b'\'''"#, "echo 'a b'"),
            ("/bin/sh -c 'cat a; rm b'", "cat a; rm b"),
            // Only a system shell named by its full path is a wrapper. A program that merely has
            // a shell's name (in the project, somewhere on PATH, behind `..`) is what would run,
            // so the whole line is judged and shown (review fixes M8, R1).
            ("sh -c 'ls -a'", "sh -c 'ls -a'"),
            ("bash -lc ls", "bash -lc ls"),
            ("./sh -c ls", "./sh -c ls"),
            ("./bin/zsh -lc ls", "./bin/zsh -lc ls"),
            ("/work/bin/sh -c ls", "/work/bin/sh -c ls"),
            ("/bin/../work/sh -c ls", "/bin/../work/sh -c ls"),
            ("/usr/local/bin/bash -lc ls", "/usr/local/bin/bash -lc ls"),
            ("/BIN/SH -c ls", "/BIN/SH -c ls"),
            ("ls -a", "ls -a"),
            ("/bin/zsh -lc ls extra", "/bin/zsh -lc ls extra"),
            ("/usr/bin/python3 -c 'print(1)'", "/usr/bin/python3 -c 'print(1)'"),
            ("/bin/zsh -lc 'open", "/bin/zsh -lc 'open"),
        ] {
            assert_eq!(unwrap_shell(given), wanted, "{given}");
        }
    }

    #[test]
    fn a_command_run_outside_the_chats_folder_says_where() {
        assert_eq!(bash_input("ls", Some("/work"), Path::new("/work")), json!({"command": "ls"}));
        assert_eq!(bash_input("ls", None, Path::new("/work")), json!({"command": "ls"}));
        assert_eq!(bash_input("/bin/zsh -lc ls", Some("/else where"), Path::new("/work")), json!({"command": "cd '/else where' && ls"}));
    }

    #[test]
    fn a_unified_diff_becomes_the_texts_of_its_hunks() {
        assert_eq!(hunks("@@ -1,2 +1,2 @@\n keep\n-old\n+new\n"), [("keep\nold\n".to_owned(), "keep\nnew\n".to_owned())]);
        assert_eq!(hunks("--- a\n+++ b\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n@@ -5 +5 @@\n-c\n+d\n"), [("a".to_owned(), "b\n".to_owned()), ("c\n".to_owned(), "d\n".to_owned())]);
        assert_eq!(hunks("@@ -1 +1 @@\n-a\n+b\n\nMoved to: /x\n"), [("a\n".to_owned(), "b\n".to_owned())]);
        assert!(hunks("just text").is_empty());
    }

    #[test]
    fn file_changes_are_claudes_file_tools_or_the_command_that_does_it() {
        let rows = file_rows(&json!([
            {"path": "/work/new.md", "kind": {"type": "add"}, "diff": "hi\n"},
            {"path": "/work/a.md", "kind": {"type": "update", "move_path": null}, "diff": "@@ -1 +1 @@\n-a\n+b\n"},
            {"path": "/work/two.md", "kind": {"type": "update"}, "diff": "@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d\n"},
            {"path": "/work/gone's.md", "kind": {"type": "delete"}, "diff": "x"},
            {"path": "/work/a.md", "kind": {"type": "update", "move_path": "/work/b.md"}, "diff": ""},
        ]));
        let names: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
        assert_eq!(names, ["Write", "Edit", "MultiEdit", "Bash", "Bash"]);
        assert_eq!(rows[0].1, json!({"file_path": "/work/new.md", "content": "hi\n"}));
        assert_eq!(rows[1].1, json!({"file_path": "/work/a.md", "old_string": "a\n", "new_string": "b\n"}));
        assert_eq!(rows[3].1["command"], r"rm -- '/work/gone'\''s.md'");
        assert_eq!(rows[4].1["command"], "mv -- /work/a.md /work/b.md");
    }

    #[test]
    fn only_the_amark_server_gets_amarks_prefix() {
        assert_eq!(mcp_name("amark", "browser_click"), "mcp__amark__browser_click");
        assert_eq!(mcp_name("docs", "search"), "mcp__docs__search");
        assert!(!mcp_name("amark__x", "browser_click").starts_with("mcp__amark__"));
    }

    #[test]
    fn text_and_thinking_stream_into_one_item_each() {
        let (mut t, mut r) = (translator(), Reducer::default());
        item(&mut t, &mut r, "item/started", json!({"type": "reasoning", "id": "r1"}));
        let at = |item: &str, delta: &str| json!({"threadId": "th", "turnId": "tu", "itemId": item, "delta": delta});
        feed(&mut t, &mut r, "item/reasoning/summaryTextDelta", at("r1", "Let me "));
        feed(&mut t, &mut r, "item/reasoning/textDelta", at("r1", "raw, not shown beside the summary"));
        feed(&mut t, &mut r, "item/reasoning/summaryTextDelta", at("r1", "look."));
        item(&mut t, &mut r, "item/completed", json!({"type": "reasoning", "id": "r1", "summary": ["Let me look."]}));
        feed(&mut t, &mut r, "item/agentMessage/delta", at("m1", "Hel"));
        feed(&mut t, &mut r, "item/agentMessage/delta", at("m1", "lo"));
        item(&mut t, &mut r, "item/completed", json!({"type": "agentMessage", "id": "m1", "text": "Hello"}));
        // Without deltas the completed item carries the text; empty reasoning shows nothing.
        item(&mut t, &mut r, "item/completed", json!({"type": "agentMessage", "id": "m2", "text": "Bye"}));
        item(&mut t, &mut r, "item/completed", json!({"type": "reasoning", "id": "r2", "summary": [], "content": []}));
        let got: Vec<(ItemKind, &str, bool)> = r.items.iter().map(|i| (i.kind, i.text.as_deref().unwrap(), i.streaming)).collect();
        assert_eq!(got, [(ItemKind::Thinking, "Let me look.", false), (ItemKind::Text, "Hello", false), (ItemKind::Text, "Bye", false)]);
    }

    #[test]
    fn tool_items_are_rows_with_their_results() {
        let (mut t, mut r) = (translator(), Reducer::default());
        let cmd = |status: &str, out: Option<&str>, code: Option<i64>| json!({"type": "commandExecution", "id": "c1", "command": "/bin/zsh -lc 'cat a'", "cwd": "/work", "status": status, "aggregatedOutput": out, "exitCode": code});
        item(&mut t, &mut r, "item/started", cmd("inProgress", None, None));
        assert_eq!((r.items[0].name.as_deref(), r.items[0].input.clone()), (Some("Bash"), Some(json!({"command": "cat a"}))));
        item(&mut t, &mut r, "item/completed", cmd("completed", Some("text"), Some(0)));
        assert_eq!((r.items[0].status.as_deref(), r.items[0].result.as_deref()), (Some("done"), Some("text")));
        // An MCP call of AMark's server, and a failed one.
        let call = |status: &str, extra: Value| {
            let mut v = json!({"type": "mcpToolCall", "id": "m1", "server": "amark", "tool": "read_document", "arguments": {"path": "a.md"}, "status": status});
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            v
        };
        item(&mut t, &mut r, "item/started", call("inProgress", json!({})));
        item(&mut t, &mut r, "item/completed", call("failed", json!({"result": null, "error": {"message": "nope"}})));
        assert_eq!(r.items[1].name.as_deref(), Some("mcp__amark__read_document"));
        assert_eq!((r.items[1].status.as_deref(), r.items[1].result.as_deref()), (Some("error"), Some("nope")));
        // A web search is a row once its words are known.
        item(&mut t, &mut r, "item/started", json!({"type": "webSearch", "id": "w1", "query": ""}));
        assert_eq!(r.items.len(), 2);
        item(&mut t, &mut r, "item/completed", json!({"type": "webSearch", "id": "w1", "query": "amark", "action": {"type": "search"}}));
        assert_eq!((r.items[2].name.as_deref(), r.items[2].status.as_deref()), (Some("WebSearch"), Some("done")));
        // What AMark refused says what AMark said.
        item(&mut t, &mut r, "item/started", json!({"type": "fileChange", "id": "f1", "status": "inProgress", "changes": [{"path": "/work/a", "kind": {"type": "add"}, "diff": "x"}]}));
        t.declined(&r.items[3].tool_use_id.clone().unwrap(), "no");
        item(&mut t, &mut r, "item/completed", json!({"type": "fileChange", "id": "f1", "status": "declined", "changes": [{"path": "/work/a", "kind": {"type": "add"}, "diff": "x"}]}));
        assert_eq!((r.items[3].status.as_deref(), r.items[3].result.as_deref()), (Some("error"), Some("no")));
    }

    #[test]
    fn a_call_codex_never_reports_the_end_of_does_not_read_as_done() {
        // Codex 0.172: an approved command the sandbox still stops gets no `item/completed`.
        let (mut t, mut r) = (translator(), Reducer::default());
        t.begin_turn();
        let cmd = |id: &str, status: &str| json!({"type": "commandExecution", "id": id, "command": "cat x", "cwd": "/work", "status": status, "aggregatedOutput": "y", "exitCode": 0});
        item(&mut t, &mut r, "item/started", cmd("silent", "inProgress"));
        item(&mut t, &mut r, "item/started", cmd("told", "inProgress"));
        item(&mut t, &mut r, "item/completed", cmd("told", "completed"));
        item(&mut t, &mut r, "item/started", json!({"type": "agentMessage", "id": "m", "text": ""}));
        for ev in t.finish(&json!({"id": "tu", "status": "completed"})) {
            r.apply(&ev);
        }
        assert_eq!((r.items[0].status.as_deref(), r.items[0].result.as_deref()), (Some("error"), Some(UNREPORTED)));
        assert_eq!((r.items[1].status.as_deref(), r.items[1].result.as_deref()), (Some("done"), Some("y")));
        // A stopped turn: its rows are marked interrupted by the chat itself.
        t.begin_turn();
        item(&mut t, &mut r, "item/started", cmd("cut", "inProgress"));
        let out = t.finish(&json!({"status": "interrupted"}));
        assert!(matches!(out.as_slice(), [Parsed::Result { .. }]), "{out:?}");
    }

    #[test]
    fn a_turn_ends_with_its_tokens_and_no_price() {
        let mut t = translator();
        t.begin_turn();
        let report = |total: u64| json!({"threadId": "th", "turnId": "tu", "tokenUsage": {"total": {"totalTokens": total}, "last": {"inputTokens": 100, "cachedInputTokens": 60, "outputTokens": 7, "reasoningOutputTokens": 3, "totalTokens": 107}}});
        t.notification("thread/tokenUsage/updated", &report(107));
        t.notification("thread/tokenUsage/updated", &report(107));
        t.notification("thread/tokenUsage/updated", &report(214));
        let Parsed::Result { is_error, usage, cost_usd, duration_ms, session_id, .. } = t.result(&json!({"id": "tu", "status": "completed", "durationMs": 12})) else { panic!() };
        assert!(!is_error && cost_usd == 0.0 && duration_ms == 12);
        assert_eq!(usage, Usage { input_tokens: 80, output_tokens: 14, cache_read_tokens: 120, cache_creation_tokens: 0 });
        assert_eq!(session_id.as_deref(), Some("th"));
        let Parsed::Result { is_error, text, .. } = t.result(&json!({"status": "failed", "error": {"message": "401", "codexErrorInfo": "unauthorized"}})) else { panic!() };
        assert!(is_error && text.starts_with("Codex is not logged in."), "{text}");
        let Parsed::Result { is_error, subtype, .. } = t.result(&json!({"status": "interrupted"})) else { panic!() };
        assert!(is_error && subtype == "interrupted");
    }
}
