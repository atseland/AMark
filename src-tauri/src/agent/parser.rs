//! Parses the `claude -p --output-format stream-json --verbose --include-partial-messages`
//! stdout lines into a small set of events the session reducer understands.
//!
//! Real shapes (claude 2.1.x), one JSON object per line:
//! - `{"type":"system","subtype":"init","session_id","model","tools":[..],"mcp_servers":[{name,status}],...}`
//!   (re-emitted at the start of every turn)
//! - `{"type":"system","subtype":"status",...}`, `{"type":"rate_limit_event",...}` (ignored)
//! - `{"type":"stream_event","event":{"type":"message_start"|"content_block_start"|"content_block_delta"|
//!   "content_block_stop"|"message_delta"|"message_stop",...}}`; deltas are `text_delta{text}`,
//!   `thinking_delta{thinking}`, `input_json_delta{partial_json}`, `signature_delta`.
//! - `{"type":"assistant","message":{"id","content":[{type:text|thinking|tool_use,...}],...}}`
//! - `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content","is_error"}]}}`
//! - `{"type":"control_response","response":{"subtype":"success","request_id",...}}`
//! - `{"type":"result","subtype":"success|error_*","is_error","result","total_cost_usd","usage",...}`

use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum BlockKind {
    Text,
    Thinking,
    ToolUse { id: String, name: String },
}

