//! Display items of a chat session and the reducer that folds parsed stream events into them.
//!
//! The frontend renders `Item`s as they are (message bubbles, thinking, tool rows, approval cards)
//! and the same items are persisted in `agent_messages`.

use super::approvals::canonical_json;
use super::cards::Card;
use super::parser::{AssistantBlock, BlockKind, Parsed, ToolResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    User,
    Text,
    Thinking,
    Tool,
    Approval,
    Error,
    Notice,
}

/// An image sent with a user message. The bytes live in `agent_images` (see `store`).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub id: String,
    pub mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub bytes: u64,
}

/// A standing permission an item is about.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct UsedPermission {
    pub id: String,
    pub label: String,
    /// The user took it back.
    #[serde(default)]
    pub withdrawn: bool,
}

/// Something known about a call before its row is complete in the stream.
#[derive(Debug, Clone)]
enum Note {
    /// This approval card is about the call.
    Card(String),
    /// An earlier permission let the call run.
    Allowed(UsedPermission),
}

/// Text attached to a user message next to what they typed (the editor selection).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct Attachment {
    pub label: String,
    pub text: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: i64,
    pub kind: ItemKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    /// Tool: running | done | error | interrupted. Approval: pending | allowed | session | denied |
    /// cancelled | expired | blocked (by the agent edit policy). Notice: stopped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    /// Approvals: what the card says (older rows have none: the facts are in `input`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<Card>,
    /// Approvals: when a card still waiting expires (milliseconds since the epoch).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    /// Approvals: the permission the answer recorded. Tools: the earlier permission that let this
    /// call run without a card, with its words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<UsedPermission>,
    #[serde(default)]
    pub streaming: bool,
    /// User messages only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Attachment>,
}

impl Item {
    fn new(id: i64, kind: ItemKind) -> Self {
        Item {
            id,
            kind,
            text: None,
            tool_use_id: None,
            name: None,
            input: None,
            result: None,
            is_error: None,
            status: None,
            approval_id: None,
            card: None,
            expires_at: None,
            permission: None,
            streaming: false,
            images: Vec::new(),
            attachments: Vec::new(),
        }
    }
}

