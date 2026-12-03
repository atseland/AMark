//! A tool call as ACP reports it (`tool_call`, `tool_call_update`, the `toolCall` of a permission
//! request) and what it is in AMark's vocabulary (the names and inputs Claude Code uses, see
//! `provider`), so that rows, cards and the edit policy read it as any other.

use crate::agent::provider::codex::events::quote;
use serde_json::{json, Map, Value};

/// What is known of one call; later reports change only the fields they carry.
#[derive(Debug, Clone, Default)]
pub struct ToolCall {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub name: Option<String>,
    pub raw_input: Option<Value>,
    pub raw_output: Option<Value>,
    pub content: Vec<Value>,
    pub locations: Vec<String>,
    pub meta: Value,
}

/// A change of a file the call shows.
pub struct Diff<'a> {
    pub path: &'a str,
    /// `None` or empty: a new file.
    pub old: Option<&'a str>,
    pub new: &'a str,
}

pub fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

impl ToolCall {
    pub fn merge(&mut self, update: &Value) {
        let text = |k: &str| update.get(k).and_then(Value::as_str).map(str::to_owned);
        if let Some(v) = text("toolCallId") {
            self.id = v;
        }
        if let Some(v) = text("title") {
            self.title = v;
        }
        if let Some(v) = text("kind") {
            self.kind = v;
        }
        if let Some(v) = text("status") {
            self.status = v;
        }
        if let Some(v) = text("name") {
            self.name = Some(v);
        }
        if let Some(v) = update.get("rawInput").filter(|v| !v.is_null()) {
            self.raw_input = Some(v.clone());
        }
        if let Some(v) = update.get("rawOutput").filter(|v| !v.is_null()) {
            self.raw_output = Some(v.clone());
        }
        // An empty list says there is nothing to show any more (a command with no output).
        if let Some(a) = update.get("content").and_then(Value::as_array) {
            self.content = a.clone();
        }
        if let Some(a) = update.get("locations").and_then(Value::as_array).filter(|a| !a.is_empty()) {
            self.locations = a.iter().filter_map(|l| l.get("path").and_then(Value::as_str).map(str::to_owned)).collect();
        }
        if let Some(v) = update.get("_meta").filter(|v| !v.is_null()) {
            self.meta = v.clone();
        }
    }

    pub fn ended(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "failed")
    }

    pub fn diff(&self) -> Option<Diff<'_>> {
        self.content.iter().find(|c| str_of(c, "type") == "diff").and_then(|c| {
            Some(Diff { path: c.get("path")?.as_str()?, old: c.get("oldText").and_then(Value::as_str), new: c.get("newText")?.as_str()? })
        })
    }

    /// The text blocks of the call's content.
    pub fn text(&self) -> String {
        self.content
            .iter()
            .filter(|c| str_of(c, "type") == "content")
            .filter_map(|c| {
                let block = c.get("content")?;
                match str_of(block, "type") {
                    "text" => block.get("text").and_then(Value::as_str).map(str::to_owned),
                    "image" => Some("[image]".to_owned()),
                    _ => None,
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// What the row shows as the result.
    pub fn result(&self) -> String {
        let text = self.text();
        if !text.is_empty() {
            return text;
        }
        match &self.raw_output {
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
            None => String::new(),
        }
    }

    pub fn raw(&self, key: &str) -> Option<&str> {
        self.raw_input.as_ref()?.get(key)?.as_str()
    }

    /// The file the call is about.
    pub fn path(&self) -> Option<String> {
        self.locations
            .first()
            .cloned()
            .or_else(|| self.diff().map(|d| d.path.to_owned()))
            .or_else(|| ["file_path", "path", "absolute_path"].iter().find_map(|k| self.raw(k)).map(str::to_owned))
    }

    /// Every file the call names.
    pub fn paths(&self) -> Vec<String> {
        let mut out = self.locations.clone();
        out.extend(self.diff().map(|d| d.path.to_owned()));
        out.extend(["file_path", "path", "absolute_path", "source", "destination", "new_path", "old_path"].iter().filter_map(|k| self.raw(k)).map(str::to_owned));
        out.dedup();
        out
    }
}

pub fn object(pairs: Vec<(&str, Option<String>)>) -> Value {
    Value::Object(pairs.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_owned(), Value::String(v)))).collect::<Map<_, _>>())
}

