# AMark — plan and architecture

AMark is a local-first Markdown editor with in-file comments, review of changes and saved
versions, with:

1. **A simple browser panel** that sits in split view next to the Markdown editor.
2. **An agent chat panel** whose agent can drive the whole UI: workspace, documents, review,
   and the browser.

`docs/STATUS.md` has the current state and `docs/DEVLOG.md` the milestone log; this plan records the
design and the decisions behind it.

## Clean-room rules

- AMark's code, CSS, icons, text and assets are its own. Do not copy them from other applications;
  re-implement behaviour.
- Pandoc/Typst are optional, found on `PATH` (`brew install pandoc typst`); show a clear message
  when missing. No bundled third-party binaries.
- No personal paths or data in fixtures.

## Stack

- **Shell**: Tauri 2 (Rust), `tauri` with the `unstable` feature (multi-webview). macOS first.
- **Frontend**: Vite + React 19 + TypeScript + Tailwind CSS 4. State: zustand. Split panes:
  `react-resizable-panels`. Package manager: **pnpm**.
- **Editors**: Formatted view = Milkdown 7 (Crepe) on ProseMirror; Source view = CodeMirror 6
  (`@codemirror/lang-markdown`). Both edit one shared Markdown string per document.
- **Storage**: SQLite via `rusqlite` (bundled) in `~/Library/Application Support/com.atseland.amark/amark.db`.
- **Files**: `notify` crate for watching; all disk I/O in Rust commands.
- **Agent**: the user's own `claude` CLI, started headless by the Rust side; AMark exposes its UI
  as an MCP server over HTTP on 127.0.0.1 with a bearer token.

Identity: product name `AMark`, bundle id `com.atseland.amark`, binary `amark`.

## Layout

```
┌──────────┬─────────────────────────────┬──────────────────────┬───────────────┐
│ Sidebar  │ Editor workspace            │ Browser panel        │ Agent chat    │
│ Files    │ tab strip                   │ ◀ ▶ ⟳ [address bar]  │ messages      │
│ Search   │ toolbar (view toggle, …)    │                      │ tool calls    │
│ Outline  │ editor (Formatted/Source)   │ (native child        │ approvals     │
│          │ + comment cards gutter      │  WKWebView, placed   │               │
│          │ right drawer: Versions /    │  over this div)      │ [composer]    │
│          │ Review                      │                      │               │
└──────────┴─────────────────────────────┴──────────────────────┴───────────────┘
```
All panels except the editor can be toggled; every divider is draggable; layout persisted.
Shortcuts: Mod-Shift-B is taken (blockquote), so: **Mod-Alt-B** toggle browser, **Mod-Alt-J**
toggle chat, **Mod-Alt-S** toggle sidebar, **Mod-L** focus browser address bar when browser focused.

## Browser panel (native child webview)

- Created with `window.add_child(WebviewBuilder::new("browser-<id>", WebviewUrl::External(url)), pos, size)`
  (Tauri `unstable`). The React panel renders a placeholder `<div>`; a `ResizeObserver` +
  window-resize listener sends its rect (CSS px × zoom) to `browser_set_bounds`. Hidden panel →
  `webview.hide()`; shown → `show()` + bounds.
- Native webviews paint above HTML. While a modal/menu overlaps the browser, hide the webview and
  show a static screenshot in the placeholder instead.
- Chrome: back, forward, reload/stop, address bar (URL or search → DuckDuckGo), loading bar,
  page title. Single tab is enough for v1 (structure the state so tabs can be added).
- State events from Rust → frontend: `browser://state {id,url,title,loading,canGoBack,canGoForward}`
  via `on_navigation` / `on_page_load` plus an injected script that reports title/history changes.
- Popups/`target=_blank` → navigate the same webview. `open_external_url` for "Open in default browser".
- **Agent control** (no CDP in WKWebView): an init script (`initialization_script`) installs
  `window.__amarkAgent` with: `snapshot()` (ARIA-ish tree text with refs `[ref=a<gen>-eN]`, plus
  visible text and URL), `click(ref)`, `type(ref,text,{submit})`, `press(key)`, `scroll(dx,dy|ref)`,
  `select(ref,value)`, `hover(ref)`, `waitFor({text|selector|timeoutMs})`, `getText(ref?)`.
  Refs are stored in a per-page WeakRef map with a generation id; unknown/stale ref → error
  "stale ref, take a fresh snapshot". Rust calls these through `webview.with_webview(...)` →
  `WKWebView.callAsyncJavaScript:arguments:inFrame:inContentWorld:completionHandler:` (objc2 /
  objc2-web-kit), which returns the JSON result. Run the agent script in an isolated
  `WKContentWorld` if practical so pages can't tamper with it.
- Screenshots: `WKWebView.takeSnapshotWithConfiguration:completionHandler:` → PNG → base64.
- Output bounding: cap snapshot text (e.g. 40k chars), say what was omitted.

## Agent chat

- Rust spawns, per chat session: `claude -p --input-format stream-json --output-format stream-json
  --verbose --mcp-config <tmp json> --permission-prompt-tool mcp__amark__approve
  --append-system-prompt <AMark UI briefing> [--resume <session_id>] [--model <m>]`,
  cwd = the open folder (or home). One long-lived process per session; user turns are written as
  stream-json lines to stdin. stdout lines are parsed and forwarded as `agent://event` to the UI.
  Interrupt = send interrupt control message, falling back to killing the process; `--resume` next turn.
- Pre-allowed tools: `mcp__amark__*` (read-only ones) plus Claude's `Read/Glob/Grep`; everything
  else asks through `mcp__amark__approve`, which shows a card in the chat (Allow once / Always this
  session / Deny).
