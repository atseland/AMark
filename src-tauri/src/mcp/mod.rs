//! AMark's MCP server: the agent's window into the UI.
//!
//! Streamable HTTP on 127.0.0.1:<random port> with `Authorization: Bearer <token>`. Every
//! agent process gets its own random token (`auth.rs`); the server maps the token to the chat
//! session, revokes it when the process exits, and enforces the approval policy itself
//! (`dispatch` -> `authorize`), because the client's own permission checks cannot be trusted.
//!
//! For a chat whose agent has no permission hook (`ConsentPath::ServerSide`, see `agent::provider`)
//! that check is where the user is asked: the same function, the same cards, and `approve` is not
//! offered to it.

pub mod auth;
pub mod bridge;
pub mod policy;
pub mod registry;

use crate::agent::host::{self, Host};
use crate::agent::items::Call;
use crate::agent::provider::ConsentPath;
use auth::{Credentials, Principal};
use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::Response,
    Router,
};
use registry::{Policy, Route, ToolDef};
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, ListToolsResult, PaginatedRequestParams,
        ServerCapabilities, ServerConfig, Tool,
    },
    service::RequestContext,
    transport::streamable_http_server::{session::local::LocalSessionManager, StreamableHttpServerConfig, StreamableHttpService},
    ErrorData, RoleServer, ServerHandler,
};
use serde_json::{Map, Value};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio_util::sync::CancellationToken;

/// Where the server listens; managed as Tauri state. Credentials live in `auth::Credentials`.
#[derive(Clone, Debug)]
pub struct McpInfo {
    pub url: String,
}

#[derive(Clone)]
struct AmarkServer {
    host: Host,
}

fn text_error(msg: impl Into<String>) -> CallToolResponse {
    CallToolResult::error(vec![ContentBlock::text(msg)]).into()
}

fn to_content(outs: Vec<registry::Out>) -> Vec<ContentBlock> {
    outs.into_iter()
        .map(|o| match o {
            registry::Out::Text(t) => ContentBlock::text(t),
            registry::Out::Image { data, mime } => ContentBlock::image(data, mime),
        })
        .collect()
}

/// The caller, as established by the bearer-token middleware (never from a client header).
fn principal_of(ctx: &RequestContext<RoleServer>) -> Option<Principal> {
    ctx.extensions.get::<axum::http::request::Parts>().and_then(|p| p.extensions.get::<Principal>().cloned())
}

/// Navigation check of a tool call, `None` when the tool is not a navigation tool. `tool_name` is
/// either the registry name or the full `mcp__amark__<name>` an agent reports.
pub struct NavCheck {
    pub url: Option<tauri::Url>,
    pub decision: policy::NavDecision,
}

pub fn nav_check(host: &Host, tool_name: &str, input: &Value) -> Option<Result<NavCheck, String>> {
    let name = tool_name.strip_prefix("mcp__amark__").unwrap_or(tool_name);
    if !policy::is_nav_tool(name) {
        return None;
    }
    let args = input.as_object().cloned().unwrap_or_default();
    let target = match policy::nav_target(name, &args) {
        Ok(t) => t,
        Err(e) => return Some(Err(e)),
    };
    let autonomy = autonomy(host);
    let decision = match &target {
        None => policy::NavDecision::Allow,
        Some(u) => policy::nav_decision(autonomy, &host.visited_origins(), u),
    };
    Some(Ok(NavCheck { url: target, decision }))
}

fn autonomy(host: &Host) -> policy::Autonomy {
    crate::db::store::prefs_get(host.db())
        .ok()
        .map(|p| policy::Autonomy::parse(p.get(policy::PREF_AUTONOMY).and_then(Value::as_str)))
        .unwrap_or_default()
}

/// Which pages a caller may read in the browser panel (see the notes in `policy.rs`): every page
/// when the user chose "trusted", else the sites allowed for its chat (or its turn), plus the site
/// of the card that was just answered, for that one call.
struct Reader<'a> {
    host: &'a Host,
    session: Option<&'a str>,
    trusted: bool,
    once: Option<String>,
}

impl Reader<'_> {
    fn may_read(&self, site: &str) -> bool {
        self.trusted
            || self.once.as_deref() == Some(site)
            || self.session.is_some_and(|s| self.host.agent().approvals.site_allowed(s, site))
    }
}