#[derive(Debug, Clone, PartialEq)]
pub enum AssistantBlock {
    Text(String),
    Thinking(String),
    ToolUse { id: String, name: String, input: Value },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolResult {
    pub tool_use_id: String,
    pub content: String,
    pub is_error: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Parsed {
    Init { session_id: String, model: Option<String> },
    BlockStart { message_id: String, index: u64, kind: BlockKind },
    TextDelta { message_id: String, index: u64, text: String },
    ThinkingDelta { message_id: String, index: u64, text: String },
    BlockStop { message_id: String, index: u64 },
    Assistant { message_id: String, blocks: Vec<AssistantBlock> },
    ToolResults(Vec<ToolResult>),
    Result {
        session_id: Option<String>,
        is_error: bool,
        subtype: String,
        text: String,
        cost_usd: f64,
        usage: Usage,
        duration_ms: u64,
        num_turns: u64,
    },
    ControlResponse { request_id: String, ok: bool },
    Ignored,
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Tool results come as a string or as an array of `{type:"text",text}` blocks.
fn flatten_content(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .filter_map(|b| match b.get("type").and_then(Value::as_str) {
                Some("text") => b.get("text").and_then(Value::as_str).map(str::to_owned),
                Some("image") => Some("[image]".to_owned()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn parse_usage(v: &Value) -> Usage {
    let n = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
    Usage {
        input_tokens: n("input_tokens"),
        output_tokens: n("output_tokens"),
        cache_read_tokens: n("cache_read_input_tokens"),
        cache_creation_tokens: n("cache_creation_input_tokens"),
    }
}

pub fn parse_line(line: &str) -> Option<Parsed> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    Some(parse_value(&v))
}

pub fn parse_value(v: &Value) -> Parsed {
    match str_of(v, "type") {
        "system" => {
            if str_of(v, "subtype") == "init" {
                Parsed::Init {
                    session_id: str_of(v, "session_id").to_owned(),
                    model: v.get("model").and_then(Value::as_str).map(str::to_owned),
                }
            } else {
                Parsed::Ignored
            }
        }
        "stream_event" => parse_stream_event(v.get("event").unwrap_or(&Value::Null), v),
        "assistant" => {
            let msg = v.get("message").unwrap_or(&Value::Null);
            let blocks = msg
                .get("content")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|b| match str_of(b, "type") {
                            "text" => Some(AssistantBlock::Text(str_of(b, "text").to_owned())),
                            "thinking" => Some(AssistantBlock::Thinking(str_of(b, "thinking").to_owned())),
                            "tool_use" => Some(AssistantBlock::ToolUse {
                                id: str_of(b, "id").to_owned(),
                                name: str_of(b, "name").to_owned(),
                                input: b.get("input").cloned().unwrap_or(Value::Null),
                            }),
                            _ => None,
                        })
                        .collect()
                })
                .unwrap_or_default();
            Parsed::Assistant { message_id: str_of(msg, "id").to_owned(), blocks }
        }
        "user" => {
            let content = v.get("message").and_then(|m| m.get("content"));
            let results: Vec<ToolResult> = content
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter(|b| str_of(b, "type") == "tool_result")
                        .map(|b| ToolResult {
                            tool_use_id: str_of(b, "tool_use_id").to_owned(),
                            content: flatten_content(b.get("content").unwrap_or(&Value::Null)),
                            is_error: b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                        })
                        .collect()
                })
                .unwrap_or_default();
            if results.is_empty() {
                Parsed::Ignored
            } else {
                Parsed::ToolResults(results)
            }
        }
        "result" => Parsed::Result {
            session_id: v.get("session_id").and_then(Value::as_str).map(str::to_owned),
            is_error: v.get("is_error").and_then(Value::as_bool).unwrap_or(false),
            subtype: str_of(v, "subtype").to_owned(),
            text: str_of(v, "result").to_owned(),
            cost_usd: v.get("total_cost_usd").and_then(Value::as_f64).unwrap_or(0.0),
            usage: parse_usage(v.get("usage").unwrap_or(&Value::Null)),
            duration_ms: v.get("duration_ms").and_then(Value::as_u64).unwrap_or(0),
            num_turns: v.get("num_turns").and_then(Value::as_u64).unwrap_or(0),
        },
        "control_response" => {
            let r = v.get("response").unwrap_or(&Value::Null);
            Parsed::ControlResponse {
                request_id: str_of(r, "request_id").to_owned(),
                ok: str_of(r, "subtype") == "success",
            }
        }
        _ => Parsed::Ignored,
    }
}

fn parse_stream_event(e: &Value, outer: &Value) -> Parsed {
    // `message_start` carries the message id; later events only carry the api message id on the
    // outer object (`api_message_id`), which is what we key blocks by.
    let message_id = outer
        .get("api_message_id")
        .and_then(Value::as_str)
        .or_else(|| e.get("message").and_then(|m| m.get("id")).and_then(Value::as_str))
        .unwrap_or("")
        .to_owned();
    let index = e.get("index").and_then(Value::as_u64).unwrap_or(0);
    match str_of(e, "type") {
        "content_block_start" => {
            let b = e.get("content_block").unwrap_or(&Value::Null);
            let kind = match str_of(b, "type") {
                "text" => BlockKind::Text,
                "thinking" | "redacted_thinking" => BlockKind::Thinking,
                "tool_use" | "server_tool_use" | "mcp_tool_use" => {
                    BlockKind::ToolUse { id: str_of(b, "id").to_owned(), name: str_of(b, "name").to_owned() }
                }
                _ => return Parsed::Ignored,
            };
            Parsed::BlockStart { message_id, index, kind }
        }
        "content_block_delta" => {
            let d = e.get("delta").unwrap_or(&Value::Null);
            match str_of(d, "type") {
                "text_delta" => Parsed::TextDelta { message_id, index, text: str_of(d, "text").to_owned() },
                "thinking_delta" => Parsed::ThinkingDelta { message_id, index, text: str_of(d, "thinking").to_owned() },
                _ => Parsed::Ignored,
            }
        }
        "content_block_stop" => Parsed::BlockStop { message_id, index },
        _ => Parsed::Ignored,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init() {
        let p = parse_line(r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-haiku-5-5","tools":[]}"#).unwrap();
        assert_eq!(p, Parsed::Init { session_id: "s1".into(), model: Some("claude-haiku-5-5".into()) });
    }

    #[test]
    fn status_and_rate_limit_are_ignored() {
        assert_eq!(parse_line(r#"{"type":"system","subtype":"status","status":"requesting"}"#), Some(Parsed::Ignored));
        assert_eq!(parse_line(r#"{"type":"rate_limit_event","rate_limit_info":{}}"#), Some(Parsed::Ignored));
    }

    #[test]
    fn garbage_and_blank_lines() {
        assert_eq!(parse_line(""), None);
        assert_eq!(parse_line("not json"), None);
    }

    #[test]
    fn streaming_text() {
        let start = parse_line(r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},"api_message_id":"m1"}"#).unwrap();
        assert_eq!(start, Parsed::BlockStart { message_id: "m1".into(), index: 0, kind: BlockKind::Text });
        let d = parse_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}},"api_message_id":"m1"}"#).unwrap();
        assert_eq!(d, Parsed::TextDelta { message_id: "m1".into(), index: 0, text: "Hi".into() });
        let stop = parse_line(r#"{"type":"stream_event","event":{"type":"content_block_stop","index":0},"api_message_id":"m1"}"#).unwrap();
        assert_eq!(stop, Parsed::BlockStop { message_id: "m1".into(), index: 0 });
    }

    #[test]
    fn thinking_and_tool_use_blocks() {
        let t = parse_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"hm"}},"api_message_id":"m"}"#).unwrap();
        assert_eq!(t, Parsed::ThinkingDelta { message_id: "m".into(), index: 1, text: "hm".into() });
        let s = parse_line(r#"{"type":"stream_event","event":{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu1","name":"mcp__amark__read_document","input":{}}},"api_message_id":"m"}"#).unwrap();
        assert_eq!(
            s,
            Parsed::BlockStart { message_id: "m".into(), index: 2, kind: BlockKind::ToolUse { id: "tu1".into(), name: "mcp__amark__read_document".into() } }
        );
        let sig = parse_line(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"signature_delta","signature":"x"}},"api_message_id":"m"}"#).unwrap();
        assert_eq!(sig, Parsed::Ignored);
    }