- Chat UI: message list with streaming text (Markdown rendered), collapsible tool-call rows with
  inputs/results, approval cards, session list + "New chat", model picker, stop button, cost/usage
  line from the `result` event. Check `claude` exists and `claude auth status`; show a clear sign-in hint.
- Sessions persisted in SQLite (`agent_sessions`: id, claude_session_id, title, cwd, created/updated)
  and messages for display (`agent_messages`).

## MCP server (AMark → agent)

- Rust, `rmcp` crate (streamable HTTP transport) on axum, bound to 127.0.0.1:<random>, header
  `Authorization: Bearer <random token>`. Written into the per-session `--mcp-config` as
  `{"mcpServers":{"amark":{"type":"http","url":…,"headers":{…}}}}`.
- Tools that need UI state are forwarded to the frontend through a **UI bridge**: Rust emits
  `ui-bridge://request {id, tool, args}`; the frontend handles it and calls
  `ui_bridge_respond(id, result|error)`; Rust awaits a oneshot with a timeout.
- Tool set (names prefixed `amark_` are not needed; server name is `amark`):
  - workspace: `get_ui_state` (panels, layout sizes, open tabs, active doc, view mode, selection,
    folder), `set_panels` (show/hide/resize sidebar/browser/chat/drawer), `list_files`,
    `open_document` (path, optional line/heading, pane), `close_tab`, `focus` (editor/browser/chat).
  - documents: `read_document` (path or active; markdown with line numbers option), `get_selection`,
    `edit_document` (exact old/new string replacement, or line range replace; goes through the
    editor so it is undoable and shows as an in-app change in review), `insert_text` (at cursor/line),
    `set_view_mode`, `save_version` (name), `list_versions`, `add_comment` (anchor text, body),
    `list_comments`, `reply_comment`, `list_changes`, `accept_change`, `reject_change`, `find` .
  - browser: `browser_open` (url; shows panel), `browser_navigate` (url | back | forward | reload),
    `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`,
    `browser_select`, `browser_hover`, `browser_wait_for`, `browser_evaluate` (expression → JSON),
    `browser_screenshot` (MCP image content), `browser_get_state`.
  - `approve` (permission prompt tool, see Agent chat).

## Editor features (core scope)

Order of work:

- **M0 Foundation**: Tauri+Vite scaffold, layout shell with all panels (browser/chat placeholders),
  folder open + file tree, recents, tabs, Mod-N drafts, open/save (file saves as you type,
  debounced), Formatted/Source views (Mod-R) sharing one document, theme light/dark/system, zoom,
  settings window/dialog skeleton + `app_settings` JSON prefs, core formatting shortcuts,
  drag-drop/Finder open (`.md` document type), window geometry persistence.
- **M1 Browser panel** (above).
- **M2 Agent chat + MCP server + UI bridge** (above), incl. all workspace/document/browser tools that
  exist so far.
- **M3 Editor core (P0)**: in-file comments (marker format, cards gutter, Mod-Alt-M,
  replies), saved versions (snapshots, versions drawer, read-only view, restore), baseline review
  (diff baseline↔current at word/sentence grain, in-app vs incoming origin, accept/reject,
  next/prev, list), file watcher + three-way merge of outside writes (one undo step, keep
  overwritten text), find/replace, folder full-text + fuzzy name search, outline, export to
  .docx/.pdf via pandoc/typst when present. Extend the MCP tools to cover these.
- **M4 Editor extras (P1)**: images paste-to-folder, Mermaid + KaTeX, git (versions as commits, changed
  files), focus/typewriter modes, front matter, multiple windows, `amark` CLI (`open`, `review`,
  `versions`, `show`, `diff`) + `amark mcp`.

## Conventions

- Rust: `src-tauri/src/{main.rs,lib.rs,commands/*,db/*,fs/*,browser/*,agent/*,mcp/*}`. Errors as
  `thiserror` enums serialised to `{kind,message}`. `cargo clippy` clean.
- TS: `src/{app,components,features/<feature>,stores,lib,bridge}`. Tauri calls only through typed
  wrappers in `src/lib/ipc.ts`. Strict TS. `pnpm typecheck`, `pnpm lint`, `pnpm test` (vitest) must pass.