/// What `authorize` settled for a call.
#[derive(Default)]
struct Access {
    /// The tab the page-read check (and its card) was about: the call runs there.
    tab: Option<u32>,
    /// A site the user allowed for this one call.
    once_site: Option<String>,
    /// The tab (and site) an approval for this exact call was given for: it runs there or not at all.
    target: Option<crate::agent::approvals::Target>,
    /// Sites of captured pages the user allowed for this one call.
    once_captures: Vec<String>,
}

/// The page-read check of a tool that hands page content to the agent without an approval of its
/// own: the page's site must be allowed for the chat, else the user is asked.
async fn authorize_read(host: &Host, def: &'static ToolDef, args: &Map<String, Value>, session: Option<&str>, call: &Call) -> Result<Access, String> {
    let explicit = args.get("tab").and_then(Value::as_u64).and_then(|t| u32::try_from(t).ok());
    // An unknown tab: let the tool itself say so.
    let Some((tab, url)) = host.tab_page(explicit).await else { return Ok(Access::default()) };
    // No card for a page no answer would open.
    if crate::private_data::is_private_page(&url) {
        return Err(private_page(def.name));
    }
    let reader = Reader { host, session, trusted: autonomy(host) == policy::Autonomy::Trusted, once: None };
    let tool_name = format!("mcp__amark__{}", def.name);
    let input = Value::Object(args.clone());
    let allowed = Access { tab: Some(tab), ..Access::default() };
    let Some(site) = policy::site_of(&url) else { return Ok(allowed) };
    if reader.may_read(&site) {
        if let (Some(session), false) = (session, reader.trusted) {
            host.agent().note_read(host, session, call, &tool_name, &input, &site);
        }
        return Ok(allowed);
    }
    let Some(session) = session else {
        return Err(format!("{} would read a page of {site}, which needs the user's approval, and this caller has no chat session to ask in.", def.name));
    };
    host.agent().request_site_access(host, session, call, &tool_name, &input, tab, &site).await?;
    // Whatever the answer recorded, this call has it.
    Ok(Access { tab: Some(tab), once_site: Some(site), ..Access::default() })
}

/// A call that gives away, or builds on, what captured pages hold: the sites their text came from
/// must be readable in the chat, as for the live page, else the user is asked.
async fn authorize_captures(host: &Host, def: &'static ToolDef, args: &Map<String, Value>, session: Option<&str>, call: &Call, needs: &[crate::sources::grant::Need]) -> Result<Access, String> {
    let reader = Reader { host, session, trusted: autonomy(host) == policy::Autonomy::Trusted, once: None };
    let mut once: Vec<String> = Vec::new();
    let tool_name = format!("mcp__amark__{}", def.name);
    let input = Value::Object(args.clone());
    for need in needs {
        if need.granted(&|site| reader.may_read(site) || once.iter().any(|o| o == site)) {
            if let (Some(session), false) = (session, reader.trusted || once.iter().any(|o| o == &need.site)) {
                host.agent().note_read(host, session, call, &tool_name, &input, &need.site);
            }
            continue;
        }
        let Some(session) = session else {
            return Err(format!("{} would read a captured page of {}, which needs the user's approval, and this caller has no chat session to ask in.", def.name, need.site));
        };
        host.agent().request_capture_access(host, session, call, &tool_name, &input, &need.site, &need.url).await?;
        once.push(need.site.clone());
    }
    Ok(Access { once_captures: once, ..Access::default() })
}

/// Which sites a source tool's caller may read, for as long as the call (a re-check) runs.
fn may_read_for(host: &Host, session: Option<String>, once: Vec<String>) -> crate::sources::MayRead {
    let host = host.clone();
    Arc::new(move |site: &str| {
        let reader = Reader { host: &host, session: session.as_deref(), trusted: autonomy(&host) == policy::Autonomy::Trusted, once: None };
        reader.may_read(site) || once.iter().any(|s| s == site)
    })
}

fn private_page(tool: &str) -> String {
    format!("{tool} cannot use a file of AMark's own private data (captured pages, approval store, database, logs, access tokens) or of a folder where Claude Code, Codex or Gemini CLI keeps its sign-in and settings. Captured pages are read with get_source, which asks the user per site.")
}

/// Does tab `tab` (default: the active one) show a file of AMark's own data? Only the user can have
/// put one there, and the agent's browser tools stay out of it.
async fn shows_private_page(host: &Host, tab: Option<u32>) -> bool {
    host.tab_page(tab).await.is_some_and(|(_, url)| crate::private_data::is_private_page(&url))
}

