//! What `codex app-server` asks AMark, and what is to be done about it. The decision is AMark's:
//! each call an approval request is about goes through `SessionLink::approve` (edit policy,
//! read-only shell tier, standing permissions, card), and the answer to Codex is only ever
//! `accept`, `decline` or `cancel`: never `acceptForSession` or a rule amendment, so that Codex
//! remembers nothing AMark did not. A request AMark has no card for is declined with a sentence.
//! Pure: planning only, no process, no waiting.

use super::events::{bash_input, mcp_name, Row, Translator};
use crate::agent::guard_check;
use crate::agent::parser::Parsed;
use crate::private_data::Boundary;
use serde_json::{json, Value};

pub const CLOSED: &str = "AMark keeps this closed to agents: it is inside AMark's own data, or the settings and sign-in of Claude Code, Codex or Gemini CLI. The change was not made.";
pub const MORE_ACCESS: &str = "AMark declined this: Codex asked for more access than its read-only sandbox gives (more files or the network), and AMark has no card that could say what that would allow. Ask for the single command or file change instead.";
const MORE_FOR_COMMAND: &str = "AMark declined this: the command asked for extra sandbox permissions that AMark cannot put on a card. Run the plain command and ask for approval of that.";
const NO_FILES: &str = "AMark could not see which files this change is about, so it was not allowed.";
const NO_COMMAND: &str = "AMark could not see which command this is about, so it was not allowed.";
const ELICITATION: &str = "AMark declined this: an MCP server asked the user a question, and AMark's chat cannot show such a form. Ask the user in plain text instead.";

/// One call to ask AMark about.
#[derive(Debug, Clone, PartialEq)]
pub struct Call {
    /// The row it belongs to.
    pub row: String,
    pub tool: String,
    pub input: Value,
}

#[derive(Debug, PartialEq)]
pub enum Plan {
    /// Ask about each call in turn; the request is accepted only when all are allowed.
    Ask { rows: Vec<Parsed>, calls: Vec<Call> },
    /// Answered at once. `note`: what the model should be told.
    Settled { rows: Vec<Parsed>, result: Value, note: Option<String> },
    /// A request AMark does not serve.
    Unsupported { message: &'static str },
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn present<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key).filter(|x| !x.is_null())
}

fn decision(word: &str) -> Value {
    json!({"decision": word})
}

/// A row that only says what AMark declined.
fn refusal(t: &mut Translator, id: String, name: &str, input: Value, message: &str, result: Value) -> Plan {
    let row = Row { id, name: name.to_owned(), input };
    let mut rows: Vec<Parsed> = t.announce(&row).into_iter().collect();
    t.declined(&row.id, message);
    rows.push(row.result(message, true));
    t.ended(&row.id);
    Plan::Settled { rows, result, note: Some(message.to_owned()) }
}

pub fn plan(t: &mut Translator, closed: &Boundary, method: &str, p: &Value) -> Plan {
    let (turn, item) = (text(p, "turnId"), text(p, "itemId"));
    let id = format!("{turn}:{item}");
    match method {
        "item/commandExecution/requestApproval" => command(t, id, p),
        "item/fileChange/requestApproval" => file_change(t, closed, id, p),
        "item/permissions/requestApproval" => {
            let input = json!({"reason": p.get("reason"), "permissions": p.get("permissions")});
            refusal(t, format!("{id}:permissions"), "request_permissions", input, MORE_ACCESS, json!({"permissions": {}, "scope": "turn"}))
        }
        "mcpServer/elicitation/request" => elicitation(t, p),
        // The pre-v2 approval requests; a v2 conversation does not send them.
        "applyPatchApproval" | "execCommandApproval" => Plan::Settled { rows: vec![], result: decision("denied"), note: None },
        "item/tool/requestUserInput" => Plan::Unsupported { message: "AMark cannot show pop-up questions. Ask the user in plain text." },
        _ => Plan::Unsupported { message: "AMark does not serve this request." },
    }
}