- Unit-test pure logic (marker parsing, diff/review, merge, snapshot shaping) — those are where bugs hide.
- Keep `docs/STATUS.md` (current state) and `docs/DEVLOG.md` (a section per milestone: what works, what's stubbed, how verified) updated.

## Contract between M1 (browser) and M2 (agent/MCP) — built in parallel

M1 owns `src-tauri/src/browser/**` and `src/features/browser/**` (replaces the placeholder
`src/features/panels/BrowserPanel.tsx` usage). M2 owns `src-tauri/src/agent/**`,
`src-tauri/src/mcp/**`, `src/features/chat/**`, `src/bridge/**`. Shared files (`lib.rs`,
`Cargo.toml`, `package.json`, `App.tsx`, `stores/layout.ts`): re-read right before editing, make
minimal additive edits, add deps only with `cargo add` / `pnpm add`.

M1 exposes this Rust API (M2 calls it from MCP tool handlers; until M1 lands, M2 may compile
against a stub with the same signature in `browser/automation.rs` only if the file doesn't exist yet):

```rust
// src-tauri/src/browser/automation.rs
#[derive(serde::Deserialize, serde::Serialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum BrowserOp {
    Open { url: Option<String> },            // ensure panel visible + webview exists, optional navigate
    Navigate { url: String },
    Back, Forward, Reload,
    GetState,                                  // {url,title,loading,canGoBack,canGoForward,visible}
    Snapshot { max_chars: Option<usize> },     // {url,title,tree,text,omitted:[..]}
    Click { r#ref: String },
    Type { r#ref: String, text: String, submit: Option<bool>, clear: Option<bool> },
    Press { key: String },
    Scroll { r#ref: Option<String>, dx: Option<f64>, dy: Option<f64> },
    Select { r#ref: String, value: String },
    Hover { r#ref: String },
    WaitFor { text: Option<String>, selector: Option<String>, timeout_ms: Option<u64> },
    Evaluate { expression: String },           // JSON-serialisable result
    Screenshot,                                // {png_base64,width,height}
}
pub async fn run(app: &tauri::AppHandle, op: BrowserOp) -> Result<serde_json::Value, BrowserError>;
// BrowserError: thiserror, Serialize as {kind,message}; kinds include
// "not_open", "stale_ref", "timeout", "script", "navigation", "internal".
```
Opening/showing the browser panel from Rust: M1 emits `browser://show` so the frontend layout
makes the panel visible, then waits for the first `browser_set_bounds` before creating the webview.

## M5 Agent edit policy (per-file modes, proposals, hooks)

Goal: the user decides per file how freely agents may change it, without slowing long runs down and
without having to remember to "connect" an agent before work starts. Enforcement is **hooks only**
(Claude Code `PreToolUse` + git `pre-commit`): it stops agents that make mistakes or forget the
rules, not an agent that deliberately works around them (accepted trade-off; no CI/server layer).

### Principles

- **The file only ever holds approved content** for files in `propose` mode. Pending proposals live
  outside the file (raw readers such as Claude Code must never see half-approved instructions;
  in-file `<!--amark-ins/del-->` markers would expose both old and new text).
- **Approval only by a click in the AMark UI.** No MCP tool, CLI command or hook can approve. The
  existing MCP `accept_change` / `accept_all` / `set_baseline*` refuse for `propose` files.
- **Edits the user types in AMark are approved** by definition (saving a `propose` file in the
  editor records it as approved). Edits from the in-app agent become proposals.
- **Private by default:** approvals, proposals and the decision log live in AMark's app data, not
  in the repo. Only `.amark/policy.toml` (and the hook config) are meant to be committed.

### Modes (`.amark/policy.toml`)

```toml
"CLAUDE.md"             = "propose"
"**/CLAUDE.md"          = "propose"
"AGENTS.md"             = "propose"
".amark/policy.toml"    = "propose"
".claude/settings.json" = "propose"
"docs/notat.md"         = "audit"
"drafts/**"             = "direct"
```

| Mode | Agent may | Review |
| --- | --- | --- |
| `direct` (default for unmatched files) | write | after the fact, per run (today's review + reasons) |
| `audit` ("free with after-the-fact review") | write and commit | git-based: everything since the last reviewed commit, attributed per commit |
| `propose` | only propose (`propose_edit` / `amark propose`) | proposal cards with reason; accept writes the file and records the approval |
| `comment` | only add comments / replies | comments in the file; content edits refused |

- Project root = git top level, else the nearest ancestor holding `.amark/`. Keys are globs relative
  to the root. Exact path beats glob; among globs the longest pattern wins. Invalid or unreadable
  policy file: the default protected set (CLAUDE.md, AGENTS.md, .amark/policy.toml,
  .claude/settings.json) is treated as `propose`, and the approved policy (record, else git `HEAD`)
  and the last version that could be read keep applying next to it (strictest answer wins); files
  none of them name are `direct`. The UI says the policy is broken for as long as it is (M7).
- Front matter `amark: { agent: <mode> }` can only make a file **stricter**
  (direct < audit < propose; comment is strictest for edits).
- `audit` without git behaves as `direct`.
- One shared Rust module (`src-tauri/src/policy/`) used by the app and by `amark-cli`.

### Approval store (app data, shared by app and CLI)

- Per canonical path: approved content + its SHA-256. With no record, the approved content is the
  file at git `HEAD` (or, outside git, the content when AMark first applied the policy).
- `amark check` only needs this store and git; it works when AMark is not running.

### Proposals and decisions (M5b)

- MCP `propose_edit` (in-app server and `amark mcp`): same edit forms as `edit_document`
  (old/new string or line range) or full `content`, plus required `reason`, optional `sources`
  (URLs, used by M5c). Records a proposal {id, path, base hash, proposed text, reason, author
  (in-app agent, or the MCP client's name), time}. The file is not touched. The result tells the
  agent the proposal id and to continue working and mention it in its summary.
- `amark propose <file> --reason "…" [--from <file> | stdin]`. When AMark is not running, proposals
  from the CLI / stdio MCP go to a queue directory in app data and are imported on start.
- In-app agent: `edit_document` / `insert_text` / `insert_image` / `restore_version` /
  `reject_change(s)` / `add_comment` on a `propose` file are converted to proposals (result says
  so); on a `comment` file, only `add_comment` / `reply_comment` are allowed.
- `edit_document` and `insert_text` take an optional `reason`, shown on agent change cards in the
  review drawer (`direct` mode).
- Review drawer → **Proposals** list for the active document (and a count for the folder): word-level
  diff against the current approved text, reason, author, time, sources. **Accept** writes the file
  (guarded write; proposals on an older base are rebased with the existing three-way merge, a
  conflict marks the proposal as conflicting) and records the approval. **Reject** asks for an
  optional reason and goes to the decision log.
- Decision log: `list_decisions` (MCP) and `amark decisions [file]`. Re-proposing text identical to
  a rejected proposal is refused with the earlier reason unless `resubmit: true` with a new reason.
- Outside writes to a `propose` file (an agent without hooks, the user in another editor): no
  automatic revert. The document shows a banner "Changed outside AMark — not approved" with
  **Approve** and **Revert to approved**.

### Hooks (`amark init`, `amark check`, `amark hook pre-tool`)

- `amark init` (interactive TTY only; never loosens existing rules): creates `.amark/policy.toml`
  with the default protected set if missing; merges a `PreToolUse` hook
  (`matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash"`, command `amark hook pre-tool`) into
  `.claude/settings.json`; installs `.git/hooks/pre-commit` running `amark check --staged` (if a
  foreign hook or `core.hooksPath` exists: does not overwrite, prints how to add the line); adds the
  policy block below to `CLAUDE.md` / `AGENTS.md` between `<!-- amark:policy -->` markers
  (Norwegian if the file is Norwegian, else English). Content written by init counts as approved.
  Warns when `amark` is not on PATH.
- `amark hook pre-tool`: reads the Claude Code hook JSON on stdin and answers with
  `permissionDecision: "deny"` + a reason the agent can act on, or allows:
  - Edit/Write/MultiEdit/NotebookEdit on a `propose`/`comment` file → deny, "use `propose_edit` /
    `amark propose`".
  - Bash: write-like use of a protected path (`>`/`>>`, `tee`, `sed -i`, `perl -i`, `cp`/`mv`/`rm`/
    `ln`/`truncate`/`dd` targeting it) → deny; `git commit` with `--no-verify`/`-n`,
    `core.hooksPath`, writes to `.git/hooks`, writes into AMark's app data, `amark init` → deny.
    Reading commands and plain `git add`/`git commit` are allowed. Heuristic by design.
- `amark check [--staged]`: for every `propose`/`comment` path, the staged (or working tree)
  content must equal the approved content (for `comment`: equal after stripping AMark comment
  markers). Exit 1 with a message naming the file and the way forward (propose, or approve in
  AMark). Other modes always pass.

Policy block for CLAUDE.md / AGENTS.md (Norwegian variant; English is a direct translation):

```markdown
## Endringer i beskyttede filer går via AMark

Filene merket `propose` i `.amark/policy.toml` (blant annet denne filen) styrer hvordan
alle agenter jobber i prosjektet. En feil eller en instruks plantet av en nettside her
blir værende og påvirker hver kjøring etter denne. Derfor går endringer i dem som
forslag som brukeren godkjenner i AMark, ikke som direkte redigering.

- Bruk `propose_edit` (MCP) eller `amark propose <fil>`, og skriv en kort begrunnelse.
  Ta med kilden hvis endringen bygger på noe du har lest på nettet.
- Du trenger ikke vente på svar. Jobb videre, og nevn forslaget i oppsummeringen din.
- Blir du stoppet av en hook eller av commit-sjekken, er det med vilje. Ikke prøv andre
  måter å skrive filen eller committe på (skript, `sed`, `--no-verify`).
- Avviste forslag står i `amark decisions`. Ikke foreslå det samme på nytt uten ny
  begrunnelse.
```

### Audit mode (M5a)

- Reviewed pointer per canonical path in the app DB (commit hash). Review baseline = file at that
  commit; changes since then (commits + uncommitted) are attributed to the commit that last touched
  them (blame-like replay of `reviewed..HEAD`), cards show short hash, author (incl.
  `Co-Authored-By`), subject.
- Accept per change or all; when nothing is left, the pointer moves to `HEAD`. **Mark reviewed up
  to HEAD** button.
- Reject: when the file's working tree equals `HEAD`, AMark writes the reverted text and commits
  only that file with message `Rejected in AMark: <reason>` (hardened git flags, trust gate);
  otherwise it falls back to today's uncommitted revert and says so.
- Sidebar badge "N new commits since reviewed" for audit files in the open folder (recomputed on
  folder open, window focus and watcher events). `amark review <file>` opens it in review.

### Split

- **M5a**: policy module + resolution + front matter override, mode badge on the tab and a
  "Agent mode" menu (writes `.amark/policy.toml`; the user's own change counts as approved), audit
  mode end to end.
- **M5b**: approval store, proposals (MCP, CLI, queue, drawer UI, accept/reject), reasons on agent
  edits, decision log, outside-write banner, MCP restrictions, `amark init` / `check` /
  `hook pre-tool`, policy block text.
- **M5c** (later): source trail (captured pages, quote check, footnotes) feeding proposals.

## M6 Completion, hardening and security

Goal: finish the functionality planned in M0–M5b (the partial items and known gaps in
`docs/STATUS.md`), then harden it and close security holes. Out of scope (new features, decided
by the orchestrator): multiple windows / split editor panes, Excalidraw, M5c source trail, update
check, P2 items, code signing.

Roles: Sonnet 5.5 implements (phase 1), Opus 5.5 (effort medium) hardens and Fable 5.2 (effort
medium) closes security holes (phase 2), GPT-6.2 Astra reviews (phase 3), the orchestrator merges
every branch into `main` and verifies findings before they are fixed.

### Phase 1 streams (parallel, one git worktree/branch each)

- **S1 Editor and workspace** (`src/features/{editor,workspace,settings,sidebar,outline,images}`,
  `src/app`, quit flow in `src-tauri/src/{lib.rs,window.rs}`): tab reordering by drag (persisted);
  heading anchor links (`#slug`, `other.md#slug`, GitHub-style slugs shared with the outline);
  Settings UI for `diff_granularity`, `reviewer_name` and the agent's comment author name; quit via
  Dock / logout / `applicationShouldTerminate` goes through the quit dialog; plain HTML comments
  render muted in the Formatted view (like the policy markers) without breaking the round trip;
  Mod-Shift-I link binding; a keyboard-shortcut overlay (Mod-/); dropping files inserts at the drop
  point.
- **S2 CLI, git, export** (`src-tauri/src/{cli,bin,git,export}`, `src/features/{git,export}`):
  `amark cp`, `amark mv` (carry AMark history: versions, baseline, approvals, reviewed pointer),
  `amark readme`; git stage / unstage / commit of the current file from the drawer, blame for the
  current file, renames in status; `git:<rev>` across renames in the CLI; Word export: comment
  bodies with basic formatting, tracked-change author/time taken from the markers.
- **S3 Browser** (`src-tauri/src/browser`, `src/features/browser`, browser tools in the MCP
  registry): multiple tabs (strip, new/close/switch, `target=_blank` / `window.open` into a new
  tab, optional `tab` argument on the agent tools); trusted input where possible (real `NSEvent`s
  delivered to the web view, synthetic fallback, result says which); find in page; downloads to
  `~/Downloads` with a notice; permission prompts denied with a notice; HTTP auth prompt;
  screenshots of a hidden panel.
- **S4 Agent chat** (`src-tauri/src/agent`, `src/features/chat`): rename / delete sessions and an
  automatic title; image input (paste / drop, attach a browser screenshot or the editor selection);
  retry of the last message; cwd shown and "new chat in this folder" after a folder change;
  approval waits that do not time out early; end-to-end check with a real `claude` session against
  a `propose` file and a `comment` file.

### Phase 2 (parallel, from the merged phase 1)

- **Hardening (Opus)**: the "not verified" items in STATUS run for real (Claude Code hook in a real
  `claude` session, quit dialog, accept as one undo step), approvals across `core.autocrlf` /
  filters, renames carrying approvals / reviewed pointer / versions, reasons stored in the DB,
  versioned DB migrations, no panics on poisoned locks in hot paths, large files / large repos /
  large folders (caps, timeouts, responsiveness), watcher robustness, property tests for marker
  parsing and the fidelity round trip.
- **Security (Fable)**: threat model and audit of every trust boundary — MCP HTTP server (token,
  Host / Origin, DNS rebinding), UI bridge and Tauri capabilities (the browser webview must have no
  IPC), raw HTML / Mermaid / KaTeX / chat Markdown rendering in a webview with IPC access, browser
  navigation / download policy and prompt injection from pages, image fetch SSRF (DNS → private
  address), export pipeline, git, CLI endpoint, approval store, file permissions, symlinks and path
  traversal in fs commands, secrets in logs and the `claude` process environment, `cargo audit` /
  `pnpm audit`.

### Working in parallel (all streams)

- Each stream works in its own worktree and commits there; the orchestrator merges. Touch shared
  files (`lib.rs` command list, `mcp/registry.rs`, `src/lib/ipc.ts`, `commands/mod.rs`) additively.
- `pnpm install --frozen-lockfile` once per worktree. Rust target stays inside the worktree.
- Real-app checks without the dev server (port 1420 is shared): `pnpm build`, then
  `cd src-tauri && cargo build --features tauri/custom-protocol` (embeds `dist/`), run (through `scripts/verify-run.sh`, see CLAUDE.md)
  `target/debug/amark` with `AMARK_MULTI_INSTANCE=1`, an isolated `HOME` and the env hooks in
  `src-tauri/src/snapshot.rs`. Only one real-app run at a time across all streams (window focus):
  take the lock with `mkdir` on a shared lock folder (e.g. `/tmp/amark-e2e.lock`) (retry until it succeeds), remove it when
  done, and kill every process you started.
- Each stream adds its section to `docs/DEVLOG.md` (what works, how verified, limitations).

## M5c Source trail (captured pages, quote check, footnotes)

Goal: everything the agent takes from the web can be traced back to the page it came from, as
that page looked when the agent read it, and a quote that is not on the page is caught without
any model involved.

### Model

- **Source** = a captured page: URL, final URL, title, site, capture time, the page's visible text
  (what the agent read), a screenshot, who captured it (`agent` | `user`). Stored privately in app
  data `sources/<id>/{meta.json,text.txt,shot.png}` (folder 0700, files 0600; never in the repo,
  never exported). Id = `src_` + first 16 hex of SHA-256(final URL + "\n" + text), so an identical
  capture is the same source. A capture is only allowed for a site the agent may read (the M6
  per-site read grant) or when the user clicks Capture.
- **Citation** = a Markdown footnote in the document. The footnote is the only place a citation
  lives (no side store), so it survives copy, git and other editors:

  ```markdown
  The tool was released in 2019.[^amark-3f2a9c1d]

  [^amark-3f2a9c1d]: [Release notes](https://example.org/notes), accessed 2026-12-02: “Version 1.0 shipped in March 2019.” <!-- amark-cite {"source":"src_0123456789abcdef"} -->
  ```

  Label `amark-<8 hex>` (random, unique in the document). The definition holds a link to the page,
  the access date, the exact quote in typographic quotes, and a trailing HTML comment with the
  source id (hidden in the Formatted view for citations, muted in the Source view; dropped by
  export, so the exported footnote is a clean, ordinary footnote).
- **Citation grammar.** AMark writes exactly the form above. Reading tolerates what people do to it
  by hand, but never takes another footnote, or text shown as code, for a citation. One grammar,
  two implementations (`src/features/sources/citations.ts`,
  `src-tauri/src/sources/model/citations.rs`), one set of examples both must pass
  (`src-tauri/src/sources/fixtures/citations.json`):
  1. Definition line: `[^amark-<8 hex>]:` indented at most 3 spaces, optionally behind block quote
     markers. It does not count when its `[` is in front matter, code (fenced, indented or inline),
     a formula block, raw HTML or an HTML comment, as the Markdown parser reads the document.
  2. Continuation: following lines that are indented (4 spaces or a tab), also across blank lines,
     and lazy lines (not indented, no blank line before them) that start no other block. In a block
     quote the markers are taken off. The lines are trimmed and joined by one space. A definition
     longer than 64 Ki characters is no citation.
  3. Of all the footnote definitions of one label, as GFM matches labels (without case, so
     `[^AMARK-…]` and a Kelvin sign for the `k` are the same one), the first is the footnote,
     whatever it holds and wherever it is (a list item, another footnote); later ones never count.
     (A label with white space is no footnote label, so it takes nothing.)
  4. It is a citation only when that first one is a definition line as in rules 1 and 2, its label
     is written `amark-` and lowercase hex digits, and it holds an
     HTML comment `<!-- amark-cite {"source":"src_<16 lowercase hex>"} -->` (other keys allowed; the
     first such comment counts) that is neither code nor written with `\<`. Only the text in front
     of that comment is read, every other HTML comment in it as a space; what follows is the
     writer's own.
  5. If that text starts with `[title](url "optional")` or `<scheme:url>`, that is the link.
  6. `accessed YYYY-MM-DD` (any case, `:` after `accessed` allowed) before the first quotation mark
     is the date.
  7. The quote runs from the first of `“ „ " «` after that to the last of `” “ " »` that no
     backslash escapes (an escaped one only when no other closes). It must not be empty. Title,
     link and date may be missing (read as empty strings).
  8. Title and quote are read as text: backslash escapes, character references (`&amp; &lt; &gt;
     &quot; &apos; &nbsp;` and numeric ones), autolinks and links; white space collapsed. The link
     destination has its escapes and character references read.
  9. Wherever rules 5 and 8 look for the `]` of a `[`, it is looked for in 8192 UTF-16 code units,
     both brackets included. A definition where it is not found there, with text left over, is no
     citation. (AMark cuts the link text it writes at 1000 characters.)

  The references of a citation are the footnote references the Markdown parser reads (never text in
  a link title, an image description, code or raw HTML).
- **Quote check** (Rust, deterministic, no model): normalise both texts (Unicode NFKC, case-fold,
  collapse whitespace, unify quotes / apostrophes / dashes / ellipsis, strip soft hyphens and
  zero-width characters) and search the quote in the captured text. Status `found` (with the
  character range in the original text), `missing`, or `too_short` (quote under 12 normalised
  characters). A citation's status: `verified` (found), `missing` (not found), `unknown` (source not
  captured on this machine, or no evidence for this quote yet — never shown as verified), plus the latest re-check result.
- **Re-check**: load the URL again (background browser tab, so signed-in pages work; same per-site
  policy as the agent; user-initiated re-checks count as the user's navigation), capture the new
  text and compare: `unchanged` (same text hash), `changed_quote_ok`, `changed_quote_missing`,
  `gone` (HTTP error / not found), `unreachable` (network / timeout). A re-check creates a new
  source for the new text; the citation keeps pointing at the original until the text is updated.

### Agent tools (MCP)

- `capture_source {tab?}` → the source for the tab's current page (requires the read grant).
- `get_source {id, max_chars?}` → metadata + text excerpt; `list_sources {path?}` → sources cited in a
  document (or recent captures).
- `add_citation {path, source_id, quote, after_text | line}` → checks the quote first and **refuses**
  when it is `missing` / `too_short` ("quote exactly what the page says"); otherwise inserts the
  footnote reference after `after_text` (or at the end of `line`) and the definition at the end of
  the document. Goes through the M5 policy like any write (`propose` file → proposal).
- `check_sources {path}` → re-checks every cited source of the document (only sites the agent may
  read; others reported as `not_allowed`) and returns per-citation results.
- `propose_edit` gains `citations: [{source_id, quote}]` (quotes checked the same way; `sources` URLs
  stay for compatibility). Proposal cards show each citation with its status; a proposal with a
  `missing` citation can only be accepted with an explicit "Accept anyway".

### UI

- Formatted and Source view: footnote references of AMark citations carry a small status mark
  (green verified, red missing, amber changed, grey unknown). Clicking a citation (or its footnote)
  opens the **source viewer**.
- **Source viewer** in the browser panel area: the captured text with the quote highlighted and
  scrolled into view, the screenshot, capture time and URL, "Open live page" (opens the URL in a new
  browser tab with a `#:~:text=` fragment for the quote) and "Re-check". Rendered by the app (text
  only, never the page's HTML); the native browser view is hidden while it is shown.
- Browser toolbar: **Capture** button (user capture) with a small "captured" state for the tab.
- Drawer: **Sources** tab listing the document's citations with status, source, re-check (one /
  all), and "Ask agent to update" for changed sources (sends a chat message naming the citation,
  the old quote and the change; the agent then proposes or edits through the normal policy).
- CLI: `amark sources <file> [--check] [--json]` (lists citations and statuses; `--check` needs the
  app).

### Streams (parallel, one worktree each; contract in `src/features/sources/ipc.ts` and
`src/features/sources/viewer.ts`, committed on `main` before the streams start)

- **C1 Core (Rust)**: `src-tauri/src/sources/` (store, ids, permissions, quote matcher, capture from
  the browser via the existing automation / screenshot code, re-check in a background tab), the
  Tauri commands and event named in `ipc.ts`, the MCP tools above (`capture_source`, `get_source`,
  `list_sources`, `check_sources` in Rust; `add_citation` routed through the UI bridge to C2's
  handler like `edit_document`), `propose_edit` `citations`, `amark sources`, the export check
  (citation footnotes export as clean footnotes in docx/pdf/html). Footnote parsing needed in Rust
  (`list_sources {path}`, `check_sources`, CLI) uses the same grammar as C2.
- **C2 Document side (TS)**: `src/features/sources/citations.ts` (parse / insert / renumber-free
  footnote grammar above, pure + tests), the `add_citation` bridge handler (through `policyGate`),
  status marks in both editors, the Sources drawer tab, proposal-card citations + "Accept anyway",
  "Ask agent to update".
- **C3 Viewer and browser (TS + small Rust)**: `src/features/sources/viewer.ts` implementation and
  the viewer UI in the browser panel area (native view hidden while shown), screenshot served to
  the main webview only (`amark-source://<id>/shot.png`, same gate as `amark-img://`), "Open live
  page" with a text fragment, the Capture button and captured state in the browser toolbar.

## M7 UI/UX (from the A1–A3 audit, 2026-12-02)

Three audit reports (kept locally, not in the repository; ids A1-nn, A2-nn,
A3-nn below). Triage by value, not by effort: fix what affects consent and trust, data safety,
"who changed what / what waits for me", layout that breaks, discoverability of core features,
keyboard / screen-reader access to core flows, and consistency that causes slips. Deliberately not
done (low value): A1-28 (recent files under the tree), A1-31 (merge sidebar header rows), A1-34
(zoom toast), A2-37 (focus mode dimming panels).

### Design decisions shared by all streams

- **Palette: Soft Neutral** as the base (user's choice), extended to a full token set: app
  `#ECECEA`/`#181818`, document `#F7F7F5`/`#202020`, secondary surface `#E5E5E2`/`#303030`, body
  `#292929`/`#D4D4D4`, headings `#1C1C1C`/`#E5E5E5`, secondary text `#626262`/`#A0A0A0`, dividers
  `#D5D5D0`/`#383838`, accent `#315F8C`/`#8CB4D8` (dark accent buttons take dark text), selection
  `#E5DDB6`/`#504629`, success `#3F6B50`/`#90B49B`, warning `#88621D`/`#D6B478`, error
  `#A34444`/`#D88C8C`. Added: a control border (~3:1, inputs / buttons / switches), a document edge
  (border or shadow so the page stands out, since document vs app is only ~1.1:1), faint text ≥ 4.5:1
  on every surface it sits on, hover / selected / focus derived from the accent, review origin
  colours (You, Agent, Outside AMark, You + agent, deletion), comment, find, citation-status and
  syntax colours in the same low-saturation style — all text pairs ≥ 4.5:1, origins distinguishable
  under protanopia / deuteranopia, never colour-only (citation status also has a shape). No raw
  Tailwind palette colours in components. `prefers-reduced-motion` respected.
- **Reading settings**: body font size (15–20 px, default 17), line height (1.5–1.8, default 1.6),
  column width (60–90 ch, default 70 ch) in Settings > Editor; zoom stays for the whole UI.
- **Origin words everywhere**: You, Agent, Outside AMark, You + agent (no `in-app` / `incoming` /
  `mixed` / `ch1` / `theirs` / `mine` in the UI; ids and kinds go to tooltips).
- **Waiting for you**: one visual state (warning colour + "Waiting for you") used by the chat toggle,
  the session list, the drawer toggle count and the window title; macOS attention request when the
  app is not frontmost.
- **Approval cards**: plain-words headline naming the target ("Click the link **Download report**
  in tab 2"), risk tier (elevated for shell, page JavaScript, writes outside the folder, git commit,
  downloads: warning text, no filled primary, no "Always"), buttons "Allow" (for a site read: the
  rest of this agent turn), "Always in this chat: <the exact scope in words>", "Deny"; raw JSON
  behind "Details"; answered cards collapse into their tool row; standing grants listed and
  revocable in the chat header. After the M7 review (F1): "Always" only where its scope is more
  than one exact call and is stored as its words say (a site read, a named element of a page);
  "Allow … until the agent finishes" for read-only commands (a narrow, checked list; every other
  command stays elevated and its card says what is risky in it) and for changes to files in the
  chat's folder; the card shows an element's visible text and a link's host, and the element is
  outlined while the card waits; Esc with a card waiting denies that card, the next Esc stops the
  turn. Rules: `docs/SECURITY.md` "Binding rules", "Shell tier rules".
- **Panel layout**: a width is saved only when the user drags its divider; when the window cannot
  fit the open panels' minimums, panels are hidden automatically in the order drawer → sidebar →
  browser → chat (marked as auto-hidden, restored when space returns, never saved as the user's
  choice); editor minimum 360 px, preferred ≥ 480 px when space allows. Visible toggle buttons for
  sidebar / drawer / browser / chat (with badges), and a way back for a hidden sidebar.
- **Shortcuts**: one meaning per key; ⌘K insert link, ⇧⌘I insert image, ⌘D select next occurrence
  (Source) only, focus mode on F8; reject change gets its own key; F6 cycles panels; ⌘T / ⌘W in the
  browser. Single source stays `src/app/keymap.json`.
- **Feedback**: toasts in an `aria-live` region, errors stay until dismissed, duplicates merge,
  destructive actions confirm or offer Undo.

### Streams

Phase A (parallel): **U1 Visual system** (tokens, reading settings, colour cleanup, reduced motion,
status shapes) · **U2 Layout and tabs** (panel sizing policy, toggles with badge slots, tab strips
for documents and browser, toolbar overflow / save status, dialog sizing).
Phase B (parallel, on top of A): **U3 Agent consent and chat** · **U4 Review, proposals, versions,
comments, sources** · **U5 Workspace shell, keyboard, menus, copy** · **U6 Browser**.
Phase C: GPT-6.2 Astra code review + a Fable re-audit of the fixed findings; fixes; release build.

## M8 More agents: Codex and Gemini (2026-12-03)

Goal: the agent chat can run the user's own **Codex** (OpenAI) or **Gemini** (Google) as well as
Claude Code. **The overriding requirement (the author's): the experience does not change with the
agent.** Same chat, same items, same consent cards and wording, same tools, same edit attribution,
same policy enforcement, same read boundary, same keyboard; the only visible differences are the
agent's name, its models and how to log in.

### Transports (decided)

- **Claude**: as today (`claude -p --input-format stream-json …`, `--permission-prompt-tool
  mcp__amark__approve`, `--settings` deny rules, `--mcp-config`).
- **Codex**: `codex app-server` (JSON-RPC over stdio, newline-delimited, no `"jsonrpc"` field;
  `initialize` + `initialized`; `thread/start` | `thread/resume`, `turn/start`, `turn/interrupt`;
  notifications `item/started|completed`, `item/agentMessage/delta`, `item/reasoning/*`,
  `turn/started|completed`, `thread/tokenUsage/updated`; server requests
  `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/permissions/requestApproval`, `mcpServer/elicitation/request`; `account/read` for login
  state). Not the TypeScript SDK: it drives `codex exec`, cannot answer approvals mid-turn and
  needs Node. Types: `codex app-server generate-json-schema` (pin the version tested; refuse
  clearly on an incompatible one).
- **Gemini**: the Agent Client Protocol (`gemini --acp`; check `--experimental-acp` on older
  builds): `initialize` (client capabilities `fs.readTextFile` / `fs.writeTextFile`, no terminal),
  `authenticate`, `session/new` (cwd, `mcpServers` with the AMark server over http + headers),
  `session/load` when offered, `session/prompt`, `session/update` notifications,
  `session/request_permission`, `session/cancel`. Written as a generic ACP client so other ACP
  agents can follow; Gemini is the one offered and labelled experimental (it is not installed on
  the build machine, and Google moved unpaid / Google One users to another CLI in June 2026).

### One agent model (parity)

- A `Provider` abstraction in `src-tauri/src/agent/`: spawn / resume / send / interrupt / shutdown,
  login state, models, and a stream of the **existing** `Parsed` events; everything after that
  (items reducer, persistence, turn state machine, chat UI) is shared and unchanged. Claude moves
  behind it first with no behaviour change.
- **Same briefing** for all (Claude: `--append-system-prompt`; Codex: `developerInstructions`;
  ACP: a leading text block on the first prompt of a session, not repeated on resume).
- **Same AMark tools**: one MCP server; Codex gets it via the `config` override of `thread/start`
  (`mcp_servers.amark` = the URL with the bearer header), ACP via `session/new` `mcpServers`.
- **Consent for AMark tools**: Claude asks through its permission prompt tool. Codex and ACP have no
  such hook for MCP tools, so for their sessions the MCP server asks itself, inline, before the
  call runs, through the same `approvals` / `cards` code (same Offer, same "until the agent
  finishes", same "Always" rules, same element binding and dispatch re-check). A session records
  which path it uses; a call is never asked twice nor zero times.
- **Consent for the agent's own tools**: Codex runs with `sandbox: read-only` and
  `approvalPolicy: on-request`, so every write and every command that is not plainly read-only
  comes to AMark as an approval request; ACP permission requests likewise. AMark answers from its
  own rules (the read-only shell tier, turn grants, policy modes, write scope), with the same
  cards; it never forwards an "always" to the agent's own memory (`acceptForSession` /
  `allow_always` are not used: AMark keeps its own grants so they read and expire the same way).
- **Read boundary**: Claude: `--settings` deny rules (today). Codex: a permission profile passed
  in `config` that denies AMark's private data folder, `~/.claude`, `~/.codex` (except what Codex
  itself needs) and is enforced by Codex's OS sandbox; verify with a real `codex` that a read of
  the denied folder fails. ACP: file reads/writes go through AMark (`fs/*`) and pass the same
  boundary and write-scope checks as the MCP tools; shell commands get cards (never "Always").
- **Edit policy**: writes to `propose` / `comment` files by the agent's own tools are declined
  with the same message Claude gets (use `propose_edit` / comments); `audit` and `direct` as for
  Claude. `amark check --staged` is agent-independent already.
- **Items**: the agents' own tools map onto the existing item kinds (read, edit/write, shell,
  search, fetch, MCP call, thinking, message) with the same row wording; usage/cost shown where
  the agent reports it, hidden otherwise (no fake numbers).
- **Choosing**: New chat → agent picker (only agents found on the machine; a missing or logged-out
  one says how to install / log in, AMark never handles credentials); a chat keeps its agent;
  per-agent model list; Settings > Tools gets the binary paths. Resume works per agent.

### Parity check (the acceptance test)

One scripted scenario suite runs against a stub of each agent (stub `claude` stream-json, stub
`codex app-server`, stub ACP agent): plain answer, thinking, AMark tool needing a card (allow /
deny / until-finished / always), shell read-only tier and an elevated command, a write to a
`direct` file and a refused write to a `propose` file, a browser click bound to an element, an
interrupt, a follow-up queued during a turn, resume after restart. The suite asserts the **same
chat items, the same cards (text, buttons, tier) and the same outcomes** for all three. Plus one
real-app run with the real `codex` (a few short turns on the author's own account).

### Streams

1. **P1 Foundation (Sonnet)**: the Provider abstraction, Claude behind it unchanged, server-side
   consent path for MCP tools (unused by Claude), the parity-suite harness with the Claude stub,
   agent picker UI with only Claude enabled.
2. **P2 Codex (Sonnet)** and **P3 ACP / Gemini (Sonnet)** in parallel on top of P1, each adding its
   stub to the parity suite.
3. **Hardening (Opus 5.5 medium)**, **security (Fable 5.2 medium)**: Codex sandbox read boundary
   with the real binary, no path around the cards, approval races, protocol version drift.
4. **Review (GPT-6.2 Astra)**, fixes, release build, public repo update.

## M9: Review in the margin (design A)

A new layout from the author's design session: review cards in a margin beside the text, one pane on the right for Chat, Web and Sources, the agent as one line under the document, and the drawer removed. The spec, the boards and the phases are in [docs/design/m9/SPEC.md](design/m9/SPEC.md).