/// The tools nearly every chat about a document needs. Claude Code otherwise keeps MCP tool schemas
/// out of the prompt until the model searches for them, and the model then guesses argument names
/// (`file_path` for `path`); these are marked to be loaded from the start.
const ALWAYS_LOADED: &[&str] = &[
    "get_ui_state", "list_files", "open_document", "read_document", "get_selection", "edit_document", "insert_text",
    "propose_edit", "list_comments", "add_comment", "reply_comment",
];

fn tool_schema(def: &ToolDef) -> Tool {
    let schema = def.schema.as_object().cloned().unwrap_or_default();
    let mut t = Tool::new(def.name, def.description, Arc::new(schema));
    let mut ann = rmcp::model::ToolAnnotations::new();
    ann = ann.read_only(def.policy == Policy::ReadOnly);
    t = t.annotate(ann);
    if ALWAYS_LOADED.contains(&def.name) {
        let mut meta = rmcp::model::MetaObject::default();
        meta.0.insert("anthropic/alwaysLoad".into(), Value::Bool(true));
        t.meta = Some(meta);
    }
    t
}

/// Server-side enforcement of the tool policy. Tools that need the user (`Ask`, or a navigation the
/// policy does not allow by itself) run only with an approval for this exact call: either one the
/// `approve` flow just recorded (single use), or one obtained right here, so a client that skips
/// the permission prompt gets the card instead of the action. For a `ServerSide` chat there is no
/// `approve` flow, so right here is where its user is asked: one card per call, by
/// `AgentManager::request_approval`, the same code `approve` runs.
async fn authorize(host: &Host, def: &'static ToolDef, args: &Map<String, Value>, principal: Option<&Principal>) -> Result<Access, String> {
    // AMark's own data is no page to open in the browser panel, whatever the user would answer.
    if let Ok(Some(url)) = policy::nav_target(def.name, args) {
        if crate::private_data::is_private_page(url.as_str()) {
            return Err(private_page(def.name));
        }
    }
    let session = match principal {
        Some(Principal::Session(s)) => Some(s.as_str()),
        _ => None,
    };
    // This request, which does not say which of the agent's calls it is (`Call::Request`).
    let call = Call::request();
    if policy::reads_page(def.name) {
        return authorize_read(host, def, args, session, &call).await;
    }
    if !crate::sources::tools::sources_read_by(def.name, args).is_empty() {
        let needs = crate::sources::tools::needs_of(&crate::sources::store(), def.name, args);
        return authorize_captures(host, def, args, session, &call, &needs).await;
    }
    if def.route == Route::Approve || !matches!(def.policy, Policy::Ask | Policy::Nav | Policy::Source) {
        return Ok(Access::default());
    }
    if def.policy == Policy::Source && !policy::source_needs_approval(def.name, args) {
        return Ok(Access::default());
    }
    let tool_name = format!("mcp__amark__{}", def.name);
    let input = Value::Object(args.clone());
    let mgr = host.agent();
    if let Some(s) = session {
        if let Some(granted) = mgr.approvals.take_grant(s, &tool_name, &input) {
            return Ok(Access { target: granted.target, ..Access::default() });
        }
    }
    let Some(session) = session else {
        // No chat session means nobody to ask: only a navigation the policy allows by itself passes.
        return match nav_check(host, &tool_name, &input) {
            Some(Ok(c)) if c.decision == policy::NavDecision::Allow => Ok(Access::default()),
            Some(Err(e)) => Err(format!("invalid arguments: {e}")),
            _ => Err(format!("{} needs the user's approval and this caller has no chat session to ask in.", def.name)),
        };
    };
    let decision = mgr.request_approval(host, Some(session), &tool_name, input.clone(), &call).await;
    if decision.get("behavior").and_then(Value::as_str) == Some("allow") {
        // The approval just given, with the tab it was given for. If an identical call of this chat
        // used it up in the meantime, this one has no approval of its own.
        match mgr.approvals.take_grant(session, &tool_name, &input) {
            Some(granted) => Ok(Access { target: granted.target, ..Access::default() }),
            None => Err(format!("The approval for {} was used by another identical call. Call the tool again to ask the user.", def.name)),
        }
    } else {
        Err(decision.get("message").and_then(Value::as_str).unwrap_or("The user did not allow this action.").to_owned())
    }
}

impl AmarkServer {
    /// Is the caller a chat whose agent leaves the asking to this server?
    fn asks_itself(&self, principal: Option<&Principal>) -> bool {
        matches!(principal, Some(Principal::Session(s)) if self.host.agent().consent_path(&self.host, s) == ConsentPath::ServerSide)
    }

