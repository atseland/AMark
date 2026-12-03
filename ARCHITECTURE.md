# Architecture

AMark is a Tauri 2 application: a Rust process that owns files, storage, git, the browser views and
the agent, and a React 19 + TypeScript frontend that owns the document model and review. This page
is a map of the code. Related: [docs/PLAN.md](docs/PLAN.md) (design),
[docs/SECURITY.md](docs/SECURITY.md) (threat model), [docs/STATUS.md](docs/STATUS.md) (state).

## Processes and webviews

```mermaid
flowchart LR
  subgraph app["amark process (Rust)"]
    core["commands: files, SQLite, watcher, git, export, policy"]
    mcp["MCP server<br/>127.0.0.1, bearer token"]
    cliep["CLI endpoint<br/>127.0.0.1, own token"]
  end
  main["main webview (React)<br/>the only one with IPC"] <--> core
  tabs["browser tabs<br/>one native WKWebView each, no IPC"]
  core -- "agent.js, native events" --> tabs
  agent["agent CLI: Claude Code, Codex or Gemini<br/>one process per chat"]
  core <-- "stream-json / app-server JSON-RPC / ACP<br/>on stdin / stdout" --> agent
  agent -- "MCP over HTTP" --> mcp
  mcp <-- "UI bridge events" --> main
  mcp --> tabs
  amark["amark command line"] --> cliep
  cliep <--> main
```

- The main window is created in Rust (`src-tauri/src/window.rs`) and holds one app webview, which
  may only ever load the app's own page (`window::main_may_load`).
- Browser tabs are native child `WKWebView`s of the same window, placed over a placeholder element;
  the frontend reports its rectangle (`src-tauri/src/browser/mod.rs`,
  `src/features/browser/useSlotBounds.ts`). Native views paint above HTML, so while an overlay
  covers the panel the view is hidden and a still image shown (`src/features/browser/overlay.ts`).
- IPC is limited to the main webview twice over: the capability file names only that webview
  (`src-tauri/capabilities/default.json`), and the command handler rejects any other label
  (`browser::app_webview_only`). The CSP is in `src-tauri/tauri.conf.json`.

## Frontend

```
src/app/          App, the command bus (commands.ts), keymap.json, workspace persistence, quit flow
src/stores/       zustand stores: documents, layout and panel fitting, folder, settings, ui
src/features/*    editor, comments, review, versions, proposals, policy, sources, browser, chat,
                  git, export, find, search, outline, sidebar, images, diagrams, math, settings, ...
src/bridge/       handlers for the agent's tools and the CLI, with the policy gate and path scope
src/lib/ipc.ts    typed wrappers around Tauri commands (a few features keep their own ipc.ts)
```

A feature folder holds its UI, its store and its pure logic next to the tests. Menu, toolbar and
shortcuts all go through `src/app/commands.ts`; `src/app/keymap.json` is the one list of keys.

## Document model

Each open document is **one Markdown string** (`src/stores/documents.ts`). The Formatted view
(Milkdown / ProseMirror, `src/features/editor/FormattedEditor.tsx`) and the Source view
(CodeMirror 6, `SourceEditor.tsx`) are two views over it. Editors of open tabs stay mounted, so
each keeps its own undo history. Files are saved shortly after the last edit, by an atomic write in
Rust that does not overwrite a file that changed underneath.

**Fidelity layer** (`src/features/editor/fidelity.ts`, `formattedSync.ts`). Milkdown re-serialises
the whole document on every edit, which would rewrite the author's style. AMark detects the
document's own habits so new blocks follow them, and diffs the serialisation before and after an
edit so that only changed blocks (and inside them changed lines) are applied to the original text.
Front matter is split off and kept verbatim.

**Outside writes.** A watcher (`src-tauri/src/watch/mod.rs`) watches the parent folders, ignores
AMark's own writes by content hash and reports changes. The frontend merges them three ways, line
level then word level, with comment markers as indivisible tokens
(`src/features/review/merge3.ts`). A conflict never writes conflict markers: the editor keeps its
text and the user chooses.

## Review

Review compares the current text with a **baseline** (the file as first opened, what has been
accepted since, a saved version, or a git ref).

- **Lanes** (`src/features/review/lanes.ts`) record who wrote each run of the current text: `app`
  (you), `agent`, `incoming` (outside AMark), plus tombstones that remember who deleted text. Edits
  are attributed where the text changes, via `withOrigin` (`origin.ts`). Lanes are stored with the
  baseline, so attribution survives a restart.
- **Changes** (`changes.ts`, `diff.ts`) are hunks between baseline and current text at word,
  sentence or block grain, computed on the text without comment markers and mapped back.