    #[test]
    fn assistant_message_blocks() {
        let p = parse_line(r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"ok"},{"type":"tool_use","id":"tu","name":"Read","input":{"file_path":"/a"}}]}}"#).unwrap();
        assert_eq!(
            p,
            Parsed::Assistant {
                message_id: "m1".into(),
                blocks: vec![
                    AssistantBlock::Text("ok".into()),
                    AssistantBlock::ToolUse { id: "tu".into(), name: "Read".into(), input: serde_json::json!({"file_path":"/a"}) }
                ]
            }
        );
    }

    #[test]
    fn tool_results_string_and_blocks() {
        let p = parse_line(r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"plain"},{"type":"tool_result","tool_use_id":"b","content":[{"type":"text","text":"x"},{"type":"text","text":"y"}],"is_error":true}]}}"#).unwrap();
        assert_eq!(
            p,
            Parsed::ToolResults(vec![
                ToolResult { tool_use_id: "a".into(), content: "plain".into(), is_error: false },
                ToolResult { tool_use_id: "b".into(), content: "x\ny".into(), is_error: true },
            ])
        );
    }

    #[test]
    fn user_message_without_tool_results_is_ignored() {
        assert_eq!(parse_line(r#"{"type":"user","message":{"role":"user","content":"hi"}}"#), Some(Parsed::Ignored));
    }

    #[test]
    fn result_event() {
        let p = parse_line(r#"{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"s","total_cost_usd":0.0027,"duration_ms":1482,"num_turns":1,"usage":{"input_tokens":2,"output_tokens":14,"cache_read_input_tokens":24750,"cache_creation_input_tokens":12194}}"#).unwrap();
        match p {
            Parsed::Result { is_error, text, cost_usd, usage, num_turns, session_id, .. } => {
                assert!(!is_error);
                assert_eq!(text, "done");
                assert!((cost_usd - 0.0027).abs() < 1e-9);
                assert_eq!(usage.output_tokens, 14);
                assert_eq!(usage.cache_read_tokens, 24750);
                assert_eq!(num_turns, 1);
                assert_eq!(session_id.as_deref(), Some("s"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn control_response() {
        let p = parse_line(r#"{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{}}}"#).unwrap();
        assert_eq!(p, Parsed::ControlResponse { request_id: "r1".into(), ok: true });
    }
}