    /// The tools a caller is offered: all of them, less the permission prompt tool for a chat that
    /// has no use for it.
    fn tools_for(&self, principal: Option<&Principal>) -> impl Iterator<Item = &'static ToolDef> {
        let asks_itself = self.asks_itself(principal);
        registry::tools().iter().filter(move |t| !(asks_itself && t.route == Route::Approve))
    }

    async fn dispatch(&self, def: &'static ToolDef, mut args: Map<String, Value>, principal: Option<Principal>, client: Option<String>) -> CallToolResponse {
        // Accepting is the user's decision for `propose` and `audit` files: say no before an approval
        // card is shown for something that will be refused anyway.
        if matches!(def.name, "accept_change" | "accept_all" | "set_baseline" | "set_baseline_to_git_ref") {
            let gate = serde_json::json!({"tool": def.name, "path": args.get("path")});
            if let Err(e) = self.host.bridge("accept_gate", gate, Duration::from_secs(15)).await {
                return text_error(e);
            }
        }
        let access = match authorize(&self.host, def, &args, principal.as_ref()).await {
            Ok(a) => a,
            Err(msg) => return text_error(msg),
        };
        let session = match &principal {
            Some(Principal::Session(s)) => Some(s.clone()),
            _ => None,
        };
        match def.route {
            Route::Sources => {
                use crate::sources::tools as src;
                let may_read = may_read_for(&self.host, session.clone(), access.once_captures);
                let out = match def.name {
                    "capture_source" => {
                        // The tab the read check was about, so that what was asked is what is captured.
                        let named = args.get("tab").and_then(Value::as_u64).and_then(|t| u32::try_from(t).ok());
                        let once = access.once_site;
                        let allowed = may_read.clone();
                        let may: crate::sources::MayRead = Arc::new(move |s: &str| once.as_deref() == Some(s) || allowed(s));
                        self.host.capture_source(named.or(access.tab), may, session.as_deref()).await
                    }
                    "get_source" => src::get_source(&crate::sources::store(), &args, &*may_read),
                    "list_sources" => match args.get("path").filter(|p| !p.is_null()) {
                        None => Ok(src::recent_sources(&crate::sources::store(), &*may_read)),
                        path => self.host.document_text(path).await.map(|md| src::cited_sources(&crate::sources::store(), &md, &*may_read)),
                    },
                    "check_sources" => match self.host.document_text(args.get("path")).await {
                        Ok(md) => self.host.check_sources(&md, may_read).await,
                        Err(e) => Err(e),
                    },
                    other => Err(format!("unknown source tool '{other}'")),
                };
                match out {
                    Ok(v) => CallToolResult::success(to_content(registry::format_result(def.name, &v))).into(),
                    Err(e) => text_error(e),
                }
            }
            Route::Bridge { timeout_secs } => {
                if def.name == "add_citation" {
                    // Refused here too, whatever the editor does: a quote that is not on the page.
                    if let Err(e) = crate::sources::tools::precheck_citation(&crate::sources::store(), &args) {
                        return text_error(e);
                    }
                }
                if def.name == "propose_edit" {
                    // Who proposes: the in-app chat, else the MCP client's own name. Added here (after
                    // the schema check, which does not accept this key from a client).
                    let author = match &principal {
                        Some(Principal::Session(_)) => "AMark agent".to_owned(),
                        _ => client.filter(|c| !c.trim().is_empty()).unwrap_or_else(|| "MCP client".to_owned()),
                    };
                    args.insert("_author".into(), Value::String(author));
                }
                // Which turn writes: the window relates what one turn changed in several files.
                // (Added after the schema check, like `_author`.)
                if matches!(def.name, "edit_document" | "insert_text" | "propose_edit" | "add_citation") {
                    if let Some(turn) = session.as_deref().and_then(|s| self.host.agent().turn_name(&self.host, s)) {
                        args.insert("_turn".into(), Value::String(turn));
                    }
                }
                // A comment is signed with the name of the agent that writes it; the window's own
                // default is Claude's, so only another agent is named. (Added after the schema
                // check, like `_author`.)
                if matches!(def.name, "add_comment" | "reply_comment") {
                    if let Some(name) = session.as_deref().and_then(|s| self.host.agent().other_agent_name(&self.host, s)) {
                        args.insert("_agent".into(), Value::String(name.to_owned()));
                    }
                }
                match self.host.bridge(def.name, Value::Object(args), Duration::from_secs(timeout_secs)).await {
                    Ok(mut v) => {
                        if def.name == "list_decisions" {
                            // Decisions name the captured pages their proposals cited.
                            let may_read = may_read_for(&self.host, session.clone(), vec![]);
                            crate::sources::tools::redact_decisions(&crate::sources::store(), &mut v, &*may_read);
                        }
                        CallToolResult::success(to_content(registry::format_result(def.name, &v))).into()
                    }
                    Err(e) => text_error(e),
                }
            }
            Route::Browser => {
                use crate::browser::automation::BrowserOp;
                // The tab named by the call, else the one its approval was given for, else the one the
                // page-read check looked at, else (no approval was needed) the active one.
                let named = args.get("tab").and_then(Value::as_u64).and_then(|t| u32::try_from(t).ok());
                let tab = named.or(access.target.as_ref().map(|t| t.tab)).or(access.tab);
                // An approved call runs in the tab its card named, on the site the card showed, or
                // not at all: never in whatever tab is active by the time the user answered.
                let replaces_page = matches!(policy::nav_target(def.name, &args), Ok(Some(_)));
                let checked = match (&access.target, access.tab) {
                    (Some(t), _) => Some((t.clone(), replaces_page)),
                    // The page-read check settled the tab (its own checks cover the site).
                    (None, Some(t)) if named.is_none() => Some((crate::agent::approvals::Target { tab: t, site: None, element: None }, true)),
                    _ => None,
                };
                if let Some((target, replaces_page)) = checked {
                    let now = self.host.tab_page(Some(target.tab)).await.map(|(_, url)| url);
                    if let Err(msg) = target.check(def.name, now.as_deref(), replaces_page) {
                        return text_error(msg);
                    }
                }
                // A click, typing, a choice or a key press runs on the element its approval described
                // (reviews A2, A3): the page is asked again now, and anything else is declined.
                let mut focus = None;
                let mut option = None;
                if matches!(def.name, "browser_click" | "browser_type" | "browser_select" | "browser_press") {
                    use crate::browser::automation::Identity;
                    let key = def.name == "browser_press";
                    let held = access.target.as_ref().and_then(|t| t.element.as_ref().map(|e| (t, e)));
                    match held {
                        Some((target, element)) => {
                            let r#ref = args.get("ref").and_then(Value::as_str).filter(|_| !key);
                            let choice = args.get("value").and_then(Value::as_str).filter(|_| def.name == "browser_select");
                            let now = match self.host.identify(target.tab, r#ref, choice).await {
                                Identity::Found(e) => Some(crate::agent::manager::bound_of(&e)),
                                _ => None,
                            };
                            if let Err(msg) = target.check_element(def.name, now.as_ref()) {
                                return text_error(msg);
                            }
                            focus = key.then(|| element.r#ref.clone());
                            // The option the card showed is the one chosen, whatever the words lead to by then.
                            option = element.option.clone().filter(|_| def.name == "browser_select");
                            if def.name == "browser_select" && option.is_none() {
                                return text_error("browser_select has no approval that says which option is chosen, so nothing was chosen. Call the tool again to ask the user.");
                            }
                        }
                        // A key press is never sent without knowing where it goes.
                        None if key => return text_error("browser_press has no approval that says which element the key goes to, so no key was sent. Call the tool again to ask the user."),
                        // A card that could not describe the element: the ref's own check stands.
                        None => {}
                    }
                }
                let op_json = registry::browser_op_json(def.name, &args).map(|j| bind_op(j, focus.as_deref(), option.as_ref()));
                let op: BrowserOp = match op_json.and_then(|j| serde_json::from_value(j).map_err(|e| e.to_string())) {
                    Ok(op) => op,
                    Err(e) => return text_error(format!("invalid arguments: {e}")),
                };
                // (A navigation leaves the page, and `browser_get_state` only names addresses.)
                if !replaces_page && def.name != "browser_get_state" && shows_private_page(&self.host, tab).await {
                    return text_error(private_page(def.name));
                }
                let reader = Reader { host: &self.host, session: session.as_deref(), trusted: autonomy(&self.host) == policy::Autonomy::Trusted, once: access.once_site };
                match self.host.run_browser(tab, op, session.as_deref()).await {
                    Ok(mut v) => {
                        // The tool may have ended up on one (history, a link).
                        let here = v.get("url").and_then(Value::as_str).is_some_and(crate::private_data::is_private_page);
                        if def.name != "browser_get_state" && (here || shows_private_page(&self.host, tab).await) {
                            return text_error(private_page(def.name));
                        }
                        // A navigation the user approved that only moved to the site's other name
                        // (https, www) is still the page they allowed.
                        if let (Some(s), Ok(Some(target))) = (session.as_deref(), policy::nav_target(def.name, &args)) {
                            let landed = v.get("url").and_then(Value::as_str).and_then(|u| tauri::Url::parse(u).ok());
                            if let (Some(landed), Some(from)) = (landed.filter(|l| policy::same_site_upgrade(&target, l)), policy::site_of(target.as_str())) {
                                if let Some(to) = policy::site_of(landed.as_str()) {
                                    // Only what let the chat read the asked-for name grows to cover this one.
                                    self.host.agent().approvals.extend_site(s, &from, &to);
                                }
                            }
                        }
                        // The page may have moved while the tool ran (a redirect, a script): what the
                        // agent gets must still be a page it may read.
                        if policy::reads_page(def.name) {
                            let now = self.host.tab_page(tab).await.map(|(_, url)| url).unwrap_or_default();
                            let pages = [v.get("url").and_then(Value::as_str).unwrap_or(""), now.as_str()].map(policy::site_of);
                            if let Some(site) = pages.into_iter().flatten().find(|site| !reader.may_read(site)) {
                                return text_error(format!(
                                    "The page moved to {site} while {} ran, and the user has not let you read that site in this chat, so the result was withheld. Call the tool again to ask the user.",
                                    def.name
                                ));
                            }
                        }
                        policy::redact_pages(&mut v, &|site| reader.may_read(site));
                        CallToolResult::success(to_content(registry::format_result(def.name, &v))).into()
                    }
                    Err(e) => {
                        let v = serde_json::to_value(&e).unwrap_or(Value::Null);
                        let kind = v.get("kind").and_then(Value::as_str).unwrap_or("error");
                        let msg = v.get("message").and_then(Value::as_str).unwrap_or("browser error");
                        // Most of these messages already say which tool to call.
                        let hint = if kind == "not_open" && !msg.contains("browser_") { " Call browser_open first." } else { "" };
                        text_error(format!("browser error ({kind}): {msg}{hint}"))
                    }
                }
            }
            Route::Approve => {
                if self.asks_itself(principal.as_ref()) {
                    // Not offered to this chat: its calls are asked about when they arrive, and a
                    // second way to ask would ask twice.
                    let refused = crate::agent::approvals::deny_json("AMark asks the user by itself in this chat: call the tool you need.");
                    return CallToolResult::success(vec![ContentBlock::text(refused.to_string())]).into();
                }
                let tool_name = args.get("tool_name").and_then(Value::as_str).unwrap_or("").to_owned();
                let input = args.get("input").cloned().unwrap_or(Value::Object(Map::new()));
                let tool_use_id = args.get("tool_use_id").and_then(Value::as_str).map(str::to_owned);
                let decision = self.host.agent().request_approval(&self.host, session.as_deref(), &tool_name, input, &Call::of(tool_use_id.as_deref())).await;
                CallToolResult::success(vec![ContentBlock::text(decision.to_string())]).into()
            }
        }
    }
}