/// The first web address in `text`.
pub fn first_url(text: &str) -> Option<String> {
    let at = [text.find("https://"), text.find("http://")].into_iter().flatten().min()?;
    let url: String = text[at..].chars().take_while(|c| !c.is_whitespace() && !"\"'<>`".contains(*c)).collect();
    Some(url.trim_end_matches([',', '.', ')', ';', ':']).to_owned())
}

pub fn fetch(url: Option<String>, prompt: Option<String>) -> (String, Value) {
    ("WebFetch".into(), object(vec![("url", url), ("prompt", prompt)]))
}

/// A change of a file: `whole` says the agent replaces the file rather than a part of it, when
/// that is known.
pub fn change(call: &ToolCall, whole: Option<bool>) -> (String, Value) {
    let path = call.path();
    if let Some(content) = call.raw("content") {
        return ("Write".into(), object(vec![("file_path", path), ("content", Some(content.to_owned()))]));
    }
    if let (Some(old), Some(new)) = (call.raw("old_string"), call.raw("new_string")) {
        return ("Edit".into(), object(vec![("file_path", path), ("old_string", Some(old.to_owned())), ("new_string", Some(new.to_owned()))]));
    }
    match call.diff() {
        Some(d) => {
            let new_file = d.old.unwrap_or("").is_empty();
            if whole.unwrap_or(new_file) {
                ("Write".into(), object(vec![("file_path", path), ("content", Some(d.new.to_owned()))]))
            } else {
                ("Edit".into(), object(vec![("file_path", path), ("old_string", Some(d.old.unwrap_or("").to_owned())), ("new_string", Some(d.new.to_owned()))]))
            }
        }
        None => (if whole == Some(true) { "Write" } else { "Edit" }.into(), object(vec![("file_path", path)])),
    }
}

/// The call by its ACP kind alone. `own` is the agent's own name for the tool.
pub fn by_kind(call: &ToolCall, own: Option<&str>) -> (String, Value) {
    let title = Some(call.title.clone()).filter(|t| !t.is_empty());
    match call.kind.as_str() {
        "read" => ("Read".into(), object(vec![("file_path", call.path().or(title))])),
        "edit" => change(call, None),
        // Claude does these with the shell, and Codex's deletes and moves read as the same
        // commands: so here too, when the files are known (the card and the edit policy judge the
        // command as what it is). Without them, a name of its own: Allow / Deny for this one call.
        "delete" => match call.path() {
            Some(p) => ("Bash".into(), json!({"command": format!("rm -- {}", quote(&p))})),
            None => ("Delete".into(), object(vec![("file_path", title)])),
        },
        "move" => match (call.path(), call.locations.get(1).cloned().or_else(|| ["destination", "new_path"].iter().find_map(|k| call.raw(k)).map(str::to_owned))) {
            (Some(from), Some(to)) => ("Bash".into(), json!({"command": format!("mv -- {} {}", quote(&from), quote(&to))})),
            (from, to) => ("Move".into(), object(vec![("file_path", from.or(title)), ("destination", to)])),
        },
        "search" => match (call.raw("pattern"), call.raw("query")) {
            (Some(p), _) => ("Grep".into(), object(vec![("pattern", Some(p.to_owned())), ("path", call.raw("path").map(str::to_owned))])),
            (None, Some(q)) => ("WebSearch".into(), object(vec![("query", Some(q.to_owned()))])),
            (None, None) => ("Grep".into(), object(vec![("pattern", title), ("path", call.path())])),
        },
        // Only a command the agent states as one is a shell command: a title is a description.
        // (Whatever else the input carries stays, so a command asked to run elsewhere or in the
        // background is not taken for a plain one.)
        "execute" => match call.raw("command") {
            Some(_) => ("Bash".into(), call.raw_input.clone().unwrap_or_default()),
            None => ("Execute".into(), call.raw_input.clone().unwrap_or_else(|| json!({"title": call.title}))),
        },
        "fetch" => {
            let url = call.raw("url").map(str::to_owned).or_else(|| first_url(&call.title));
            let prompt = call.raw("prompt").map(str::to_owned).or_else(|| url.is_none().then(|| call.title.clone()));
            fetch(url, prompt)
        }
        _ => {
            let name = own.map(str::to_owned).or(title).unwrap_or_else(|| "tool".into());
            (name, call.raw_input.clone().unwrap_or_else(|| json!({"title": call.title})))
        }
    }
}