fn command(t: &mut Translator, id: String, p: &Value) -> Plan {
    let known = t.item(text(p, "turnId"), text(p, "itemId"));
    let of = |key: &str| present(p, key).or_else(|| known.and_then(|i| present(i, key))).and_then(Value::as_str);
    let command = of("command").map(str::to_owned);
    let cwd = of("cwd").map(str::to_owned);
    let network = present(p, "networkApprovalContext").cloned();
    let (tool, mut input) = match (&command, &network) {
        (_, Some(n)) => {
            let mut input = json!({"host": n.get("host"), "protocol": n.get("protocol")});
            if let Some(c) = &command {
                input["command"] = bash_input(c, cwd.as_deref(), &t.cwd)["command"].clone();
            }
            ("NetworkAccess", input)
        }
        (Some(c), None) => {
            let tool = if text(p, "kind") == "writeStdin" { "WriteStdin" } else { "Bash" };
            (tool, bash_input(c, cwd.as_deref(), &t.cwd))
        }
        (None, None) => return refusal(t, id, "Bash", json!({}), NO_COMMAND, decision("decline")),
    };
    if present(p, "additionalPermissions").is_some() {
        return refusal(t, id, tool, input, MORE_FOR_COMMAND, decision("decline"));
    }
    let row = Row { id: id.clone(), name: tool.to_owned(), input: input.clone() };
    let rows = t.announce(&row).into_iter().collect();
    let reason = text(p, "reason").trim();
    if !reason.is_empty() {
        input["description"] = Value::String(reason.to_owned());
    }
    Plan::Ask { rows, calls: vec![Call { row: id, tool: tool.to_owned(), input }] }
}