impl ServerHandler for AmarkServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(rmcp::model::Implementation::new("amark", env!("CARGO_PKG_VERSION")))
            .with_instructions(
            "AMark is a Markdown editor. These tools read and change the user's open documents, panels and the embedded browser. Start with get_ui_state.",
        )
    }

    async fn list_tools(&self, _request: Option<PaginatedRequestParams>, ctx: RequestContext<RoleServer>) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(self.tools_for(principal_of(&ctx).as_ref()).map(tool_schema).collect()))
    }

    async fn call_tool(&self, request: CallToolRequestParams, ctx: RequestContext<RoleServer>) -> Result<CallToolResponse, ErrorData> {
        let Some(def) = registry::find(request.name.as_ref()) else {
            return Ok(text_error(format!("unknown tool '{}'", request.name)));
        };
        let args = request.arguments.unwrap_or_default();
        let principal = principal_of(&ctx);
        let client = ctx.peer.peer_info().map(|i| i.client_info.name.clone());
        // The chat's agent process hears of its call (see `Connection::amark_called`).
        let process = match &principal {
            Some(Principal::Session(s)) if def.route != Route::Approve => self.host.agent().connection(s),
            _ => None,
        };
        let input = Value::Object(args.clone());
        if let Some(p) = &process {
            p.amark_called(def.name, &input).await;
        }
        let response = match registry::validate(&def.schema, &args) {
            Err(msg) => text_error(format!("invalid arguments for {}: {msg}", def.name)),
            // The client cancelled the request (notifications/cancelled): stop waiting. Dropping
            // the dispatch future cancels a pending approval card and tells the frontend to drop
            // the work.
            Ok(()) => tokio::select! {
                r = self.dispatch(def, args, principal, client) => r,
                _ = ctx.ct.cancelled() => text_error("the request was cancelled"),
            },
        };
        if let Some(p) = &process {
            let (text, is_error) = said(&response);
            p.amark_answered(def.name, &input, &text, is_error);
        }
        Ok(response)
    }
}