- **Accept** moves text into the baseline; **reject** puts the baseline text back through the editor,
  so it can be undone (`apply.ts`, `undo.ts`).
- In the Formatted view the changes are decorations placed by aligning source offsets with the
  rendered text (`align.ts`, `formattedPlugin.ts`).
- **Audit mode** replays the commits since the last reviewed one and attributes each change to the
  commit that last touched it (`src-tauri/src/audit/mod.rs`, `src/features/review/audit.ts`).

## Comments and markers

Comments and tracked changes live in the Markdown file as HTML comments, so they travel with it:

```
<!--amark: {"author":"Ann","time":"..."}@@body-->anchored text<!--amark-end-->
<!--amark-reply: {...}@@reply-->        <!--amark-ins-->…<!--amark-end-ins-->
```

There is one grammar per language: `src/features/comments/markerGrammar.ts` and
`src-tauri/src/marker_grammar/`; the export filter carries the same prefix. All are tested
against `src-tauri/src/marker_grammar/fixtures/markers.json`. Parsing and edit planning are pure
functions (`src/features/comments/markers.ts`); `formattedPlugin.ts` and `sourceExtension.ts` apply
them in the two editors.

## Storage

Documents stay plain files. Everything else is in
`~/Library/Application Support/com.atseland.amark/`:

| What | Where |
| --- | --- |
| Preferences, recents, drafts, window and workspace state, chats, saved versions, review baselines and lanes, audit pointers, git trust | `amark.db` (SQLite), `src-tauri/src/db/mod.rs` |
| Approvals, proposals, decision log, offline proposal queue | `policy/*.json`, `src-tauri/src/guard/store.rs` |
| Captured pages: metadata, text, screenshot | `sources/<id>/`, `src-tauri/src/sources/model/store.rs` |
| CLI endpoint and token while the app runs | `endpoint.json` |

The schema is a list of numbered migrations recorded in `PRAGMA user_version`; applied entries are
never edited. Approvals are files rather than rows so that the `amark` binary can read and write
them while the app is closed.

## Agent path

**The process** (`src-tauri/src/agent/`). Each chat runs the user's own agent as one long-lived
process, through a **provider** (`provider/mod.rs` states what one must guarantee). There are three:
Claude Code (`provider/claude.rs`, stream-json read by `parser.rs`), Codex (`provider/codex/`,
`codex app-server` JSON-RPC) and Gemini CLI (`provider/gemini.rs` on a generic Agent Client
Protocol client in `provider/acp/`, run under `sandbox-exec`). `provider/version.rs` decides which
agent versions run (the tested one; a newer one after a protocol check; never an older one). A
provider reports the shared `Parsed` events, and everything after
that is the same for all: `items.rs` (chat items), `store.rs`, `turn.rs` (the turn state machine),
the chat panel. `provider/child.rs` starts the process (own process group, clean environment, a
token of its own per process in a private per-run folder); the working directory is the folder the
chat was started in. Tools come from AMark's MCP server. A chat keeps its agent
(`agent_sessions.provider`). `host.rs` is what the agent code and the MCP server need from the app,
so that tests can run them without a window.

**The MCP server** (`src-tauri/src/mcp/`) is streamable HTTP on `127.0.0.1` with a random port.
Requests with an `Origin` header or a foreign `Host` are refused before the token is looked at
(`auth.rs`), which closes the door on web pages and DNS rebinding. `registry.rs` declares every tool
with a policy (read-only, automatic, ask, navigation, image source) and a route: the browser, the
source trail, the approval prompt, or the **UI bridge** (`mcp/bridge.rs` ↔ `src/bridge/index.ts`),
which forwards a call to the frontend and waits for the answer.

**Approvals.** A chat has one of two consent paths (`agent_sessions.consent_path`). Claude Code
asks through `--permission-prompt-tool` (`permission_hook`); the server also checks on dispatch
(`mcp::authorize`), so a client that skips the question gets the card rather than the action. An
agent without such a hook (`server_side`) is asked about by that same check, when the call arrives,
and asks for its own tools through `SessionLink::approve`; both end in
`AgentManager::request_approval`. What a card says and what an answer grants are decided in Rust (`agent/cards.rs`,
`approvals.rs`, `shell.rs` for the narrow read-only command tier). For browser actions the approval
is bound to the element the card described and checked again right before the call runs.

**Browser automation** (`src-tauri/src/browser/`). `agent.js` runs in an isolated content world,
produces a text snapshot with element refs, and a ref never comes to mean another element. Clicks
and keys are real `NSEvent`s where the target can be hit, otherwise emulated, and the result says
which (`automation.rs`, `input.rs`, `events.rs`).