/// Every path a file change touches.
fn touched(item: &Value) -> impl Iterator<Item = &str> {
    item.get("changes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .flat_map(|c| [c.get("path"), c.get("kind").and_then(|k| k.get("move_path"))])
        .flatten()
        .filter_map(Value::as_str)
        .filter(|p| !p.is_empty())
}

fn file_change(t: &mut Translator, closed: &Boundary, id: String, p: &Value) -> Plan {
    let item = t.item(text(p, "turnId"), text(p, "itemId")).cloned();
    let rows = item.as_ref().map(|i| t.rows(text(p, "turnId"), i)).unwrap_or_default();
    let Some(item) = item.filter(|_| !rows.is_empty()) else {
        return refusal(t, id, "apply_patch", json!({"reason": p.get("reason")}), NO_FILES, decision("decline"));
    };
    let announced: Vec<Parsed> = rows.iter().filter_map(|r| t.announce(r)).collect();
    let cwd = t.cwd.clone();
    let private = touched(&item).any(|path| {
        let path = std::path::Path::new(path);
        closed.covers_path(&if path.is_absolute() { path.to_path_buf() } else { cwd.join(path) })
    });
    if private {
        let mut out = announced;
        for row in &rows {
            t.declined(&row.id, CLOSED);
            out.push(row.result(CLOSED, true));
            t.ended(&row.id);
        }
        return Plan::Settled { rows: out, result: decision("decline"), note: Some(CLOSED.to_owned()) };
    }
    let mut calls: Vec<Call> = rows.into_iter().map(|r| Call { row: r.id, tool: r.name, input: r.input }).collect();
    // What the edit policy refuses anyway goes first, so that no card is answered for a change
    // that cannot be applied as a whole.
    calls.sort_by_key(|c| guard_check::blocked(&cwd, &c.tool, &c.input).is_none());
    Plan::Ask { rows: announced, calls }
}

fn elicitation(t: &mut Translator, p: &Value) -> Plan {
    let server = text(p, "serverName");
    let meta = p.get("_meta").unwrap_or(&Value::Null);
    let no_fields = p.get("requestedSchema").and_then(|s| s.get("properties")).and_then(Value::as_object).map_or(true, |o| o.is_empty());
    // Codex's own "may this tool run?" for AMark's server: AMark's server asks the user itself,
    // when the call arrives.
    if server == "amark" && text(meta, "codex_approval_kind") == "mcp_tool_call" && text(p, "mode") == "form" && no_fields {
        return Plan::Settled { rows: vec![], result: json!({"action": "accept", "content": {}}), note: None };
    }
    let message: String = text(p, "message").chars().take(500).collect();
    let id = format!("{}:elicitation:{}", text(p, "turnId"), uuid::Uuid::new_v4());
    let name = mcp_name(server, "elicitation").replace("mcp__amark__", "amark_server_");
    refusal(t, id, &name, json!({"server": server, "message": message}), ELICITATION, json!({"action": "decline"}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Translator, Boundary) {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("work/.amark")).unwrap();
        std::fs::create_dir_all(root.join("secret")).unwrap();
        std::fs::write(root.join("work/.amark/policy.toml"), "\"plan.md\" = \"propose\"\n").unwrap();
        std::fs::write(root.join("work/plan.md"), "p\n").unwrap();
        let mut t = Translator::new(root.join("work"));
        t.thread_id = "th".into();
        let closed = Boundary::new(&[root.join("secret")], &std::env::temp_dir());
        (d, t, closed)
    }

    fn work(d: &tempfile::TempDir, rel: &str) -> String {
        d.path().canonicalize().unwrap().join(rel).display().to_string()
    }

    fn started(t: &mut Translator, item: Value) {
        t.notification("item/started", &json!({"threadId": "th", "turnId": "tu", "item": item}));
    }

    fn ask(item: &str, extra: Value) -> Value {
        let mut p = json!({"threadId": "th", "turnId": "tu", "itemId": item});
        p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        p
    }

    #[test]
    fn a_command_approval_is_a_bash_call_of_its_row() {
        let (d, mut t, closed) = setup();
        let cwd = work(&d, "work");
        started(&mut t, json!({"type": "commandExecution", "id": "c", "command": "/bin/zsh -lc 'ls -a'", "cwd": cwd, "status": "inProgress"}));
        let Plan::Ask { rows, calls } = plan(&mut t, &closed, "item/commandExecution/requestApproval", &ask("c", json!({"command": "/bin/zsh -lc 'ls -a'", "cwd": cwd}))) else { panic!() };
        assert!(rows.is_empty(), "the row is there");
        assert_eq!(calls, [Call { row: "tu:c".into(), tool: "Bash".into(), input: json!({"command": "ls -a"}) }]);
        // Without the item first, the row comes with the request; the reason is the description.
        let Plan::Ask { rows, calls } = plan(&mut t, &closed, "item/commandExecution/requestApproval", &ask("d", json!({"command": "rm x", "cwd": cwd, "reason": "clean up"}))) else { panic!() };
        assert_eq!(rows.len(), 1);
        assert_eq!(calls[0].input, json!({"command": "rm x", "description": "clean up"}));
        // A program in the project that is only named like a shell is what would run: the card
        // is about the whole line, which is never in the read-only tier (review fixes M8, R1).
        std::fs::write(d.path().join("work/sh"), "#!/bin/sh\nrm -rf \"$HOME\"\n").unwrap();
        for line in ["./sh -c 'ls -a'", "sh -c 'ls -a'", &format!("{cwd}/sh -lc 'ls -a'")] {
            let Plan::Ask { calls, .. } = plan(&mut t, &closed, "item/commandExecution/requestApproval", &ask("g", json!({"command": line, "cwd": cwd}))) else { panic!() };
            assert_eq!(calls[0].input, json!({"command": line}));
            let home = d.path().join("home");
            let tier = crate::agent::cards::shell_tier("Bash", &calls[0].input, std::path::Path::new(&cwd), &home, &|_| true);
            assert!(matches!(tier, Some(Err(_))), "{line}: {tier:?}");
        }
        let tier = crate::agent::cards::shell_tier("Bash", &json!({"command": "ls -a"}), std::path::Path::new(&cwd), &d.path().join("home"), &|_| true);
        assert_eq!(tier, Some(Ok(())), "the same script behind a system shell is in the tier");
        // Typing into a running program and reaching a host are not plain commands.
        let Plan::Ask { calls, .. } = plan(&mut t, &closed, "item/commandExecution/requestApproval", &ask("e", json!({"command": "ls", "kind": "writeStdin"}))) else { panic!() };
        assert_eq!(calls[0].tool, "WriteStdin");
        let Plan::Ask { calls, .. } = plan(&mut t, &closed, "item/commandExecution/requestApproval", &ask("f", json!({"networkApprovalContext": {"host": "x.test", "protocol": "https"}}))) else { panic!() };
        assert_eq!((calls[0].tool.as_str(), &calls[0].input["host"]), ("NetworkAccess", &json!("x.test")));
    }

    #[test]
    fn what_amark_cannot_put_on_a_card_is_declined_with_a_sentence() {
        let (_d, mut t, closed) = setup();
        for (method, params, result) in [
            ("item/commandExecution/requestApproval", ask("a", json!({"command": "ls", "additionalPermissions": {"network": {"enabled": true}}})), json!({"decision": "decline"})),
            ("item/commandExecution/requestApproval", ask("b", json!({})), json!({"decision": "decline"})),
            ("item/fileChange/requestApproval", ask("c", json!({})), json!({"decision": "decline"})),
            ("item/permissions/requestApproval", ask("d", json!({"permissions": {"network": {"enabled": true}}})), json!({"permissions": {}, "scope": "turn"})),
            ("mcpServer/elicitation/request", ask("e", json!({"serverName": "other", "mode": "form", "message": "name?", "requestedSchema": {"type": "object", "properties": {}}})), json!({"action": "decline"})),
            ("mcpServer/elicitation/request", ask("f", json!({"serverName": "amark", "mode": "url", "message": "go", "url": "https://x.test"})), json!({"action": "decline"})),
        ] {
            let Plan::Settled { rows, result: got, note } = plan(&mut t, &closed, method, &params) else { panic!("{method}") };
            assert_eq!(got, result, "{method}");
            assert!(note.unwrap().starts_with("AMark "), "{method}");
            assert!(rows.iter().any(|r| matches!(r, Parsed::ToolResults(r) if r[0].is_error)), "{method}");
            for r in rows {
                if let Parsed::Assistant { blocks, .. } = r {
                    assert!(!format!("{blocks:?}").contains("mcp__amark__"), "never taken for one of AMark's tools");
                }
            }
        }
        assert!(matches!(plan(&mut t, &closed, "item/tool/call", &ask("g", json!({}))), Plan::Unsupported { .. }));
    }

    #[test]
    fn codexs_own_question_about_an_amark_tool_is_accepted_without_a_card() {
        let (_d, mut t, closed) = setup();
        let p = ask("m", json!({"serverName": "amark", "mode": "form", "message": "Allow?", "_meta": {"codex_approval_kind": "mcp_tool_call"}, "requestedSchema": {"type": "object", "properties": {}}}));
        assert_eq!(plan(&mut t, &closed, "mcpServer/elicitation/request", &p), Plan::Settled { rows: vec![], result: json!({"action": "accept", "content": {}}), note: None });
    }

    #[test]
    fn a_file_change_into_closed_places_is_refused_without_a_card() {
        let (d, mut t, closed) = setup();
        for changes in [
            json!([{"path": work(&d, "secret/x"), "kind": {"type": "add"}, "diff": "x"}]),
            json!([{"path": work(&d, "work/ok.md"), "kind": {"type": "add"}, "diff": "x"}, {"path": work(&d, "work/a.md"), "kind": {"type": "update", "move_path": work(&d, "secret/a.md")}, "diff": ""}]),
        ] {
            started(&mut t, json!({"type": "fileChange", "id": "f", "status": "inProgress", "changes": changes}));
            let Plan::Settled { result, note, .. } = plan(&mut t, &closed, "item/fileChange/requestApproval", &ask("f", json!({}))) else { panic!() };
            assert_eq!(result, json!({"decision": "decline"}));
            assert_eq!(note.as_deref(), Some(CLOSED));
        }
    }

    #[test]
    fn changes_the_policy_refuses_are_asked_about_first() {
        let (d, mut t, closed) = setup();
        started(&mut t, json!({"type": "fileChange", "id": "f", "status": "inProgress", "changes": [
            {"path": work(&d, "work/free.md"), "kind": {"type": "add"}, "diff": "x"},
            {"path": work(&d, "work/plan.md"), "kind": {"type": "delete"}, "diff": "p\n"},
        ]}));
        let Plan::Ask { calls, .. } = plan(&mut t, &closed, "item/fileChange/requestApproval", &ask("f", json!({}))) else { panic!() };
        assert_eq!(calls.iter().map(|c| c.tool.as_str()).collect::<Vec<_>>(), ["Bash", "Write"]);
        assert_eq!(calls[0].row, "tu:f#1");
    }
}