/// The text and the error flag of a result, as a chat row shows them.
fn said(response: &CallToolResponse) -> (String, bool) {
    let v = match response {
        CallToolResponse::Complete(result) => serde_json::to_value(result).unwrap_or_default(),
        _ => Value::Null,
    };
    let text = v["content"].as_array().into_iter().flatten().filter_map(|c| c["text"].as_str().or_else(|| (c["type"] == "image").then_some("[image]"))).collect::<Vec<_>>().join("\n");
    (text, v["isError"].as_bool().unwrap_or(false))
}

/// A tool call as the server handles one, without the HTTP transport (tests): the result's text
/// and whether it is an error.
#[cfg(test)]
pub(crate) async fn call_for_test(host: &Host, principal: Principal, name: &str, args: Value) -> (String, bool) {
    let server = AmarkServer { host: host.clone() };
    let def = registry::find(name).unwrap_or_else(|| panic!("unknown tool {name}"));
    let args = args.as_object().cloned().unwrap_or_default();
    registry::validate(&def.schema, &args).unwrap_or_else(|e| panic!("{name}: {e}"));
    let response = server.dispatch(def, args, Some(principal), None).await;
    assert!(matches!(response, CallToolResponse::Complete(_)), "{name}: the call did not complete");
    said(&response)
}