/// A name of the agent's own tool must never read as one of AMark's: those are asked about by the
/// MCP server and allowed here without a card.
pub fn not_amarks(name: String) -> String {
    match name.strip_prefix("mcp__amark__") {
        Some(rest) => format!("agent tool {rest}"),
        None => name,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(v: Value) -> ToolCall {
        let mut c = ToolCall::default();
        c.merge(&v);
        c
    }

    #[test]
    fn kinds_become_the_rows_claudes_tools_make() {
        let read = call(json!({"kind": "read", "title": "a.md", "locations": [{"path": "/w/a.md"}]}));
        assert_eq!(by_kind(&read, None), ("Read".into(), json!({"file_path": "/w/a.md"})));
        let new = call(json!({"kind": "edit", "content": [{"type": "diff", "path": "/w/n.md", "oldText": null, "newText": "x"}]}));
        assert_eq!(by_kind(&new, None), ("Write".into(), json!({"file_path": "/w/n.md", "content": "x"})));
        let part = call(json!({"kind": "edit", "content": [{"type": "diff", "path": "/w/n.md", "oldText": "a", "newText": "b"}]}));
        assert_eq!(by_kind(&part, None), ("Edit".into(), json!({"file_path": "/w/n.md", "old_string": "a", "new_string": "b"})));
        assert_eq!(change(&part, Some(true)), ("Write".into(), json!({"file_path": "/w/n.md", "content": "b"})));
        let run = call(json!({"kind": "execute", "title": "List files", "rawInput": {"command": "ls", "description": "List files"}}));
        assert_eq!(by_kind(&run, None), ("Bash".into(), json!({"command": "ls", "description": "List files"})));
        let vague = call(json!({"kind": "execute", "title": "List files"}));
        assert_eq!(by_kind(&vague, None), ("Execute".into(), json!({"title": "List files"})), "a title is not a command");
        let get = call(json!({"kind": "fetch", "title": "Fetch https://example.org/a."}));
        assert_eq!(by_kind(&get, None), ("WebFetch".into(), json!({"url": "https://example.org/a"})));
        let grep = call(json!({"kind": "search", "title": "Search", "rawInput": {"pattern": "x"}}));
        assert_eq!(by_kind(&grep, None), ("Grep".into(), json!({"pattern": "x"})));
        let gone = call(json!({"kind": "delete", "locations": [{"path": "/w/a b.md"}]}));
        assert_eq!(by_kind(&gone, None), ("Bash".into(), json!({"command": "rm -- '/w/a b.md'"})), "as Claude and Codex delete");
        let moved = call(json!({"kind": "move", "locations": [{"path": "/w/a.md"}, {"path": "/w/b.md"}]}));
        assert_eq!(by_kind(&moved, None), ("Bash".into(), json!({"command": "mv -- /w/a.md /w/b.md"})));
        assert_eq!(by_kind(&call(json!({"kind": "delete", "title": "Delete it"})), None).0, "Delete", "no file named: no command made up");
        let other = call(json!({"kind": "other", "title": "Do it"}));
        assert_eq!(by_kind(&other, Some("save_memory")), ("save_memory".into(), json!({"title": "Do it"})));
    }

    #[test]
    fn an_update_changes_only_what_it_carries() {
        let mut c = call(json!({"toolCallId": "1", "title": "t", "kind": "edit", "status": "pending", "locations": [{"path": "/a"}]}));
        c.merge(&json!({"toolCallId": "1", "status": "completed", "content": [], "locations": []}));
        assert!(c.ended());
        assert_eq!((c.title.as_str(), c.kind.as_str(), c.path().as_deref()), ("t", "edit", Some("/a")));
        c.merge(&json!({"content": [{"type": "content", "content": {"type": "text", "text": "done"}}]}));
        c.merge(&json!({"status": "completed"}));
        assert_eq!(c.result(), "done");
        c.merge(&json!({"content": []}));
        assert_eq!(c.result(), "");
    }

    #[test]
    fn no_tool_of_the_agent_passes_for_amarks() {
        assert_eq!(not_amarks("mcp__amark__git_commit".into()), "agent tool git_commit");
        assert_eq!(not_amarks("mcp__other__x".into()), "mcp__other__x");
    }
}
