//! What the agent code (the session manager, the approval flow and the MCP server) needs from the
//! app around it: storage, events to the window, the browser panel, the UI bridge and the source
//! trail. In the app this is the Tauri `AppHandle`; the parity suite (`agent/parity`) puts a
//! scripted stand-in behind it, so that it runs the very code that asks the user and dispatches a
//! tool call, without a window or a web view.
//!
//! Nothing here decides anything: every method forwards to the module that does.

use super::manager::AgentManager;
use crate::browser::automation::{BrowserError, BrowserOp, Identity};
use crate::browser::{AgentUse, ApprovalTarget};
use crate::db::Db;
use crate::mcp::auth::Credentials;
use crate::sources::MayRead;
use serde_json::Value;
use std::any::Any;
use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Url};

/// A future a trait object can return (no dependency needed for async trait methods).
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub type Host = Arc<dyn AppHost>;

/// The answer of a UI bridge or source trail call: the result, or what to tell the agent.
pub type Outcome = Result<Value, String>;

pub trait AppHost: Send + Sync + 'static {
    fn db(&self) -> &Db;
    /// An event to the app's window.
    fn emit(&self, event: &str, payload: Value);
    /// The one session manager of the app.
    fn agent(&self) -> Arc<AgentManager>;
    /// Where the MCP server listens; `None` when it is not running.
    fn mcp_url(&self) -> Option<String>;
    fn credentials(&self) -> Arc<Credentials>;

    // ---- the browser panel (see the functions of the same names in `crate::browser`) ----

    fn approval_target<'a>(&'a self, tool_name: &'a str, input: &'a Value) -> BoxFuture<'a, Option<ApprovalTarget>>;
    fn tab_page(&self, tab: Option<u32>) -> BoxFuture<'_, Option<(u32, String)>>;
    fn tab_info(&self, tab: u32) -> Option<(String, String)>;
    fn identify<'a>(&'a self, tab: u32, r#ref: Option<&'a str>, choice: Option<&'a str>) -> BoxFuture<'a, Identity>;
    fn mark<'a>(&'a self, tab: u32, r#ref: &'a str, mark_id: &'a str, action: &'a str) -> BoxFuture<'a, bool>;
    fn unmark<'a>(&'a self, tab: u32, mark_id: &'a str) -> BoxFuture<'a, ()>;
    /// Marks a tab as in use by the agent of the chat `by` (its session id) for as long as the
    /// returned value lives.
    fn agent_uses(&self, tab: u32, what: AgentUse, by: Option<&str>) -> Box<dyn Any + Send>;
    /// The turn of the chat `session` ended: the tabs stop saying what its agent just did (see
    /// `browser::turn_ended`); other chats' marks stay.
    fn turn_ended(&self, _session: &str) {}
    fn visited_origins(&self) -> HashSet<String>;
    fn mark_visited(&self, url: &Url);
    /// `by`: the chat (session id) the call is for, which the tab's mark belongs to.
    fn run_browser<'a>(&'a self, tab: Option<u32>, op: BrowserOp, by: Option<&'a str>) -> BoxFuture<'a, Result<Value, BrowserError>>;

    // ---- the UI bridge and the source trail ----

    fn bridge<'a>(&'a self, tool: &'a str, args: Value, timeout: Duration) -> BoxFuture<'a, Outcome>;
    fn capture_source<'a>(&'a self, tab: Option<u32>, may_read: MayRead, by: Option<&'a str>) -> BoxFuture<'a, Outcome>;
    fn check_sources<'a>(&'a self, markdown: &'a str, may_read: MayRead) -> BoxFuture<'a, Outcome>;
    /// The Markdown of an open document (or file), as the editor has it.
    fn document_text<'a>(&'a self, path: Option<&'a Value>) -> BoxFuture<'a, Result<String, String>>;
}

/// The running app as a [`Host`].
pub fn of(app: &AppHandle) -> Host {
    Arc::new(app.clone())
}

impl AppHost for AppHandle {
    fn db(&self) -> &Db {
        self.state::<Db>().inner()
    }

    fn emit(&self, event: &str, payload: Value) {
        let _ = Emitter::emit(self, event, payload);
    }

    fn agent(&self) -> Arc<AgentManager> {
        self.state::<Arc<AgentManager>>().inner().clone()
    }

    fn mcp_url(&self) -> Option<String> {
        self.try_state::<crate::mcp::McpInfo>().map(|i| i.url.clone())
    }

    fn credentials(&self) -> Arc<Credentials> {
        self.state::<Arc<Credentials>>().inner().clone()
    }

    fn approval_target<'a>(&'a self, tool_name: &'a str, input: &'a Value) -> BoxFuture<'a, Option<ApprovalTarget>> {
        Box::pin(crate::browser::approval_target(self, tool_name, input))
    }

    fn tab_page(&self, tab: Option<u32>) -> BoxFuture<'_, Option<(u32, String)>> {
        Box::pin(crate::browser::tab_page(self, tab))
    }

    fn tab_info(&self, tab: u32) -> Option<(String, String)> {
        crate::browser::tab_info(self, tab)
    }

    fn identify<'a>(&'a self, tab: u32, r#ref: Option<&'a str>, choice: Option<&'a str>) -> BoxFuture<'a, Identity> {
        Box::pin(crate::browser::automation::identify(self, tab, r#ref, choice))
    }

    fn mark<'a>(&'a self, tab: u32, r#ref: &'a str, mark_id: &'a str, action: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(crate::browser::automation::mark(self, tab, r#ref, mark_id, action))
    }

    fn unmark<'a>(&'a self, tab: u32, mark_id: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(crate::browser::automation::unmark(self, tab, mark_id))
    }

    fn agent_uses(&self, tab: u32, what: AgentUse, by: Option<&str>) -> Box<dyn Any + Send> {
        Box::new(crate::browser::agent_uses(self, tab, what, by))
    }

    fn turn_ended(&self, session: &str) {
        crate::browser::turn_ended(self, session);
    }

    fn visited_origins(&self) -> HashSet<String> {
        crate::browser::visited_origins(self)
    }

    fn mark_visited(&self, url: &Url) {
        crate::browser::mark_visited(self, url)
    }

    fn run_browser<'a>(&'a self, tab: Option<u32>, op: BrowserOp, by: Option<&'a str>) -> BoxFuture<'a, Result<Value, BrowserError>> {
        Box::pin(crate::browser::automation::run_by(self, tab, op, by))
    }

    fn bridge<'a>(&'a self, tool: &'a str, args: Value, timeout: Duration) -> BoxFuture<'a, Outcome> {
        Box::pin(async move {
            let bridge = self.state::<Arc<crate::mcp::bridge::Bridge>>();
            bridge.request_app(self, tool, args, timeout).await
        })
    }

    fn capture_source<'a>(&'a self, tab: Option<u32>, may_read: MayRead, by: Option<&'a str>) -> BoxFuture<'a, Outcome> {
        Box::pin(crate::sources::tools::capture_source(self, tab, may_read, by))
    }

    fn check_sources<'a>(&'a self, markdown: &'a str, may_read: MayRead) -> BoxFuture<'a, Outcome> {
        Box::pin(crate::sources::tools::check_document(self, markdown, may_read))
    }

    fn document_text<'a>(&'a self, path: Option<&'a Value>) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(crate::sources::tools::document_text(self, path))
    }
}