/// The names of the tools a caller is offered (tests).
#[cfg(test)]
pub(crate) fn tools_offered_for_test(host: &Host, principal: Principal) -> Vec<&'static str> {
    AmarkServer { host: host.clone() }.tools_for(Some(&principal)).map(|t| t.name).collect()
}

async fn require_token(State(creds): State<Arc<Credentials>>, mut req: Request, next: Next) -> Result<Response, StatusCode> {
    let h = req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    match creds.authenticate(h) {
        Some(p) => {
            req.extensions_mut().insert(p);
            Ok(next.run(req).await)
        }
        None => Err(StatusCode::UNAUTHORIZED),
    }
}

pub fn router(host: Host, creds: Arc<Credentials>, ct: CancellationToken, port: u16) -> Router {
    let server = AmarkServer { host };
    // Clients on the older protocol get a session, which the server drops after a while without
    // messages (5 min by default): an approval waiting for the user must outlive that.
    let mut sessions = LocalSessionManager::default();
    sessions.session_config.keep_alive = Some(crate::agent::approvals::CLIENT_TOOL_TIMEOUT);
    let service = StreamableHttpService::new(
        move || Ok(server.clone()),
        Arc::new(sessions),
        StreamableHttpServerConfig::default().with_cancellation_token(ct),
    );
    Router::new()
        .nest_service("/mcp", service)
        .layer(middleware::from_fn_with_state(creds, require_token))
        // Outermost: a request from a web page (or for another host name) never reaches the token check.
        .layer(middleware::from_fn_with_state(port, auth::local_only))
}