/// Items read back from the database belong to turns that are over (the process that ran them is
/// gone): nothing is streaming or running any more, and an approval still "pending" can never be
/// answered. Without this, a card left open when the app quit would keep its buttons forever.
fn settle(items: &mut [Item]) {
    for it in items {
        it.streaming = false;
        match (it.kind, it.status.as_deref()) {
            (ItemKind::Tool, Some("running")) => it.status = Some("interrupted".into()),
            (ItemKind::Approval, Some("pending")) => it.status = Some("cancelled".into()),
            _ => {}
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
// Short-lived values; boxing the item would only add noise.
#[allow(clippy::large_enum_variant)]
pub enum Change {
    /// The item was created or replaced. Persist it unless it is still streaming.
    Upsert(Item),
    /// Text was appended to a streaming item (not persisted until the block stops).
    Delta { item_id: i64, text: String },
}

#[derive(Debug)]
pub struct Reducer {
    pub items: Vec<Item>,
    next_id: i64,
    blocks: HashMap<(String, u64), i64>,
    streamed: HashSet<String>,
    tools: HashMap<String, i64>,
    /// Notes for calls (tool name, canonical input) whose row has not arrived yet.
    notes: Vec<(String, String, Note)>,
}

impl Default for Reducer {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl Reducer {
    pub fn new(mut items: Vec<Item>) -> Self {
        settle(&mut items);
        let next_id = items.iter().map(|i| i.id).max().unwrap_or(0) + 1;
        let tools = items
            .iter()
            .filter(|i| i.kind == ItemKind::Tool)
            .filter_map(|i| i.tool_use_id.clone().map(|t| (t, i.id)))
            .collect();
        Reducer { items, next_id, blocks: HashMap::new(), streamed: HashSet::new(), tools, notes: Vec::new() }
    }

    fn push(&mut self, kind: ItemKind) -> usize {
        let id = self.next_id;
        self.next_id += 1;
        self.items.push(Item::new(id, kind));
        self.items.len() - 1
    }

    fn pos(&self, id: i64) -> Option<usize> {
        self.items.iter().position(|i| i.id == id)
    }

    #[cfg(test)]
    pub fn add_user(&mut self, text: &str) -> Vec<Change> {
        self.add_user_message(text, Vec::new(), Vec::new())
    }

    pub fn add_user_message(&mut self, text: &str, images: Vec<ImageRef>, attachments: Vec<Attachment>) -> Vec<Change> {
        let at = self.push(ItemKind::User);
        let it = &mut self.items[at];
        it.text = Some(text.to_owned());
        it.images = images;
        it.attachments = attachments;
        vec![Change::Upsert(it.clone())]
    }

    /// The message a retry sends again.
    pub fn last_user(&self) -> Option<&Item> {
        self.items.iter().rev().find(|i| i.kind == ItemKind::User)
    }

    /// The user stopped the turn.
    pub fn add_stopped(&mut self) -> Vec<Change> {
        let at = self.push(ItemKind::Notice);
        self.items[at].text = Some("Stopped.".to_owned());
        self.items[at].status = Some("stopped".into());
        vec![Change::Upsert(self.items[at].clone())]
    }

    /// A tool call AMark refused by itself (the agent edit policy): shown like an approval card
    /// without buttons, `text` holds the reason the agent got.
    pub fn add_blocked(&mut self, tool_name: &str, tool_use_id: Option<&str>, input: &Value, reason: &str) -> Vec<Change> {
        let at = self.push(ItemKind::Approval);
        let it = &mut self.items[at];
        it.name = Some(tool_name.to_owned());
        it.tool_use_id = tool_use_id.map(str::to_owned);
        it.input = Some(input.clone());
        it.text = Some(reason.to_owned());
        it.status = Some("blocked".into());
        vec![Change::Upsert(it.clone())]
    }

    pub fn add_error(&mut self, text: &str) -> Vec<Change> {
        let at = self.push(ItemKind::Error);
        self.items[at].text = Some(text.to_owned());
        vec![Change::Upsert(self.items[at].clone())]
    }

    pub fn add_notice(&mut self, text: &str) -> Vec<Change> {
        let at = self.push(ItemKind::Notice);
        self.items[at].text = Some(text.to_owned());
        vec![Change::Upsert(self.items[at].clone())]
    }

    pub fn add_approval(&mut self, approval_id: &str, tool_name: &str, tool_use_id: Option<&str>, input: &Value, card: Card, expires_at: Option<i64>) -> Vec<Change> {
        let at = self.push(ItemKind::Approval);
        let it = &mut self.items[at];
        it.expires_at = expires_at;
        it.approval_id = Some(approval_id.to_owned());
        it.name = Some(tool_name.to_owned());
        it.tool_use_id = tool_use_id.map(str::to_owned);
        it.input = Some(input.clone());
        it.card = Some(card);
        it.status = Some("pending".into());
        let mut out = vec![Change::Upsert(it.clone())];
        if tool_use_id.is_none() {
            out.extend(self.note(tool_name, input, Note::Card(approval_id.to_owned())));
        }
        out
    }

    /// `permission`: the one the answer recorded.
    pub fn resolve_approval(&mut self, approval_id: &str, status: &str, permission: Option<UsedPermission>) -> Vec<Change> {
        let Some(it) = self.items.iter_mut().find(|i| i.approval_id.as_deref() == Some(approval_id)) else {
            return vec![];
        };
        it.status = Some(status.to_owned());
        it.permission = permission;
        vec![Change::Upsert(it.clone())]
    }

    /// An earlier permission let a call run: mark its row (`tool_use_id`, else the running call of
    /// this name and input).
    pub fn mark_allowed(&mut self, tool_use_id: Option<&str>, tool_name: &str, input: &Value, permission: UsedPermission) -> Vec<Change> {
        match tool_use_id.and_then(|t| self.tools.get(t)).and_then(|&i| self.pos(i)) {
            Some(at) => {
                self.items[at].permission = Some(permission);
                vec![Change::Upsert(self.items[at].clone())]
            }
            None => self.note(tool_name, input, Note::Allowed(permission)),
        }
    }

    /// The user took a permission back: items that speak of it say so.
    pub fn withdraw(&mut self, permission_id: &str) -> Vec<Change> {
        let mut out = vec![];
        for it in self.items.iter_mut() {
            if let Some(p) = it.permission.as_mut().filter(|p| p.id == permission_id && !p.withdrawn) {
                p.withdrawn = true;
                out.push(Change::Upsert(it.clone()));
            }
        }
        out
    }

    /// The running row of a call with this name and input that `note` does not already speak of.
    fn running_call(&self, tool_name: &str, canon: &str, note: &Note) -> Option<usize> {
        self.items.iter().rposition(|i| {
            i.kind == ItemKind::Tool
                && i.status.as_deref() == Some("running")
                && i.name.as_deref() == Some(tool_name)
                && i.input.as_ref().is_some_and(|v| canonical_json(v) == canon)
                && !matches!(note, Note::Allowed(_) if i.permission.is_some())
        })
    }

    fn apply_note(&mut self, at: usize, note: Note) -> Option<Change> {
        match note {
            Note::Allowed(p) => {
                self.items[at].permission = Some(p);
                Some(Change::Upsert(self.items[at].clone()))
            }
            Note::Card(approval_id) => {
                let id = self.items[at].tool_use_id.clone()?;
                let card = self.items.iter_mut().find(|i| i.approval_id.as_deref() == Some(&approval_id))?;
                card.tool_use_id = Some(id);
                Some(Change::Upsert(card.clone()))
            }
        }
    }

    fn note(&mut self, tool_name: &str, input: &Value, note: Note) -> Vec<Change> {
        let canon = canonical_json(input);
        match self.running_call(tool_name, &canon, &note) {
            Some(at) => self.apply_note(at, note).into_iter().collect(),
            None => {
                self.notes.push((tool_name.to_owned(), canon, note));
                vec![]
            }
        }
    }

    /// The input of the row at `at` is known now: what waited for it.
    fn take_notes(&mut self, at: usize) -> Vec<Change> {
        let it = &self.items[at];
        let (Some(name), Some(input)) = (it.name.clone(), it.input.as_ref()) else { return vec![] };
        let canon = canonical_json(input);
        let mut mine = Vec::new();
        self.notes.retain(|(n, c, note)| {
            let hit = *n == name && *c == canon;
            if hit {
                mine.push(note.clone());
            }
            !hit
        });
        mine.into_iter().filter_map(|note| self.apply_note(at, note)).collect()
    }

    /// Approvals still waiting when a process dies or is interrupted can never be answered.
    pub fn cancel_pending_approvals(&mut self) -> Vec<Change> {
        let mut out = vec![];
        for it in self.items.iter_mut().filter(|i| i.kind == ItemKind::Approval && i.status.as_deref() == Some("pending")) {
            it.status = Some("cancelled".into());
            out.push(Change::Upsert(it.clone()));
        }
        out
    }

    /// The turn is over (result, interrupt or process exit): nothing is streaming or running any more.
    pub fn finish_turn(&mut self, interrupted: bool) -> Vec<Change> {
        let mut out = vec![];
        for it in self.items.iter_mut() {
            let mut changed = false;
            if it.streaming {
                it.streaming = false;
                changed = true;
            }
            if it.kind == ItemKind::Tool && it.status.as_deref() == Some("running") {
                it.status = Some(if interrupted { "interrupted" } else { "done" }.into());
                if !interrupted && it.result.is_none() {
                    it.result = it.name.as_deref().and_then(|n| result_line(n, it.input.as_ref()));
                }
                changed = true;
            }
            if changed {
                out.push(Change::Upsert(it.clone()));
            }
        }
        self.blocks.clear();
        self.streamed.clear();
        self.notes.clear();
        out.extend(self.cancel_pending_approvals());
        out
    }

    pub fn apply(&mut self, ev: &Parsed) -> Vec<Change> {
        match ev {
            Parsed::BlockStart { message_id, index, kind } => {
                self.streamed.insert(message_id.clone());
                let at = match kind {
                    BlockKind::Text => self.push(ItemKind::Text),
                    BlockKind::Thinking => self.push(ItemKind::Thinking),
                    BlockKind::ToolUse { id, name } => {
                        if let Some(&existing) = self.tools.get(id) {
                            self.blocks.insert((message_id.clone(), *index), existing);
                            return vec![];
                        }
                        let at = self.push(ItemKind::Tool);
                        let it = &mut self.items[at];
                        it.tool_use_id = Some(id.clone());
                        it.name = Some(name.clone());
                        it.status = Some("running".into());
                        self.tools.insert(id.clone(), it.id);
                        at
                    }
                };
                let it = &mut self.items[at];
                if matches!(kind, BlockKind::Text | BlockKind::Thinking) {
                    it.text = Some(String::new());
                    it.streaming = true;
                }
                self.blocks.insert((message_id.clone(), *index), it.id);
                vec![Change::Upsert(it.clone())]
            }
            Parsed::TextDelta { message_id, index, text } | Parsed::ThinkingDelta { message_id, index, text } => {
                let Some(&id) = self.blocks.get(&(message_id.clone(), *index)) else { return vec![] };
                let Some(at) = self.pos(id) else { return vec![] };
                self.items[at].text.get_or_insert_with(String::new).push_str(text);
                vec![Change::Delta { item_id: id, text: text.clone() }]
            }
            Parsed::BlockStop { message_id, index } => {
                let Some(&id) = self.blocks.get(&(message_id.clone(), *index)) else { return vec![] };
                let Some(at) = self.pos(id) else { return vec![] };
                let it = &mut self.items[at];
                if it.kind == ItemKind::Tool || !it.streaming {
                    return vec![];
                }
                it.streaming = false;
                vec![Change::Upsert(it.clone())]
            }
            Parsed::Assistant { message_id, blocks } => {
                let mut out = vec![];
                let streamed = self.streamed.contains(message_id);
                for b in blocks {
                    match b {
                        AssistantBlock::ToolUse { id, name, input } => {
                            let at = match self.tools.get(id).and_then(|&i| self.pos(i)) {
                                Some(at) => at,
                                None => {
                                    let at = self.push(ItemKind::Tool);
                                    self.items[at].tool_use_id = Some(id.clone());
                                    self.items[at].name = Some(name.clone());
                                    self.items[at].status = Some("running".into());
                                    self.tools.insert(id.clone(), self.items[at].id);
                                    at
                                }
                            };
                            self.items[at].input = Some(input.clone());
                            out.push(Change::Upsert(self.items[at].clone()));
                            out.extend(self.take_notes(at));
                        }
                        AssistantBlock::Text(t) if !streamed && !t.is_empty() => {
                            let at = self.push(ItemKind::Text);
                            self.items[at].text = Some(t.clone());
                            out.push(Change::Upsert(self.items[at].clone()));
                        }
                        AssistantBlock::Thinking(t) if !streamed && !t.is_empty() => {
                            let at = self.push(ItemKind::Thinking);
                            self.items[at].text = Some(t.clone());
                            out.push(Change::Upsert(self.items[at].clone()));
                        }
                        _ => {}
                    }
                }
                out
            }
            Parsed::ToolResults(results) => results.iter().filter_map(|r| self.tool_result(r)).collect(),
            Parsed::Result { is_error, text, subtype, .. } => {
                let mut out = self.finish_turn(false);
                if *is_error {
                    let msg = if text.is_empty() { format!("The agent stopped with an error ({subtype}).") } else { text.clone() };
                    out.extend(self.add_error(&msg));
                }
                out
            }
            _ => vec![],
        }
    }

    fn tool_result(&mut self, r: &ToolResult) -> Option<Change> {
        let id = *self.tools.get(&r.tool_use_id)?;
        let at = self.pos(id)?;
        let it = &mut self.items[at];
        let own = (!r.is_error).then(|| it.name.as_deref().and_then(|n| result_line(n, it.input.as_ref()))).flatten();
        it.result = Some(own.unwrap_or_else(|| r.content.clone()));
        it.is_error = Some(r.is_error);
        it.status = Some(if r.is_error { "error" } else { "done" }.into());
        Some(Change::Upsert(it.clone()))
    }
}

/// What the row of a finished call of an agent's own file or web tool says it did, in AMark's
/// words. Each agent reports these differently or not at all (Claude Code a sentence or the file's
/// lines, Codex nothing for an applied change, Gemini nothing for a read, a write or a search), so
/// the same action reads the same with every agent. The model is told what its agent tells it;
/// only the row changes. `None`: the row shows what the agent reported (commands show their
/// output, AMark's tools their result, an error its reason).
pub fn result_line(name: &str, input: Option<&Value>) -> Option<String> {
    let field = |k: &str| input.and_then(|i| i.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty());
    let path = || field("file_path").or_else(|| field("path"));
    let about = |done: &str, what: Option<&str>, otherwise: &str| Some(format!("{done} {}.", what.unwrap_or(otherwise)));
    match name {
        "Read" => about("Read", path(), "the file"),
        "Write" => about("Wrote", path(), "the file"),
        "Edit" | "MultiEdit" => about("Edited", path(), "the file"),
        "Grep" => about("Searched files for", field("pattern").map(|p| format!("\u{201c}{p}\u{201d}")).as_deref(), "text"),
        "Glob" => about("Looked for files matching", field("pattern"), "a pattern"),
        "WebSearch" => about("Searched the web for", field("query").map(|q| format!("\u{201c}{q}\u{201d}")).as_deref(), "something"),
        "WebFetch" => about("Fetched", field("url"), "a page"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::parser::parse_line;

    #[test]
    fn a_finished_file_or_web_call_reads_the_same_whatever_the_agent_reported() {
        let row = |name: &str, input: Value, content: &str, is_error: bool| {
            let mut r = Reducer::default();
            r.apply(&Parsed::Assistant { message_id: "m".into(), blocks: vec![AssistantBlock::ToolUse { id: "t".into(), name: name.into(), input }] });
            r.apply(&Parsed::ToolResults(vec![ToolResult { tool_use_id: "t".into(), content: content.into(), is_error }]));
            r.items[0].result.clone().unwrap()
        };
        let file = serde_json::json!({"file_path": "/w/notes.md", "content": "x"});
        // Claude Code's sentence, Codex's nothing, Gemini's nothing: one line.
        for said in ["File created successfully at: /w/notes.md", "", "ok"] {
            assert_eq!(row("Write", file.clone(), said, false), "Wrote /w/notes.md.");
        }
        assert_eq!(row("Read", file.clone(), "     1\tthe notes", false), "Read /w/notes.md.");
        assert_eq!(row("Edit", file.clone(), "The file /w/notes.md has been updated.", false), "Edited /w/notes.md.");
        assert_eq!(row("WebSearch", serde_json::json!({"query": "amark"}), "Web search results ...", false), "Searched the web for \u{201c}amark\u{201d}.");
        assert_eq!(row("WebFetch", serde_json::json!({"url": "https://a.test/x"}), "", false), "Fetched https://a.test/x.");
        // What went wrong is the agent's (or AMark's) own words; commands and AMark's tools keep theirs.
        assert_eq!(row("Write", file.clone(), "denied: use propose_edit", true), "denied: use propose_edit");
        assert_eq!(row("Bash", serde_json::json!({"command": "ls"}), "notes.md", false), "notes.md");
        assert_eq!(row("mcp__amark__read_document", file, "hello", false), "hello");
        // A call whose end the agent never reported, in a turn that ended normally.
        let mut r = Reducer::default();
        r.apply(&Parsed::Assistant { message_id: "m".into(), blocks: vec![AssistantBlock::ToolUse { id: "t".into(), name: "Read".into(), input: serde_json::json!({"file_path": "/w/a.md"}) }] });
        r.finish_turn(false);
        assert_eq!(r.items[0].result.as_deref(), Some("Read /w/a.md."));
    }

    fn feed(r: &mut Reducer, lines: &[&str]) -> Vec<Change> {
        lines.iter().filter_map(|l| parse_line(l)).flat_map(|p| r.apply(&p)).collect()
    }

    const START_TEXT: &str = r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},"api_message_id":"m1"}"#;
    const DELTA_A: &str = r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}},"api_message_id":"m1"}"#;
    const DELTA_B: &str = r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}},"api_message_id":"m1"}"#;
    const STOP: &str = r#"{"type":"stream_event","event":{"type":"content_block_stop","index":0},"api_message_id":"m1"}"#;
    const ASSISTANT_TEXT: &str = r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hello"}]}}"#;

    #[test]
    fn streams_text_into_one_item() {
        let mut r = Reducer::default();
        let ch = feed(&mut r, &[START_TEXT, DELTA_A, DELTA_B, ASSISTANT_TEXT, STOP]);
        assert_eq!(r.items.len(), 1, "the complete assistant message must not duplicate a streamed block");
        assert_eq!(r.items[0].text.as_deref(), Some("Hello"));
        assert!(!r.items[0].streaming);
        assert!(matches!(ch.first(), Some(Change::Upsert(i)) if i.streaming));
        assert!(matches!(ch.last(), Some(Change::Upsert(i)) if !i.streaming));
        assert_eq!(ch.iter().filter(|c| matches!(c, Change::Delta { .. })).count(), 2);
    }

    #[test]
    fn assistant_message_without_streaming_creates_items() {
        let mut r = Reducer::default();
        feed(&mut r, &[ASSISTANT_TEXT]);
        assert_eq!(r.items.len(), 1);
        assert_eq!(r.items[0].text.as_deref(), Some("Hello"));
    }

    #[test]
    fn tool_lifecycle() {
        let mut r = Reducer::default();
        feed(
            &mut r,
            &[
                r#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu1","name":"mcp__amark__read_document","input":{}}},"api_message_id":"m2"}"#,
                r#"{"type":"assistant","message":{"id":"m2","content":[{"type":"tool_use","id":"tu1","name":"mcp__amark__read_document","input":{"path":"a.md"}}]}}"#,
            ],
        );
        assert_eq!(r.items.len(), 1);
        assert_eq!(r.items[0].status.as_deref(), Some("running"));
        assert_eq!(r.items[0].input, Some(serde_json::json!({"path":"a.md"})));
        feed(&mut r, &[r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":"text","is_error":false}]}}"#]);
        assert_eq!(r.items[0].status.as_deref(), Some("done"));
        assert_eq!(r.items[0].result.as_deref(), Some("text"));
    }

    #[test]
    fn tool_error_result() {
        let mut r = Reducer::default();
        feed(
            &mut r,
            &[
                r#"{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Bash","input":{}}]}}"#,
                r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"denied","is_error":true}]}}"#,
            ],
        );
        assert_eq!(r.items[0].status.as_deref(), Some("error"));
        assert_eq!(r.items[0].is_error, Some(true));
    }

    #[test]
    fn interrupt_marks_running_tools_and_expires_approvals() {
        let mut r = Reducer::default();
        feed(&mut r, &[r#"{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Bash","input":{}}]}}"#]);
        r.add_approval("ap1", "Bash", Some("t"), &serde_json::json!({"command":"ls"}), Card::default(), None);
        let ch = r.finish_turn(true);
        assert_eq!(r.items[0].status.as_deref(), Some("interrupted"));
        assert_eq!(r.items[1].status.as_deref(), Some("cancelled"));
        assert!(ch.len() >= 2);
    }

    #[test]
    fn a_stopped_turn_stays_stopped_when_its_result_arrives() {
        let mut r = Reducer::default();
        feed(&mut r, &[r#"{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Bash","input":{}}]}}"#]);
        r.finish_turn(true);
        feed(&mut r, &[r#"{"type":"result","subtype":"success","is_error":false}"#]);
        assert_eq!(r.items[0].status.as_deref(), Some("interrupted"));
    }

    #[test]
    fn error_result_adds_error_item() {
        let mut r = Reducer::default();
        feed(&mut r, &[r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}"#]);
        assert_eq!(r.items.last().unwrap().kind, ItemKind::Error);
        assert_eq!(r.items.last().unwrap().text.as_deref(), Some("boom"));
    }

    #[test]
    fn resolve_approval_updates_item() {
        let mut r = Reducer::default();
        r.add_approval("a1", "Bash", Some("t"), &serde_json::json!({}), Card::default(), None);
        let ch = r.resolve_approval("a1", "allowed", None);
        assert_eq!(ch.len(), 1);
        assert_eq!(r.items[0].status.as_deref(), Some("allowed"));
        assert!(r.resolve_approval("zzz", "allowed", None).is_empty());
    }

    const CALL: &str = r#"{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"mcp__amark__browser_snapshot","input":{"tab":1,"max_chars":9}}]}}"#;

    #[test]
    fn a_card_and_a_permission_find_the_row_of_their_call() {
        let name = "mcp__amark__browser_snapshot";
        let input = serde_json::json!({"max_chars": 9, "tab": 1});
        let used = UsedPermission { id: "p1".into(), label: "read".into(), withdrawn: false };
        // The row first.
        let mut r = Reducer::default();
        feed(&mut r, &[CALL]);
        r.add_approval("a1", name, None, &input, Card::default(), None);
        assert_eq!(r.items[1].tool_use_id.as_deref(), Some("t"));
        r.mark_allowed(None, name, &input, used.clone());
        assert_eq!(r.items[0].permission.as_ref(), Some(&used));
        // The server was faster than the reading of the stream.
        let mut r = Reducer::default();
        r.add_approval("a1", name, None, &input, Card::default(), None);
        r.mark_allowed(None, name, &input, used.clone());
        feed(&mut r, &[CALL]);
        let tool = r.items.iter().find(|i| i.kind == ItemKind::Tool).unwrap();
        assert_eq!(tool.permission.as_ref(), Some(&used));
        assert_eq!(r.items[0].tool_use_id.as_deref(), Some("t"));
        // Withdrawn: both say so.
        r.resolve_approval("a1", "session", Some(used.clone()));
        assert_eq!(r.withdraw("p1").len(), 2);
        assert!(r.items.iter().filter_map(|i| i.permission.as_ref()).all(|p| p.withdrawn));
        assert!(r.withdraw("p1").is_empty());
        // A call of another input is not the same call.
        let mut r = Reducer::default();
        feed(&mut r, &[CALL]);
        r.mark_allowed(None, name, &serde_json::json!({"tab": 2}), used);
        assert!(r.items[0].permission.is_none());
    }

    #[test]
    fn reload_settles_what_the_old_process_left_open() {
        let mut r = Reducer::default();
        feed(&mut r, &[START_TEXT, DELTA_A, r#"{"type":"assistant","message":{"id":"m","content":[{"type":"tool_use","id":"t","name":"Bash","input":{}}]}}"#]);
        r.add_approval("ap1", "Bash", Some("t"), &serde_json::json!({}), Card::default(), None);
        let r2 = Reducer::new(r.items.clone());
        assert!(r2.items.iter().all(|i| !i.streaming));
        assert_eq!(r2.items.iter().find(|i| i.kind == ItemKind::Tool).unwrap().status.as_deref(), Some("interrupted"));
        assert_eq!(r2.items.iter().find(|i| i.kind == ItemKind::Approval).unwrap().status.as_deref(), Some("cancelled"));
    }

    #[test]
    fn user_messages_keep_images_and_attachments_and_old_rows_still_load() {
        let mut r = Reducer::default();
        let img = ImageRef { id: "i1".into(), mime: "image/png".into(), name: None, bytes: 3 };
        r.add_user_message("look", vec![img.clone()], vec![Attachment { label: "a.md".into(), text: "x".into() }]);
        r.add_stopped();
        r.add_user("second");
        let json = serde_json::to_string(&r.items[0]).unwrap();
        let back: Item = serde_json::from_str(&json).unwrap();
        assert_eq!(back.images, vec![img]);
        assert_eq!(back.attachments[0].label, "a.md");
        assert_eq!(r.last_user().unwrap().text.as_deref(), Some("second"));
        assert_eq!(r.items[1].status.as_deref(), Some("stopped"));
        // rows written before these fields existed
        let old: Item = serde_json::from_str(r#"{"id":1,"kind":"user","text":"hi"}"#).unwrap();
        assert!(old.images.is_empty() && old.attachments.is_empty());
    }

    #[test]
    fn blocked_cards_are_not_pending() {
        let mut r = Reducer::default();
        r.add_blocked("Write", Some("t"), &serde_json::json!({"file_path":"CLAUDE.md"}), "protected");
        assert!(r.cancel_pending_approvals().is_empty());
        assert_eq!(r.items[0].status.as_deref(), Some("blocked"));
        assert!(r.items[0].approval_id.is_none());
    }

    #[test]
    fn ids_continue_after_reload() {
        let mut r = Reducer::default();
        r.add_user("a");
        let saved = r.items.clone();
        let mut r2 = Reducer::new(saved);
        r2.add_user("b");
        assert_eq!(r2.items.last().unwrap().id, 2);
    }
}
