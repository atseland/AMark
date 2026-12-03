//! The parity suite: the acceptance test of "the experience does not change with the agent"
//! (docs/PLAN.md, M8). Scripted scenarios run against a stub of each agent; the resulting chat
//! items, cards and outcomes are put into a form without anything that may differ from run to run
//! and compared with one expected transcript per scenario (`golden/*.json`).
//!
//! Everything but the agent is the real thing: the session manager, the provider under test (its
//! process, command line and protocol), the MCP server over HTTP on 127.0.0.1, the approval flow
//! and the store. Only what lies behind [`AppHost`](super::host::AppHost) is scripted
//! (`host.rs`): the browser panel and the UI bridge.
//!
//! This is a unit-test module of the crate, not an integration test under `tests/`: it needs the
//! manager, the store, the MCP router and the host trait, none of which are part of the crate's
//! public interface, and it should not be a reason to make them so.
//!
//! # Adding an agent
//! 1. Write its stub: an executable (Python 3, `stub_common.py` has the script reader and an MCP
//!    client) that speaks the agent's protocol and plays the script (see below). Where the agent
//!    would ask for one of its own tools, the stub asks in its protocol; where it would call an
//!    AMark tool, it calls the MCP server it was given.
//! 2. Implement [`Stub`] for it and add **one line** to [`stubs`].
//!
//! Every scenario then runs for it too and must give the same transcript. What may differ between
//! agents is left out of the transcript on purpose: model names, token counts and cost (checked
//! for presence only), ids.
//!
//! # The script
//! `script.json` next to the stub: `{"turns": [[step, ...], ...]}`, one list per message the stub
//! receives, across restarts. `$WS` is already replaced by the chat's folder. Steps:
//! - `{"say": text}` / `{"think": text}`: streamed;
//! - `{"say_resumed": true}`: says `resumed: yes` when the process was started to continue the
//!   conversation the stub began earlier, else `resumed: no`;
//! - `{"mcp": {"tool", "input"}}`: a call of the AMark tool `tool`, as this agent makes it;
//! - `{"own": {"tool", "input", "output", "effect"?}}`: one of the agent's own tools, named and
//!   shaped as in AMark's vocabulary (`provider` notes). When allowed, `"effect": "write"` writes
//!   `input.content` to `input.file_path`, and the row's result is `output`. When declined, the
//!   row is an error whose result is AMark's message;
//! - `{"wait_interrupt": true}`: nothing more until the stop request arrives;
//! - a turn ends with its result (with usage), or as stopped when a stop arrived.
//!
//! To rewrite the expected transcripts after a deliberate change, run with `AMARK_PARITY_BLESS=1`
//! (the first stub writes them) and review the diff.

mod claude;
mod closed;
mod codex;
mod consent;
mod drift;
mod robust;
mod gemini;
mod host;
mod scenarios;

use super::provider::{Provider, ProviderId};
use std::path::Path;
use std::sync::Arc;

/// A scripted stand-in for one agent.
pub trait Stub: Send + Sync {
    fn id(&self) -> ProviderId;
    /// Writes the stub program into `dir` (which holds `script.json`) and returns the provider
    /// under test, pointed at it.
    fn install(&self, dir: &Path) -> Arc<dyn Provider>;
}

/// The agents the suite runs for. The first one writes the expected transcripts.
pub fn stubs() -> Vec<Box<dyn Stub>> {
    vec![Box::new(claude::ClaudeStub), Box::new(codex::CodexStub), Box::new(gemini::GeminiStub)]
}