**Read boundary.** Tabs share cookies, so reading a page is granted per site and per chat
(`mcp/policy.rs`), and AMark's own data is closed to every tool that takes a path
(`src-tauri/src/private_data.rs`, plus deny rules passed to Claude's own file tools). The same
list, with the other agents' homes and sign-in files, is denied to Codex through its permission
profile and to Gemini through its sandbox profile.

**Parity.** The author's rule for M8: the experience does not change with the agent.
`src-tauri/src/agent/parity/` runs the same scenarios against a stub of each agent and compares the
chat items, cards and outcomes with one set of golden transcripts.

**Write scope.** Pre-allowed document tools only change Markdown and text documents in the open
folder or in tabs the user opened, never tool configuration folders (`src/bridge/scope.ts`). The
edit policy is applied on top (`src/bridge/policyGate.ts`), and to Claude's own `Edit` / `Write` /
`Bash` in the chat (`src-tauri/src/agent/guard_check.rs`).

## Policy and guard

`src-tauri/src/policy/core.rs` resolves a file's mode (`direct`, `audit`, `propose`, `comment`)
from `.amark/policy.toml` and front matter. `src-tauri/src/guard/` holds the approval store, the
commit check (`check.rs`), the Claude Code `PreToolUse` hook (`hook.rs`, a small shell lexer with
per-command rules) and `amark init` (`init.rs`). These modules use no Tauri types and are compiled
both into the app and into `amark-cli` (`src-tauri/src/bin/amark-cli.rs`), so the hook and the check
work with the app closed. The hook is a heuristic against mistakes, not a sandbox. Accepting a
proposal or approving a file is a webview command, reached by a click and by no agent tool
(`src-tauri/src/proposals/mod.rs`); `amark init`, which needs a terminal, records what it writes.

Other command line functions go to the running app through a second local endpoint with its own
token (`src-tauri/src/cli/mod.rs`, `src/bridge/cliHandlers.ts`).

## Source trail

A capture stores the page's visible text and a screenshot (`src-tauri/src/sources/capture.rs`); its
id derives from address and text. A citation is an ordinary Markdown footnote holding link, date,
quote and a hidden `amark-cite` comment with that id, so there is no side database to lose. The
**quote check** (`sources/model/quote.rs`) normalises both texts and searches; no model is involved.
**Re-check** loads the page again in a background tab and compares (`recheck.rs`). The footnote
grammar exists in TypeScript (`src/features/sources/citations.ts`) and Rust
(`sources/model/citations.rs`) and both must pass `sources/fixtures/citations.json`. The viewer
renders a capture as text and image, never as the page's HTML.

## Git

Git is run as a subprocess through one runner with timeouts and options that neutralise ways a
repository's configuration can start programs, behind a per-repository trust gate
(`src-tauri/src/git/mod.rs`).

## Export

`src-tauri/src/export/stage.rs` prepares a staging folder holding only what may be shared: images
are resolved and copied, markers become tokens. pandoc then runs with the project's own Lua filter
(`export/lua/amark_markers.lua`), which turns markers into `.docx` comments and tracked changes or
notes and `<ins>` / `<del>` for HTML and PDF. `docx.rs` adds reply threading, `sanitize.rs` cleans
HTML output, and PDF goes through typst. Neither tool is bundled.

## Testing

- **Unit and component tests**: vitest with jsdom (`src/**/*.test.ts(x)`), including the real
  Milkdown pipeline for round trips and decorations; `cargo test` for the Rust side.
- **Agent parity** (`src-tauri/src/agent/parity/`): scripted scenarios run against a stub of each
  agent (a real process speaking its protocol and calling the real MCP server) and must give the
  same chat items, cards and outcomes (`golden/*.json`); the two consent paths are compared call by
  call. Needs `python3`.
- **Property tests**: marker parsing, the fidelity round trip and review operations
  (`*.property.test.ts`); quote matching and citation parsing with `proptest`.
- **Shared fixtures** keep the TypeScript and Rust grammars in step (markers and citations, above).
- **Real-app runs**: debug builds have environment hooks (`AMARK_EVAL`, `AMARK_SNAPSHOT`,
  `AMARK_BROWSER_SCRIPT`, `AMARK_MCP_INFO`, `AMARK_MULTI_INSTANCE`; see
  `src-tauri/src/snapshot.rs` and `browser/debug.rs`) that end-to-end scripts drive with an isolated
  `HOME`, local test pages and a stub `claude`. Those scripts are not part of the repository, and
  the hooks that run code are compiled out of release builds.