/// Binds 127.0.0.1:0 and serves in the background. Call from `setup`.
pub fn start(app: &AppHandle) -> std::io::Result<McpInfo> {
    let creds = Arc::new(Credentials::default());
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    // Debug builds only: a token without a chat session, for curl-based checks.
    #[allow(unused_variables)]
    let dev_token = cfg!(debug_assertions).then(|| creds.issue(Principal::Dev));
    let info = McpInfo { url: format!("http://127.0.0.1:{port}/mcp") };
    let ct = CancellationToken::new();
    let router = router(host::of(app), creds.clone(), ct.clone(), port);
    let serve_ct = ct.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::from_std(listener) else {
            crate::diag::error("the MCP server could not take its listener");
            return;
        };
        let stopping = serve_ct.clone();
        let r = axum::serve(listener, router).with_graceful_shutdown(async move { serve_ct.cancelled().await }).await;
        // Handler panics end only their own connection (hyper); the server itself ending early is logged.
        if !stopping.is_cancelled() {
            crate::diag::error(&format!("the MCP server stopped unexpectedly: {r:?}"));
        }
    });
    app.manage(info.clone());
    app.manage(creds);
    app.manage(ShutdownToken(ct));
    #[cfg(debug_assertions)]
    if let (Ok(path), Some(token)) = (std::env::var("AMARK_MCP_INFO"), dev_token) {
        let body = serde_json::json!({"url": info.url, "token": token}).to_string();
        if write_private(std::path::Path::new(&path), body.as_bytes()).is_ok() {
            app.manage(InfoFile(std::path::PathBuf::from(path)));
        }
    }
    Ok(info)
}

/// The `AMARK_MCP_INFO` file (debug builds), deleted on shutdown.
pub struct InfoFile(pub std::path::PathBuf);

/// Creates (or truncates) a file readable by the owner only.
#[cfg(debug_assertions)]
fn write_private(path: &std::path::Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    // An existing file keeps its old mode through `open`: tighten it too.
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    f.write_all(body)
}

pub struct ShutdownToken(pub CancellationToken);

/// Stops the server and removes the debug info file. Called on app exit.
pub fn shutdown(app: &AppHandle) {
    if let Some(t) = app.try_state::<ShutdownToken>() {
        t.0.cancel();
    }
    if let Some(f) = app.try_state::<InfoFile>() {
        let _ = std::fs::remove_file(&f.0);
    }
}

/// A browser call as the page gets it: only AMark says where a key press is bound to (`focus`)
/// and which option of a menu a choice is (`option`), from the approval; whatever the caller put
/// under those names is dropped.
fn bind_op(mut op: Value, focus: Option<&str>, option: Option<&crate::browser::automation::Picked>) -> Value {
    if let Some(o) = op.as_object_mut() {
        o.remove("focus");
        o.remove("option");
        if let Some(focus) = focus {
            o.insert("focus".into(), Value::String(focus.to_owned()));
        }
        if let Some(option) = option {
            o.insert("option".into(), serde_json::json!(option));
        }
    }
    op
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_amark_binds_a_key_press_or_a_choice() {
        use crate::browser::automation::{BrowserOp, Picked};
        let from_agent = serde_json::json!({"op": "select", "ref": "a1-e2", "value": "Standard", "option": {"value": "del", "label": "Delete"}, "focus": "a1-e9"});
        let free: BrowserOp = serde_json::from_value(bind_op(from_agent.clone(), None, None)).unwrap();
        assert!(matches!(free, BrowserOp::Select { option: None, .. }), "what the agent sent is dropped");
        let shown = Picked { value: "std".into(), label: "Standard delivery".into() };
        let held: BrowserOp = serde_json::from_value(bind_op(from_agent, None, Some(&shown))).unwrap();
        assert!(matches!(held, BrowserOp::Select { option: Some(o), .. } if o == shown));
        let key: BrowserOp = serde_json::from_value(bind_op(serde_json::json!({"op": "press", "key": "Enter", "focus": "a1-e9"}), Some("a1-e2"), None)).unwrap();
        assert!(matches!(key, BrowserOp::Press { focus: Some(f), .. } if f == "a1-e2"));
    }

    #[cfg(debug_assertions)]
    #[test]
    fn info_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("info.json");
        std::fs::write(&p, "old").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_private(&p, b"{}").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{}");
        let q = d.path().join("new.json");
        write_private(&q, b"x").unwrap();
        assert_eq!(std::fs::metadata(&q).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn core_document_tools_are_marked_always_loaded() {
        for name in ALWAYS_LOADED {
            let def = registry::find(name).unwrap_or_else(|| panic!("{name} is not in the registry"));
            let json = serde_json::to_value(tool_schema(def)).unwrap();
            assert_eq!(json["_meta"]["anthropic/alwaysLoad"], true, "{name}");
        }
        let other = serde_json::to_value(tool_schema(registry::find("browser_click").unwrap())).unwrap();
        assert!(other.get("_meta").is_none());
    }

    #[test]
    fn every_registry_tool_converts_to_an_mcp_tool() {
        for def in registry::tools() {
            let t = tool_schema(def);
            assert_eq!(t.name, def.name);
            assert!(t.input_schema.contains_key("properties"));
        }
    }
}
