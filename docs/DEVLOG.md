# AMark development log

The milestone history: what each step built, how it was verified (unit and property tests, real-app runs
with an isolated `HOME` and a stand-in `claude`), what independent review found and how it was fixed.
Sections are kept as written at the time, so early sections describe states that later ones changed;
`docs/STATUS.md` has the current state. Evidence from real-app runs (scripts, logs, screenshots) stayed on
the build machine and is not part of the repository.

## M0 Foundation (done)

### What works

- **Scaffold**: Tauri 2.13 (`unstable` feature on) + Vite 8 + React 19 + TypeScript 6 (strict) + Tailwind 4 + zustand + react-resizable-panels 4. Scripts: `dev`, `build`, `typecheck`, `lint`, `test`, `tauri` (`@tauri-apps/cli` is a devDependency: `pnpm tauri ...`).
- **Layout shell** (PLAN.md layout): sidebar (Files / Search / Outline), editor workspace (tab strip, toolbar, editor), right drawer (Versions / Review), browser panel, agent chat panel. Toggles: `Cmd-Alt-S` sidebar, `Cmd-Alt-B` browser, `Cmd-Alt-J` chat (drawer: toolbar button). Dividers are draggable; panel visibility and widths persist. Overlay title bar with traffic lights, system font, light/dark/system theme (also sets the native window theme).
- **Rust**: SQLite (rusqlite bundled, WAL) at `~/Library/Application Support/com.atseland.amark/amark.db`, migrations via `PRAGMA user_version` (`src-tauri/src/db/mod.rs`). Tables: `app_settings` (singleton JSON prefs), `documents` (id, `current_path` unique, timestamps, soft-delete columns), `drafts`, `recents` (files and folders), `windows` (workspace JSON + chrome/geometry JSON). Commands: open-folder / open-files / save-as dialogs, `list_dir_tree` (`ignore` crate: .gitignore respected, `.git`/`node_modules` skipped, hidden files skipped, 10,000-node cap with a `truncated` flag), `read_file`, `write_file` (atomic: temp file + fsync + rename, keeps permissions), `create_file`, `rename_path`, `trash_path`, `reveal_in_finder`, prefs get/set (shallow merge, `null` deletes a key), recents, drafts, workspace state, `path_kind`, `quit_app`, `frontend_log`. Errors are a `thiserror` enum serialised as `{kind, message}`.
- **Documents**: open from the tree / recents / Finder / drag-drop, multiple tabs (close with button, middle-click or `Cmd-W`; reorder is not implemented), `Cmd-N` untitled draft (persisted in `drafts`, restored on relaunch, listed under "Drafts" in the sidebar when its tab is closed), `Cmd-S` on a draft opens Save As (the same tab becomes the file), files save as you type (500 ms debounce, drafts 300 ms), dirty dot on the tab and a status text in the toolbar. Pending saves are flushed on tab close, window close and quit (`Cmd-Q` is intercepted: Rust asks the frontend to flush, with a 3 s fallback).
- **Editors**: Formatted = Milkdown Crepe (latex feature off for now), Source = CodeMirror 6 markdown with line numbers (togglable in Settings). `Cmd-R` toggles. Both views edit one Markdown string per document (see "Editor state model"). Source view implements the formatting shortcuts itself (`sourceCommands.ts`, unit-tested); Formatted view uses Milkdown's own keymap and commands. Toolbar buttons drive whichever view is active.
- **Shortcuts**: `Cmd-B/I/E`, `Cmd-Alt-0..6` (paragraph, H1..H6), `Cmd-Alt-7/8` (numbered/bulleted list), `Cmd-Shift-B` quote, `Cmd-Alt-C` code block, `Cmd-R`, zoom `Cmd-=` / `Cmd--` / `Cmd-0` (persisted in prefs, applied with the webview zoom), `Cmd-,` settings, `Cmd-N`, `Cmd-W`, `Cmd-O` open folder, `Cmd-Shift-O` open file, `Cmd-S`. App-level shortcuts are native menu accelerators (`src-tauri/src/window.rs`) that emit `amark://command`; `src/app/commands.ts` is the single command bus used by menu, toolbar and buttons. Undo/redo are custom menu items routed to the active editor's own history.
- **Settings dialog**: sections General (theme, zoom), Editor (default view, line numbers in Source, show ignored files), Shortcuts (read-only list), About. Backed by `app_settings` prefs (e.g. `show_line_numbers_raw`).
- **Open-with**: `.md` / `.markdown` document types in `tauri.conf.json` (verified in the bundle's Info.plist), `RunEvent::Opened` (Finder / `open -a`) works on cold and warm start, `tauri-plugin-single-instance` forwards a second launch's file arguments to the running app, drag-drop of files or a folder onto the window.
- **Window geometry** (position, size, maximized, fullscreen) saved 400 ms after the last move/resize and on close, restored on launch if the position is still on a connected monitor. **Workspace** (folder, open tabs + view mode, active tab, panel layout) is saved to `windows.workspace` and restored.
- **Sidebar extras**: file tree with context menu (new file, rename inline, reveal in Finder, move to Trash), recent folders/files, outline from the active document's ATX headings (display only), refresh button.
- `src/lib/ipc.ts` typed wrappers (the only place that calls `invoke`), `src/bridge/index.ts` empty placeholder for the M2 UI bridge.

### Stubbed / not done

- Browser panel and agent chat panel are static placeholders (M1 / M2). Drawer content (Versions / Review) is a placeholder (M3). Search tab is a placeholder (M3). Outline entries do not navigate yet.
- No file watcher: edits made outside the app are not picked up, and the tree needs the refresh button (M3).
- Tab reorder by dragging, shortcut overlay, multiple windows, find/replace, images, Mermaid/KaTeX: later milestones.
- Formatted view renders HTML comments (including `<!--amark: ...-->` markers) as their literal text; M3 will give them proper rendering. They are preserved on round trip.
- Formatted view normalises some Markdown on its first edit (it re-serialises the whole document): `-` bullets are forced, but e.g. `*em*` becomes `_em_`. Documents that are only viewed are never rewritten.
- The app is not code-signed or notarised; the file-type association in `tauri.conf.json` has rank `Alternate` (no default-handler claim yet).

### Decisions later milestones must know

- **Window structure**: the main window is a `WebviewWindow` created in Rust (`window.rs::create_main_window`, label `main`, `windows: []` in `tauri.conf.json`). It has one full-size webview. For the M1 browser, add a child with `main.as_ref().window().add_child(WebviewBuilder::new("browser-<id>", WebviewUrl::External(..)), pos, size)`. This is verified: `AMARK_SMOKE_CHILD=1 amark` creates a child webview on the running window (`[amark] smoke: child webview created`). The main webview is not auto-resized for you in a Window+Webview setup, but with `WebviewWindow` it is, so only the child needs `set_bounds` handling. Panel slot for the browser is `<div id="browser-slot">` in `BrowserPanel.tsx`.
- **Editor state model**: `useDocuments` (`src/stores/documents.ts`) holds `Doc {id, kind: 'file'|'draft', path, text, savedText, view, status, saveError}`. `text` is the single source of truth (Markdown string); dirty = `text !== savedText`. Each open document keeps both editors mounted once shown (hidden with CSS when inactive) so each keeps its own undo history across tab and view switches. An editor reports edits through `setText`; when `text` changes from elsewhere, a *visible* editor applies it (Formatted: `replaceAll`; Source: minimal-diff replace so the cursor survives). Each editor tracks the last string it and the store agreed on (`synced`) so echo updates are ignored. M2's `edit_document` should call `setText` (and M3's review will need to hook the same place); to make agent edits undoable, apply them through the editor handle instead (`getEditor(docId, view)` in `features/editor/formatCommands.ts` is the registry; extend `EditorHandle` as needed).
- Doc ids are random UUIDs (drafts use their `drafts.id`); never use the path as the id, paths change on rename.
- Layout state is `useLayout` (`src/stores/layout.ts`): `{sidebar, browser, chat, drawer}: {visible, width(px)}` plus tab choices; `bridge` tools `get_ui_state` / `set_panels` should read and write that store. Everything persisted goes through `app/persist.ts` (one JSON blob in `windows.workspace`, key `main`).
- `window.__amark` exposes the stores, `getEditor` and `runCommand` for scripted verification. Keep or fold into the M2 bridge.
- Dev verification hooks in Rust: `AMARK_SNAPSHOT=<secs>:<png path>` (WKWebView snapshot of the main webview, reusable for `browser_screenshot`), `AMARK_EVAL=<js file>` (evaluate a script 2 s after start), `AMARK_SMOKE_CHILD=1`. `frontend_log` forwards console errors/warnings to the terminal in debug builds (`AMARK_LOG_FRONTEND=1` for release builds).
- Rust prefs are a free-form JSON object; TS side types them in `Prefs` (`src/lib/ipc.ts`) with defaults in `stores/settings.ts`.
- Package versions: `@tauri-apps/plugin-dialog` must match the crate's minor version (`tauri build` refuses a mismatch). TypeScript is pinned to 6.0 because `typescript-eslint` 8.74 does not support 7.

### HTML comment round trip (M3 depends on it)

`src/features/editor/htmlComments.test.ts` runs Milkdown (commonmark + gfm, the same presets Crepe uses) in jsdom and asserts that `<!--amark: {...}@@body-->text<!--amark-end-->` markers survive parse and serialise byte for byte: inline, inside headings and list items, replies (`<!--amark-reply: ...-->`), on their own line, and after `replaceAll`. Manual check also done in the running app: marker text is intact in the file after switching Formatted -> Source -> Formatted and after autosave.

### How it was verified

- `pnpm install`, `pnpm typecheck`, `pnpm lint`, `pnpm test` (vitest: paths, outline, documents store with fake timers and mocked IPC, source formatting commands, HTML comment round trip): pass.
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`: clean. `cargo test`: 11 tests (migrations, prefs merge, recents, drafts, document ids, window state, tree scan with .gitignore and node cap, atomic write, rename, error serialisation): pass.
- `pnpm tauri build --debug --no-bundle` and `--bundles app`: succeed.
- Launched the real app (debug binary and `.app`): no console errors (ResizeObserver loop notices from the panel library are filtered). Scripted via `AMARK_EVAL`: open folder (gitignored files hidden), open file, Formatted heading command, autosave to disk, Source view with line numbers and shortcuts, comment markers intact, draft creation, all panels visible, workspace + layout restore across relaunch, geometry save/restore (set 1010x700, relaunched at 1010x700), `open -a AMark.app file.md` on cold and warm start, second launch with a file argument opening in the running instance, child webview creation.
- Screenshots via `AMARK_SNAPSHOT` (macOS blocks `screencapture` for this process): see the scratchpad `m0.png`.
- **Not verified**: native menu accelerators and real key chords (macOS refuses synthetic keystrokes from this environment): `Cmd-N/W/R/S/O/,`, `Cmd-Alt-S/B/J`, zoom keys, `Cmd-Z`, and Milkdown's `Cmd-Alt-<digit>` handling of the Option-key character remapping. The handlers behind them are exercised through `runCommand` and the editor handles. Check by hand.

## M1 Browser panel (done)

### What works

- **Native child webview** (`src-tauri/src/browser/mod.rs`): one `WKWebView` child of the main window (`browser-main`), created lazily on first navigation / agent `Open` / restore of the last URL, kept alive (hidden) when the panel closes. Default (persistent) website data store, so cookies and logins survive restarts. `target=_blank` / `window.open` load in the same webview (`on_new_window` -> Deny + navigate); `mailto:`/`tel:`/custom schemes go to the system.
- **Bounds sync** (`src/features/browser/useSlotBounds.ts`): the slot rect x webview zoom (logical px) is sent to the sync command `browser_set_bounds` (sync = ordered on the main thread). Change detection runs on rAF while anything moves (ResizeObserver on slot + `documentElement`, window resize, pointer move/up for divider drags, transitionend, 400 ms safety timer). Measured: bounds follow a layout change (toggle chat) within about 300 ms in the real app.
- **Visibility + overlays**: `browser_set_visible(false)` on unmount (panel hidden) and while any overlay is registered. `useOverlayGuard(active)` / `useOverlayActive()` (`src/features/browser/overlay.ts`): the panel takes a PNG snapshot (`browser_snapshot_image`), shows it in the slot, then hides the native view; restores on release. Wired into the Settings dialog and the toast stack. Any new modal/menu/popover that can overlap the right side of the window must call `useOverlayGuard(open)`.
- **Chrome row** (`BrowserPanel.tsx`): back, forward, reload/stop, address bar (URL / bare host -> https, local -> http, anything else -> `https://duckduckgo.com/?q=`; `normalize_input` in Rust, unit-tested), 2 px progress bar, page title strip, "Open in default browser" (`browser_open_external`, http/https/mailto/tel only), nice empty state with 3 quick links while nothing has been loaded. Last URL is remembered in prefs (`browser_last_url`) and reloaded when the panel is first shown after a restart. `Cmd-L` is a native menu accelerator (View > Focus Browser Address Bar) -> `focus_address` command -> `handleModL()`: focuses the address bar when the browser chrome or the page has focus (first-responder probe), otherwise replays the key to the active element so editors keep Mod-L.
- **State events**: `browser://state` `{id,url,title,loading,progress,canGoBack,canGoForward,created,visible}`. Instead of an injected page script (which cannot reach Tauri IPC from an external origin), a poller (120 ms while loading, 350 ms idle) reads `WKWebView` properties (URL, title, isLoading, estimatedProgress, canGoBack/Forward) on the main thread, plus `on_page_load` / `on_document_title_changed` triggers. This also catches SPA `pushState` URL changes. Deviation from the plan: no injected title/history script.
- **Agent automation** (`automation.rs`, `agent.js`, `native.rs`): exactly the `BrowserOp` / `run` / `BrowserError` contract of PLAN.md (`browser::automation::{BrowserOp, run, BrowserError}`). Ops run through `callAsyncJavaScript:arguments:inFrame:inContentWorld:completionHandler:` in the **isolated client content world** (shares the DOM, so snapshot/click/type work; the page cannot see or tamper with `window.__amarkAgent`). The script is prepended to every call (idempotent per document; the world's state lives as long as the document). `evaluate` runs in the **page world** on purpose (so it can read page variables); it tries the text as an expression first, then as a statement body with `return`. Refs are `a<nonce>-e<N>`: nonce random per document, an element keeps its ref across snapshots while it lives in the DOM; unknown / garbage-collected / detached refs -> `BrowserError::StaleRef("... Take a fresh snapshot.")`. Snapshot: ARIA-ish role/name tree (refs on interactive, landmark and heading nodes, state flags, `[href=..]`, `[value=..]`), visible text, 40k default cap split 70/30 tree/text with an `omitted` list. `click`/`type`/`select`/`press` wait for a resulting navigation to settle and add `page:{url,title,loading}` to the result. `wait_for` polls from Rust (survives navigations), default 10 s, max 120 s -> `timeout`.
- **Tests**: `src/features/browser/agent.test.ts` (vitest + jsdom, loads `agent.js` itself: roles/refs/ref stability/hidden skipping/bounding/click/stale refs/type+clear+submit/press/select/check), `overlay.test.ts`, Rust tests for `normalize_input`, op deserialisation, error serialisation, PNG header size.
- **Dev hooks (debug builds)**: `AMARK_BROWSER_SCRIPT=<steps.json>` runs `BrowserOp` steps (plus `sleep`, `bounds`, `save_png`, `save_main_png`, `eval_main`, `note`; `"$ref:<text>"` resolves to a ref from the last snapshot) 4 s after start and writes `<file>.out.json`. `AMARK_MULTI_INSTANCE=1` skips the single-instance plugin (needed to run next to another AMark copy; otherwise the second copy forwards its args and exits).

### Limits

- Synthetic events (`isTrusted=false`): sites that require a real user gesture (file pickers, clipboard, fullscreen, some payment/captcha widgets) can ignore them. Typing sets the value in one step (no per-key events); `press` emulates the common default actions (Enter submit/click, Tab focus move, Space/Arrows/Page keys scroll) since synthetic key events have none.
- Snapshot covers the main frame, open shadow roots and same-origin iframes; cross-origin iframes are reported in `omitted` but not read. No viewport prioritisation when the tree exceeds the cap (document order, rest listed as omitted).
- Single tab. A hidden panel keeps the webview (agent ops work), but a screenshot of a hidden webview may be blank. Page world `evaluate` is subject to nothing but the page's own state; it can hang if the page is busy (20 s call timeout -> `timeout`).
- Hiding while an overlay is up replaces the native view with a still image, so video/animation freezes for that time. Downloads, permission prompts, HTTP auth, devtools, find-in-page: not implemented.
- Verified on macOS only (non-macOS builds compile stubs that return errors).

### Verified (real app, debug build, `AMARK_BROWSER_SCRIPT`)

Evidence in (local run, not kept in the repository) (`script.json` + `script.json.out.json` with snapshots/results, `example.png`, `iana.png`, `ddg-results.png`, `overlay-open.png`): `open` shows the panel and creates the webview at the slot rect; navigate `https://example.com` (state url/title ok); snapshot has a ref for the link (the page now says "Learn more", not "More information..."), click navigates to iana.org (state shows the new URL, `canGoBack`), back works; navigate `https://duckduckgo.com`, `type` with `submit` into the search combobox lands on the results page, `wait_for` matched, screenshot PNG (397x756) shows the results; stale ref -> `stale_ref` error; evaluate (expression and statements), scroll, press, wait_for timeout error; panel layout changes (toggle chat / browser) move the webview; opening Settings hides it and shows the still image (see `overlay-open.png`), closing restores; last URL restored after relaunch; Mod-L handler focuses the address bar from the chrome row.
- **Not verified**: real `Cmd-L` keystroke and the native-focus branch of it (no synthetic keystrokes here), manual divider dragging (layout toggles used instead), cookie persistence across restart beyond the default data store (not explicitly tested), non-DuckDuckGo login flows.

## M2 Agent chat + MCP server + UI bridge (done)

### What works

- **MCP server** (`src-tauri/src/mcp/`): `rmcp` 3.12 streamable HTTP on axum, `127.0.0.1:<random port>`, `Authorization: Bearer <random token>` checked by a middleware (401 otherwise), started in `setup`. `McpInfo {url, token}` is Tauri state. The tool set is one table, `mcp/registry.rs` (`ToolDef {name, description, schema, policy, route}`); `ServerHandler` is hand-written over it (`list_tools` / `call_tool`), arguments are validated against the schema before dispatch (unknown / missing / mistyped arguments come back as tool errors written for the agent). **Adding a tool = one entry in `build()`** plus, for `Route::Bridge`, a handler of the same name in `src/bridge/handlers.ts` (M3: `save_version`, `list_versions`, `add_comment`, `list_comments`, `reply_comment`, `list_changes`, `accept_change`, `reject_change`, `find`).
- **Tools now**: `get_ui_state`, `set_panels`, `list_files`, `open_document`, `close_tab`, `focus`, `read_document`, `get_selection`, `edit_document` (exact `old_string`/`new_string`, `replace_all`, or `start_line`/`end_line`/`new_text`), `insert_text` (`end` = new block, `start`, `after_line`, `cursor`), `set_view_mode`, all 13 `browser_*` ops of the contract (`browser_screenshot` returns MCP image content, `browser_snapshot` is flattened to readable text, browser errors become tool errors with the kind), and `approve`.
- **UI bridge** (`src/bridge/`): Rust emits `ui-bridge://request {id, tool, args}`, `dispatch` runs the handler and answers through `ui_bridge_respond(id, result | error)`; 15 s timeout (30 s for `open_document`) with a message that names the likely cause; a late answer after a timeout is ignored. Text edits are pure functions in `textOps.ts` (tested). Agent edits go through `getEditor(docId, view).applyText()` when the document is the active tab (CodeMirror: minimal-diff transaction; Milkdown: `replaceAll`), so they appear immediately and Cmd-Z undoes them; for a background tab the store text is set and the editor catches up when shown. `EditorHandle` gained `applyText`, `getSelection`, `insertAtCursor`, `revealLine`. Drafts have no path: the tab id from `get_ui_state` is accepted wherever a `path` is.
- **Agent process manager** (`src-tauri/src/agent/`): one long-lived `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --strict-mcp-config --mcp-config <0600 temp file> --permission-prompt-tool mcp__amark__approve --allowedTools <read-only + UI tools> --disallowedTools AskUserQuestion --append-system-prompt <briefing> [--resume <id>] [--model m]` per chat session, own process group, cwd = the open folder at chat creation (or `$HOME`), `CLAUDECODE` removed from its env. The binary is found via `AMARK_CLAUDE_BIN`, `PATH`, `~/.local/bin`, `~/.claude/local`, mise/asdf/volta shims, Homebrew. `agent_cli_status` runs `claude --version` and `claude auth status` (JSON `loggedIn`) and the chat shows a banner with the sign-in hint (`claude auth login`). Model is picked per message (default/sonnet/opus/haiku); a changed model restarts the process with `--resume`. Interrupt writes `{"type":"control_request","request_id":..,"request":{"subtype":"interrupt"}}` to stdin (the turn ends in ~100 ms), and SIGTERMs the process group after 4 s if it does not comply; the next message resumes. Quit (`RunEvent::Exit`) and SIGTERM/SIGINT of the app terminate every child's process group and delete the temp configs (stale `amark-<pid>` temp folders of dead runs are purged at start). If the app is SIGKILLed the children end by themselves (stdin EOF).
- **Approvals**: `approve` receives `{tool_name, input, tool_use_id}` from Claude and the session id from the `X-Amark-Session` header in that process's MCP config. Pre-allowed (no card): `Read/Glob/Grep`, all read-only AMark tools, and the visible/undoable UI tools (`open_document`, `close_tab`, `set_panels`, `focus`, `set_view_mode`, `edit_document`, `insert_text`, `browser_open/navigate/scroll/hover/wait_for`). Ask (card): `browser_click/type/press/select/evaluate` and everything else Claude has (Bash, Write, Edit, WebFetch...). Note that Claude itself does not ask for harmless read-only shell commands such as `echo`. Card choices: Allow once / Always this session (kept in memory per chat session; key is the tool name, for Bash the first word of a simple command or the exact text of a compound one) / Deny (the agent gets `{"behavior":"deny","message":...}`, which Claude surfaces as an error tool result). Pending cards are denied on interrupt / process exit, and marked "expired" if the agent abandons the request.
- **Chat panel** (`src/features/chat/`, `features/panels/ChatPanel.tsx` re-exports it): session list (title from the first message, delete), New chat, streaming Markdown (`react-markdown` + GFM, links open in the default browser), collapsed "Thought" blocks, collapsible tool rows (name, input preview, input/result/error), approval cards, Stop button, model picker, usage line (`tokens in · out · total $`), error/notice items, Enter sends / Shift-Enter newline, CLI banner. State is a zustand store fed by `agent://item|delta|status|session` events; items are produced and persisted by Rust (`agent/items.rs` reducer), so a hidden panel loses nothing.
- **Persistence**: migration 2 adds `agent_sessions` (id, claude_session_id, title, cwd, model, total_cost_usd, last_usage, timestamps) and `agent_messages` (session_id, seq, kind, JSON data). Chats and their display items survive restarts and continue with `--resume` (verified: after a restart the agent still knew an earlier answer).

### Real stream-json shapes observed (claude 2.1.332)

One JSON object per line on stdout; user turns go in as `{"type":"user","message":{"role":"user","content":"..."}}`. With stdin kept open the process serves many turns (each turn starts with a fresh `system/init`); closing stdin ends it.
- `{"type":"system","subtype":"init","session_id","model","cwd","tools":[...],"mcp_servers":[...]}`; `system/status {"status":"requesting"}`; `system/thinking_tokens`; `rate_limit_event`.
- `{"type":"stream_event","event":{...},"session_id","parent_tool_use_id","uuid","api_message_id"}` with `event.type` = `message_start` (has `message.id`) / `content_block_start {index, content_block:{type:text|thinking|tool_use,...}}` / `content_block_delta {index, delta:{type:text_delta{text}|thinking_delta{thinking}|input_json_delta{partial_json}|signature_delta}}` / `content_block_stop` / `message_delta` / `message_stop`. Later events carry the message id only as the outer `api_message_id`.
- `{"type":"assistant","message":{"id","content":[one block],...}}` is emitted per block (before its `content_block_stop`); `tool_use` blocks have the full `input`. Thinking text is empty on this model (only a signature).
- `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id","content":"..."|[blocks],"is_error"}]}}`.
- `{"type":"control_response","response":{"subtype":"success","request_id","response":{"still_queued":[]}}}` answers the interrupt.
- `{"type":"result","subtype":"success","is_error","result","total_cost_usd","usage":{input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens},"modelUsage","duration_ms","num_turns","session_id","terminal_reason","permission_denials"}` (no leading `type` key in key order; parse by field).
- Permission prompt tool: `mcp__amark__approve` is called with `{tool_name, input, tool_use_id}`; the reply is a text content block with the JSON `{"behavior":"allow","updatedInput":<input>}` or `{"behavior":"deny","message":"..."}`. A denial arrives back as `tool_result` with `is_error:true` and the message as content.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (adds `bridge/textOps`, `bridge/handlers` (document/workspace handlers over real stores), `bridge/index` dispatch, `chat/itemState`); `cargo clippy --all-targets -D warnings`; `cargo test` (adds stream-json parser, reducer, store round trip, tool registry + argument validation + browser op mapping against the real `BrowserOp`, bridge request/response correlation/timeout/concurrency, approval decision logic, CLI args/config perms); `pnpm tauri build --debug --no-bundle`.
- Real app, scratch folder with a test document (evidence in the scratchpad `m2/`): (a) `curl` against the MCP server (`curl-evidence.txt`, `browser-evidence.txt`): 401 without token, initialize/tools/list (25 tools), `get_ui_state`, `read_document`, `list_files`, `insert_text` (landed in the editor and on disk), validation errors, `browser_open/snapshot/screenshot/get_state` through M1, `approve` without a chat session. (b) a real haiku turn started programmatically ("read the open document and append a line 'Hello from the agent'"): `get_ui_state` -> `read_document` -> `edit_document`, the line appeared in the Formatted editor and in the file (`chat-e2e.png`). (c) `touch approval-test.txt` through Bash: card shown (`chat-approval.png`), Deny -> file not created and the agent reported the denial; Allow once -> file created (`once.png`); Always this session -> one card for two commands. Stop mid-answer (idle in ~100 ms, then a follow-up turn works), restart + `--resume`, SIGTERM of the app leaves no `claude` process.
- Debug hooks: `AMARK_MCP_INFO=<file>` writes `{url, token}` for curl; `AMARK_AGENT_LOG=<file>` appends every raw agent stdout line (and approval events) with a millisecond prefix; `window.__amarkChat` is the chat store (send a message with `__amarkChat.getState().send(text)`), combine with `AMARK_EVAL`.

### Limitations / not done

- No M3 tools yet (versions, comments, review, find). `open_document` has no `pane` argument (single editor). `focus browser` shows the panel and dispatches an `amark:focus-browser` window event (M1 may listen), it does not move native focus.
- Panel widths set through `set_panels` are applied by remounting the panel (the resizable panels read their size when mounted); they also persist.
- Formatted view: `applyText` replaces the whole document (cursor resets), and Milkdown normalises Markdown on re-serialisation. The undo step of a Formatted-view edit may merge with the user's preceding typing (ProseMirror history grouping). Source view edits are minimal diffs.
- `insert_text` at `cursor` needs the target to be the active tab. Selection details (offsets, lines) exist only in Source view.
- "Always this session" is held in memory (lost on restart); it applies per tool (Bash: per first word).
- A chat session's cwd is fixed when it is created (Claude keys its stored conversations by cwd); open a new chat after opening a different folder. Thinking text is empty on current models (shown as an empty collapsed block that is hidden).
- Sessions are never auto-deleted; there is no title editing, no message editing/regeneration, no image/attachment input.
- One observed flake: in one run an approval left open for ~26 s ended with Claude reporting `Error calling tool (Bash): The operation timed out` (waits of 12, 22, 26 and 45 s later were fine). The card then shows "expired".
- The first macOS launch of an unsigned debug binary copied over an existing one is SIGKILLed by the OS (stale code-signature cache): `rm` the old copy before `cp`.

## M3a Comments, versions, baseline review, outside writes (done)

### What works

- **Comments in the file** (`src/features/comments/`). `markers.ts` is the pure grammar module (parse, pair, edit planning; 25 tests): `<!--amark: {"author","time"}@@body-->anchored<!--amark-end-->`, replies `<!--amark-reply: ..-->` directly after the open marker, `\n` / `\\` escaping, anonymous short form, nested and adjacent comments, multi-line anchors, markers inside fenced/inline code ignored, anything malformed (no `-->` on the line, unclosed open, orphan reply/end) stays plain HTML. Writer corner: a body containing `-->` is written as `-- >` (it would end the HTML comment), author JSON-escapes `< > @`. Anchors cannot cross (the grammar is bracket-like), so a new comment that partially overlaps an existing one is cut back to nest inside it. Comment ids are positional (`c1`...) and renumber after every edit.
  - **Formatted view**: CommonMark turns a line that *starts* with `<!--` into one opaque HTML block, so `protect.ts` puts a zero-width space before block-start markers on the way into Milkdown and strips it on the way out (wired into `FormattedEditor.tsx`, round trip tested against real Milkdown). A ProseMirror plugin (`comments/formattedPlugin.ts`) hides the marker nodes and highlights anchors; cards live in a right gutter (`CommentGutter.tsx`, aligned to the anchor's viewport Y, stacked so they never overlap, recomputed on scroll/resize/content resize). `Mod-Shift-C` shows/hides cards, `Mod-Shift-M` collapses markers (Source), both persisted in prefs (`comment_cards_visible`, `comment_markers_collapsed`).
  - **Source view**: CodeMirror extension (`comments/sourceExtension.ts`) dims markers, or collapses them to a small chip (atomic ranges), highlights anchors.
  - `Mod-Alt-M` new comment on the selection (composer card in the gutter), `Mod-Enter` posts (also replies), Reply, Resolve (= removes the thread's markers, keeps the text; there is no "resolved" state in the grammar), `Ctrl-Cmd-→/←` next/previous comment. Author = pref `reviewer_name`, else the OS full name (Rust `os_user_name_cmd`: `id -F`), else "Reviewer". Both editors register a `CommentBackend` (`comments/store.ts`) so edits are minimal transactions (marker nodes in ProseMirror, range inserts/deletes in CodeMirror), not a document replace.
- **Versions** (`src/features/versions/`, Rust `versions/mod.rs`): `snapshots` table (document id, full content, cause, optional name, time). `Cmd-S` flushes the file and saves a version (toast "Version saved"; drafts keep Save As). Automatic versions (cause `outside write`, `before restore`) skip text identical to the newest version. Drawer **Versions** tab: save with optional name, list, inline rename, View (read-only pane replaces the editor: "Compare with current" shows an inline word diff, Restore, Back), Restore (current text saved first, applied through the editor so it is one `Cmd-Z` step), Use as baseline, Delete.
- **Baseline review** (`src/features/review/`): `working_baselines` per document (content, origin kind file/version/current, ref, label, plus `lanes` and `disk_text`). Set when a file is first tracked (its text when first opened). `diff.ts` = Myers diff, lines first, then words inside changed line blocks (lines paired by position when similar; unpaired lines are whole insertions/deletions); `changes.ts` computes changes on the *marker-free* text (so comment markers can never be split or show up as changes), groups by `diff_granularity` pref (`word` | `sentence` default | `block`), hides cosmetic Markdown-only differences (`*`/`_`, bullet style...), and implements accept (fold into baseline) / reject (revert the text; markers inside the range are kept). **Origin**: `lanes.ts` keeps run-length provenance per character of the current text plus "tombstones" for deletions; the review service attributes every text change seen in the documents store to the active origin (`origin.ts` `withOrigin`): `app` by default, `incoming` for merged outside writes, `agent` for MCP edits (`edit_document` / `insert_text` are wrapped in `bridge/handlers.ts`), `base` for rejects/comment markers (neutral). Change origin = lanes under the change: `in-app` / `incoming` / `agent` / `mixed`. Lanes and `disk_text` persist together (only while the text equals the saved text), so changes made while AMark was closed are found on open (diff of last known disk text -> disk = incoming, old text kept as an automatic version). Rendering: insertions green (incoming) / blue (in-app; agent has a violet underline), deletions struck through inline (CodeMirror widgets; Formatted view aligns Markdown offsets to ProseMirror positions in `align.ts`). Drawer **Review** tab: list with origin badges, per-change Accept/Reject, Accept all / Reject all, Set baseline to current. Keys: `Mod-Alt-→/←` next/previous (scrolls to it, shows a change bar above the editor), `Mod-Alt-A` accept (first press focuses the first change), `Mod-Alt-X` reject (only when a change is focused: review wins over strikethrough, otherwise the key goes to the editor), `Mod-Shift-E` opens the Review tab; accept/reject auto-advance. All shortcuts are one capture-phase window listener (`review/shortcuts.ts`, `event.code` because Option rewrites `event.key`).
- **Outside writes** (Rust `watch/mod.rs`, TS `review/service.ts`, `review/merge3.ts`): `notify` watches the parent directories of open files; events are debounced (180 ms), AMark's own writes are ignored by content hash (`commands::write_file` records the hash before writing), deleted/moved files raise a banner. On an outside change TS runs a three-way merge (base = last synced disk text = `savedText`, ours = editor text, theirs = new disk text; lines first, conflicting line clusters retried per word, comment markers are single tokens). Clean merge: applied through the editor as one undo step, marked `incoming`, `savedText` moves to theirs (so autosave writes the merged text back if it differs), the replaced text goes to `overwritten_texts` (pruned at 30 days / 32 MiB) and the pre-merge text becomes an automatic version. Conflict: the editor text is kept, theirs is stored (`review_conflicts`) and an inline card offers Take theirs / Keep mine / View diff. Until the user chooses, the next autosave writes the editor text (= "keep mine"); theirs stays recoverable from the card and the version history.
- **MCP tools** (`mcp/registry.rs` + `bridge/reviewHandlers.ts`): `list_versions`, `save_version`, `show_version`, `restore_version`, `list_comments`, `add_comment` (anchor by exact text, `occurrence` required when ambiguous, author "Claude" by default), `reply_comment`, `resolve_comment`, `list_changes` (ids, kind, origin, old/new text, line, context), `accept_change`, `reject_change`, `accept_all`, `reject_all`, `set_baseline` (current text or `version_id`). Policies: reads are pre-allowed; undoable edits (comments, reject*, restore, save) are Auto; `accept_change`, `accept_all`, `set_baseline` ask the user (they hide the agent's own edits from review). All take the same optional `path` as the document tools and need a saved file (drafts are rejected with a clear message).
- **Storage**: tables are created by `review::ensure_schema` (`CREATE TABLE IF NOT EXISTS`, called from `db::init`) instead of a numbered migration, so M3b's migrations cannot collide: `snapshots`, `working_baselines`, `overwritten_texts`, `review_conflicts`.
- Debug hook: `window.__amarkReview` = `{useReview, useComments, getCommentBackend}` next to `window.__amark`.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (187 tests; M3a adds marker grammar 25, diff/changes/lanes/merge3 incl. randomised round trips, alignment, protect + Milkdown round trip, formatted-plugin decorations in jsdom, review service flows with mocked IPC: tracking, origins, clean merge with typing in flight, conflict, accept/reject, change made while closed), `cargo clippy --all-targets -- -D warnings`, `cargo test` (adds baselines, version store, pruning, conflicts, watcher incl. real fs events), `pnpm tauri build --debug --no-bundle`.
- Real app (debug binary copy, `AMARK_MULTI_INSTANCE=1`, `AMARK_MCP_INFO`, `AMARK_EVAL`, `AMARK_SNAPSHOT`; evidence in the scratchpad `m3a/`): via curl against the MCP server `add_comment` / `reply_comment` wrote exact markers to the file on disk; `edit_document` appeared as origin `agent`; `printf >> file` was merged and listed `incoming`; an in-app edit (editor handle) listed `in-app`; `reject_change` of an outside deletion restored the text on disk; `save_version` + `restore_version` round trip; Mod-S path (`runCommand("save")`) added a version and toast; the UI Reply and Resolve buttons wrote/removed markers; synthetic `Mod-Alt-M`, `Mod-Alt-→`, `Mod-Alt-X`, `Mod-Alt-A` events drove composer, navigation, reject and accept; a conflicting outside write showed the conflict card and kept the editor text; moving the file away showed the banner; relaunch after an outside write created an automatic version and listed the change as incoming. Screenshots: `review-formatted.png`, `review-source.png`, `composer-versions.png`, `conflict.png`, `versionpane.png`.
- **Not verified**: real keystrokes (no synthetic OS key events here; the handlers were driven with dispatched `KeyboardEvent`s), the native `Cmd-S` menu path itself (it routes through `runCommand("save")`, which was called), dragging text into comments, behaviour with files over a few hundred KB (diff and alignment are O(n) per recompute, throttled to 140 ms / 220 ms after typing stops).

### Limitations / known gaps

- A comment that partially overlaps another is cut back to nest (the grammar cannot express crossing anchors). `Resolve` deletes the thread; there is no archive.
- Formatted-view review decorations are placed by aligning the Markdown source with the rendered text (greedy subsequence match with a 400-character window). Entities, unusual escapes or very long link targets can shift a highlight by a few characters; the drawer list and the Source view are exact. Tables and images carry no highlights of their own.
- Provenance is per character of the raw text; undo/redo count as in-app edits. Origin of a deletion comes from a tombstone and is lost if the surrounding text is later replaced wholesale.
- After accepting a single change, lane labels of neighbouring accepted text are reset only for that range.
- A conflict is not blocking: the editor text is written by the next autosave (see above). On a conflict the editor text is saved as an automatic version first, and theirs is kept in `overwritten_texts` and in the conflict card until it is resolved.
- `diff_granularity` and `reviewer_name` are prefs without a Settings UI yet. Agent authored comments use the name "Claude".
- Versions do not store images (assets), no git integration (M4).
- The `placeholderConfigCtx` uncaught error logged when a tab is closed before its Formatted editor finished creating is from M0 editor teardown, not from M3a.

## Review fixes (M1/M2)

Fixes for the verified code-review findings. Evidence (real app, debug build, unique binary copy, `AMARK_MULTI_INSTANCE=1`) is in the scratchpad `fixes1/` (`curl-evidence-1..5.txt`, `app.log`, `s1-card.png`, `s-stall.png`, `s-clean-start.png`, scripts `eval-c.js`, `mcpcall.py`, `cancelcall.py`).

- **Browser navigation is not pre-approved any more** (`mcp/policy.rs`, `Policy::Nav` in `mcp/registry.rs`). `browser_open` / `browser_navigate` are not in `--allowedTools`. Pref `agent_browser_autonomy` (`ask_new_sites` default | `trusted`, Settings > Agent). In `ask_new_sites` a navigation is automatic only if its origin (scheme+host+port) was loaded in this app session by the user (address bar) or by an approved agent navigation, AND query+fragment <= 64 chars (path <= 200); otherwise an approval card shows the resolved full URL and why it asks. Back/forward/reload and `about:blank` are automatic. Origins reached by in-page clicks or redirects are deliberately not counted as visited (they could be agent-induced). Document edits stay `Auto`.
- **Server-side enforcement** (`mcp/mod.rs::authorize`, `mcp/auth.rs`). Every spawned `claude` gets its own random token written into its 0600 mcp-config (dir 0700); the server maps token -> chat session (no session header any more) and revokes it when the process exits. `Ask` and `Nav` tools run only with an approval for that exact call: the `approve` flow records a single-use 120 s grant keyed by session + tool + canonical input, which `dispatch` consumes; without one, `dispatch` runs the approval flow itself (card), so a client that skips the permission prompt gets the card instead of the action. A caller without a chat session (debug dev token, curl) can never get an `Ask` tool executed. Debug builds only: `AMARK_MCP_INFO` writes `{url, token}` (mode 0600, deleted on exit); the token has no session. Release builds have no such token.
- **Chat Markdown** (`features/chat/Markdown.tsx`): remote images are never rendered; a placeholder "Open image (host)" opens the URL in the default browser on click (it is NOT loaded inside the app: the CSP forbids it). Inline `data:image/{png,jpeg,gif,webp}` images are shown. Links open via `browser_open_external`, middle-click is blocked too. **CSP** for the main webview in `tauri.conf.json` (`csp` and `devCsp`): `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: asset: http://asset.localhost; font-src 'self' data:; connect-src ipc: http://ipc.localhost 'self'; object-src 'none'; base-uri 'none'; form-action 'none'` (dev adds the Vite origin, `ws://localhost:1420` and inline scripts). Verified in the real app: a remote `fetch` and a remote `Image` from the main webview are blocked, startup logs no console errors, editor, review UI, browser panel and chat work. Consequence: remote images inside *documents* are not shown in the editor (no remote `img-src`); local images need the `asset:` protocol when image support is added. No `frame-src`/`worker-src` was added: if an M3b export preview needs a blob/data iframe, add exactly that directive.
- **"Always this session"** (`agent/approvals.rs`): rule = tool name + canonical (sorted-key) JSON of the input for every tool, except Bash commands that are a simple allowlisted read-only prefix (`git status|diff|log`, `ls`, `pwd`, `cat`; no `& ; | > < $ \` ( ) * ? ~ ! quotes`, no `--output`/`--exec`/`-c`) where `Bash:<prefix> *` applies. The card shows the complete input (scrollable, "Show everything" lifts the height cap, nothing is cut), the resolved URL for navigation, and one sentence stating what "Always this session" covers.
- **One file = one tab** (`src-tauri/src/fs`, `src/stores/documents.ts`, `src/bridge`): `canonical_path` (std canonicalize; not-yet-existing file = canonical parent + name; missing parent = lexically cleaned) is applied in `openFile`, Save As, `openFolder` and to `args.path` of every bridge request (`canonicalizeArgs` in `bridge/index.ts`, so M3 handlers get it for free). Documents are keyed by the canonical path. **Autosave never overwrites a changed file**: `write_file_if_unchanged(path, expectedHash, content)` (FNV-1a 64 of the bytes on disk; the store sends the hash of `savedText`, so M3a's merge, which updates `savedText`, keeps it correct; `src/lib/hash.ts` equals `fs::content_hash`). Refused -> nothing written, `amark:disk-conflict` event, and M3a's watcher merge decides; after 1.5 s it retries once, then reports ("changed on disk ... Press Cmd-S to replace") and only an explicit Save may overwrite. Calls `watch::note_write` before writing. Small race window between check and rename (documented in `fs::write_if_unchanged`).
- **Browser child webview**: capability uses `"webviews": ["main"]` (the main webview's label is `main`); navigation / new-window to `tauri://`, `ipc://`, `asset://`, `http(s)://{tauri,ipc,asset}.localhost` and the Vite dev origin is refused (`browser::is_app_url`).
- **Turn state machine** (`agent/turn.rs`, pure, tested): the turn is claimed atomically (Idle -> Starting) before anything is awaited; each process has a generation, and stdout/stderr/exit of an obsolete generation are ignored (a restart for a model change detaches the old process first, so its exit cannot idle the new turn); Running is set in the same critical section as the stdin write; a Stop during Starting is seen by the send path; the Stop watchdog is bound to (turn, generation): SIGTERM after 4 s, SIGKILL 3 s later, bounded 2 s wait, a separate exit watcher reaps the child even if a grandchild holds the pipes (and revokes its token, removes its config).
- **Cancellation**: the MCP request's cancellation token is honoured (`call_tool` selects on `ctx.ct`; the dispatch future is dropped); pending approvals end as "cancelled" (card text) on MCP cancel, session stop / process exit, and after 10 minutes; the UI bridge has a drop guard that removes the pending sender and emits `ui-bridge://cancel {id}`; the frontend keeps a cancelled-id set and mutating handlers call `ctx.throwIfCancelled()` (handlers take an optional second `HandlerCtx` argument, so M3 handlers need no change).
- **insert_text at cursor** collapses a selection to its head and inserts there (`features/editor/insertAtHead.ts`: CodeMirror transaction, ProseMirror collapse before milkdown `insert`); the selected text is never replaced.
- **Browser refs** (`browser/agent.js`): each ref stores a fingerprint (tag, role, accessible name, hash of text for non-editable elements) and the page id (URL without hash + navigation counter); acting on a ref whose element changed or after the page navigated (including `pushState`) is `stale_ref`. Snapshots refresh the fingerprint; typing into inputs does not invalidate a ref.
- **Model "Default"** sends an explicit `"default"` (null means "keep"); `turn::resolve_model`; persisted (and the session row re-emitted) before the process restart.

### Verification (Review fixes)

`pnpm typecheck`, `pnpm lint`, `pnpm test` (187 tests; new: `lib/hash`, `lib/csp`, `stores/documents` canonical keys + conflict deferral, `bridge/index` canonicalising and cancel, `chat/Markdown`, `editor/insertAtHead`, `browser/agent` fingerprints), `cargo clippy --all-targets -D warnings` and `cargo clippy --release --lib -D warnings`, `cargo test` (117; new: approvals rule keys + grants, `mcp/policy` navigation decisions, `mcp/auth`, `agent/turn` state machine, `fs` canonical path / guarded write / hash vectors, `browser::is_app_url`, bridge cancel, info file mode), `pnpm tauri build --debug --no-bundle`: pass.

Real app (debug build): startup with the new CSP shows no console errors; remote fetch/image from the main webview blocked; two path spellings (plain, symlink dir, `..`) open one tab; an external change followed by an edit is not overwritten (disk keeps the external text, "Save failed" state); browser panel loads pages; a real haiku turn asking for `browser_navigate` to a never-visited domain shows the approval card with the full URL (Deny reaches the agent; Allow once navigates with exactly one card, no double prompt; the next navigation to that origin is automatic); curl: wrong/no token -> 401; dev token (no session) calling `browser_click`/`browser_evaluate`/`browser_navigate` to a new origin or with a long query is refused without executing; the agent's own token calling `browser_click` directly gets a card, Deny -> not executed, Allow once -> executed; an MCP `notifications/cancelled` turns the waiting card into "cancelled"; the info file is mode 0600 and gone after SIGTERM.

### Not verified / notes

- Token revocation on process exit and the Stop watchdog's SIGKILL stage are covered by unit tests of the pure parts only (not observed in the real app). A WKWebView in a background window stops its JS timers: bring the app to the front (`osascript ... set frontmost`) when scripting it with `AMARK_EVAL`.
- "Load image on click" in chat is "open on click in the default browser" (see CSP above).

## M3b Find, folder search, outline, export, serialisation fidelity (done)

### What works

- **Serialisation fidelity** (`src/features/editor/fidelity.ts`, `formattedSync.ts`, wired into `FormattedEditor.tsx`; supersedes the M0 note that the first Formatted edit rewrites the whole file). Two layers: (1) `detectStyle` reads the document's own habits from its mdast (emphasis `*`/`_`, strong, bullet char, rule, `~~~` vs backtick fences, list item indent, setext headings, closing `#`s, ordered-list numbering, hard-break style) and writes them into remark-stringify's options object, which `FormattedSync` mutates in place (remark-stringify reads the same object at every serialisation). (2) `mergeEdit(original, known, next)`: the editor's serialisation before the edit (`known`) is diffed against the one after (`next`) per top-level block; only changed blocks (and inside a changed block only the changed lines, when line counts agree) are applied to the *original* text, so untouched blocks keep their bytes (comment markers, tables, `* ` bullets, setext, front matter, CRLF). Blocks of `original` and `known` are aligned by position (same parser, same count) or by an LCS over block content; if alignment fails the old behaviour (whole serialised text) is the fallback. Front matter is not shown in the Formatted view (`splitFrontMatter`), it is re-attached unchanged; M4's front matter UI can build on that. `applyText` (agent edits) now reports the text it was given instead of the editor's re-serialisation. Tests: `fidelity.test.ts` (corpus: front matter, setext, `*`/`__`, hard breaks both styles, nested `*` lists with 4-space indent, `***`, task lists, tables, `~~~` fences, comment + reply markers, footnotes, CRLF; open, one-character edit, assert exactly one line differs), `formattedSync.test.ts`.
- **Find / replace** (`src/features/find/`): one `FindPanel` above the editor drives either view through a `FindAdapter` on `EditorHandle.find`. Formatted: a ProseMirror plugin (`pmFind.ts`, `findPlugin` registered with `crepe.editor.use`) matches per text block and decorates; Source: a CodeMirror state field (`cmFind.ts`) that does the same on the string (not `@codemirror/search`, whose highlights only exist while its own panel is open; we do use its `selectNextOccurrence` for Mod-D and `selectSelectionMatches` for Mod-Shift-L in Source). Case / whole word (Unicode-aware) / regex flags (`$1`, `$&`, `$<name>` expand in regex mode), invalid regex reported in the counter, replace / replace all (one undo step), counter "n of m". Shortcuts are native menu accelerators (Edit menu): Mod-F find, Mod-Alt-F find and replace, Mod-G next, Mod-Shift-G previous, Mod-Shift-F folder search; Shift-F3 / F3 are window key handlers in the panel; Esc closes; Enter / Shift-Enter step. Flags persist in pref `text_search_flags` (shared with the folder search). Mod-F seeds the query from a one-line selection.
- **Folder search** (`src-tauri/src/search/`, `src/features/search/`, sidebar Search tab): `search_names` = fzf-style fuzzy match (fzy scoring, smart case, file-name bonus, matched positions highlighted) over a 10 s cached file list; `search_text_start` streams full-text results (`search://batch`, `search://done`, caller-chosen id so no event races the reply, `search_cancel`, new keystroke cancels the previous job) using the `ignore` walker (same rules as the tree: .gitignore, hidden, `.git`, `node_modules`), 2 MiB per file cap, binary files skipped, 200 matches per file and 2,000 in total (flag in the summary), regex/case/whole-word flags, glob filter (comma separated). Results grouped per file with line previews (match ranges in UTF-16 units, long lines shortened around the match). Click a hit: the file opens, the find panel shows the same query and the match on that line is selected and scrolled to (Source: exact; Formatted: nth match, falling back to the paragraph that looks like the source line when markup changes the match count). Mod-Shift-F opens the tab and focuses the field (seeded from the selection). Text search starts at 2 characters.
- **Outline** (`src/features/outline/`, sidebar Outline tab): headings from the mdast (setext, in quotes/lists, not in code, front matter skipped), nested tree, "Show N levels" (pref `outline_depth`, counted from the shallowest heading), click navigates in either view (`EditorHandle.outline.reveal`: Formatted scrolls to the n-th heading element and puts the caret there, Source scrolls to the line), the current section is highlighted while scrolling (`outline.subscribe`: scroll listener on the Formatted scroller / CodeMirror scrollDOM). `sidebar/outline.ts` re-exports `extractHeadings` for the old import.
- **Export** (`src-tauri/src/export/`, `src/features/export/`): File > Export… (no shortcut; Mod-Shift-E is review's). Dialog is overlay-guarded: Word / PDF / HTML, include comments, include track changes (prefs `export_format`, `export_with_comments`, `export_with_trackchanges`), tool check on open (`export_status`; missing or non-running pandoc/typst disables Export and shows `brew install pandoc typst`), native save panel (`export_pick_path`), result with "Show in Finder". `export_document` writes input + our own Lua filter to a temp dir, runs `pandoc -f markdown-smart+lists_without_preceding_blankline+task_lists` (PDF: `-t typst --pdf-engine=<typst path>`, HTML: standalone with embedded resources), writes the output file atomically from the temp dir, 120 s timeout. Tools are found via `AMARK_PANDOC` / `AMARK_TYPST`, `PATH`, Homebrew, `~/.local/bin`, `~/.cargo/bin`, mise/asdf shims. No reference.docx is shipped (pandoc's default styles).
  - **Filter** `export/lua/amark_markers.lua` (own work): reads `<!--amark: {author,time}@@body-->…<!--amark-end-->`, `<!--amark-reply: …-->` (attached to the comment before it, as separate Word comments over the same range), `<!--amark-ins-->…<!--amark-end-ins-->`, `<!--amark-del-->…<!--amark-end-del-->` whether pandoc sees them inline or as block-level raw HTML (pandoc splits a comment at the start of a line off as a block; the filter moves such markers into the neighbouring paragraph), including ranges and changes that span paragraphs. Deviation from "raw OOXML": it emits pandoc's own comment-start / comment-end / insertion / deletion spans, which pandoc's docx writer turns into `w:comment*`, `w:ins`, `w:del`/`w:delText` (less fragile than hand-written XML). Comments off: markers dropped, anchored text kept. Track changes off: insertions accepted, deletions dropped. HTML/PDF: comments become `[n]` marks plus a "Comments" list, changes `<ins>`/`<del>` (PDF: underline / strike-out).
  - **Threading**: the filter writes the reply links to `AMARK_THREAD_MANIFEST`; `export/docx.rs` then adds `w14:paraId`s, `word/commentsExtended.xml`, its content type and relationship so Word shows replies as threads (zip rewrite with the `zip` crate).
  - **Author**: payload author, else `AMARK_AUTHOR` / `PANDOC_COMMENT_AUTHOR` / OS full name (`id -F`) / `$USER` / "AMark". Tracked changes carry that name and the export time (the markers do not record authorship).
  - **Track-change source for M3a**: the file normally contains no ins/del markers; `src/features/export/trackChanges.ts` has `registerTrackChangesExporter(fn)`. The review model should register a function returning the document Markdown with `<!--amark-ins-->`/`<!--amark-del-->` markers for changes against its baseline (return `null` for "none"). Until then the document text is exported as is (markers already in the text are honoured). Not registered by M3a yet.
- **MCP tools** (registry + `src/bridge/m3bHandlers.ts`, spread into `handlers`): `find_in_document` (query, path?, case_sensitive, whole_word, regex, max_results, context_lines; works on unsaved text or a file on disk), `search_files` (query, glob, names_only, flags, max_results, folder), `get_outline` (path?, max_depth), `export_document` (format, path?, output?, include_comments, include_track_changes; policy Ask because it writes a file; default output next to the document). Unit tests in `bridge/m3bHandlers.test.ts`.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (new: fidelity corpus, formattedSync, find model, headings/outline tree, MCP handlers); `cargo clippy --all-targets -D warnings` (my modules are clean; run it for the whole crate to see other people's); `cargo test` (new: fuzzy scoring, text search over a temp tree with .gitignore / hidden / binary / big / glob / flags / UTF-16 ranges / caps / cancel, name search, export args, docx threading XML, and an end-to-end docx export that runs only where pandoc works); `pnpm tauri build --debug --no-bundle`.
- Real app (debug build copied to a uniquely named binary, `AMARK_MULTI_INSTANCE=1`, `HOME` pointed at a scratch folder so the database is separate, `AMARK_EVAL` scripts, `AMARK_SNAPSHOT`), evidence in (local run, not kept in the repository):
  - fidelity: tricky document opened in Formatted view, one character typed into a paragraph with a real DOM edit, autosave: `diff` of the file shows exactly that line (`tricky.orig.md` vs `fx/tricky.md`, `run1.log`, `fidelity.png`).
  - find/replace in both views (`run2.log`, `run4.log`, `find-source.png`, `search-and-find.png`): counts, next/prev, case flag persisted to the pref, regex, invalid regex, replace one, replace all with `$&`, Esc clears the highlights, Shift-F3.
  - folder search (`run5.log`, `search-tab.png`): results for `needle` grouped per file, `build/` (gitignored) absent, fuzzy `gde` finds `docs/guide.md`, click a hit opens the file with the 2nd match current, regex and glob (`docs/**`).
  - outline (`run8.log`, `outline.png`): click navigates in both views, the highlighted section follows scrolling, depth setting.
  - export (`run10.log`, `out/`): a document with a comment + reply and ins/del markers exported to .docx / .pdf / .html / .docx without comments: `word/comments.xml` has both comments with author and date, `document.xml` has `w:commentRangeStart/End`, `w:ins`, `w:del` + `w:delText`, `commentsExtended.xml` links the reply to its parent, all parts well formed, the no-comments export has no ranges or changes; the PDF text and layout checked (`out/commented.pdf`). Dialog screenshots: `export-dialog.png`, `export-missing.png` (pandoc/typst not found -> brew hint, Export disabled).
  - MCP over HTTP (`mcp.py`): `find_in_document`, `search_files` (text and names), `get_outline`, invalid regex -> tool error; `export_document` answers "needs the user's approval" without a chat session (policy Ask), its handler is covered by unit tests and the underlying command was run through `export_document` directly.

### Limitations

- Fidelity: inside a *changed line* the text is the editor's serialisation (with the detected style options), so exotic inline syntax on that one line can still be normalised (for example `<b>` inline HTML is kept, but `*` vs `_` intraword rules or table padding follow remark-stringify). When the original and the editor's serialisation have different block structure that cannot be aligned, the whole text is rewritten as before. Front matter is hidden in Formatted view; edit it in Source.
- Find in the Formatted view cannot match inside HTML-comment markers or atom nodes (it matches the rendered text); it matches per text block, so a query cannot span a paragraph break. The Source view matches the raw text including markers. Folder-search hit -> Formatted view selects the n-th match and falls back to a paragraph heuristic when markup changes the count.
- Folder search covers the files on disk (an unsaved edit shows after the 500 ms autosave) and does not search `.git`, hidden files or ignored files (no "include ignored" toggle yet). No "search all changed files" (git is M4).
- Export: Word comments carry no rich formatting (plain text with line breaks); tracked-change authorship/time are the exporting user and export time; HTML/PDF show comments as a list at the end; no Mermaid rasterisation or maths handling beyond pandoc's defaults; PDF needs typst; the .docx has not been opened in Word itself (structure checked via the XML; LibreOffice/Word not available here); `.mdh` history bundles are not implemented.
- Native menu accelerators (Mod-F/G/Shift-G/Shift-F/Alt-F) and the native save panel could not be driven with real key chords or clicks from this environment; the commands behind them were exercised through `runCommand`, DOM events and `invoke`.
- The pandoc/typst used for verification were installed with mise (`brew` is not on this machine) and passed through `AMARK_PANDOC` / `AMARK_TYPST`.

## M4b Git integration, `amark` CLI + stdio MCP, binary discovery (done)

### What works

- **Binary discovery** (`src-tauri/src/tools/mod.rs`): one module for `claude`, `pandoc`, `typst`, `git`. Order: explicit override (pref `tool_paths.<name>`, Settings > Tools) -> env var (`AMARK_<NAME>`, for claude also the older `AMARK_CLAUDE_BIN`) -> this process's `PATH` -> the **login-shell PATH** (`$SHELL -l -c 'printf ... "$PATH"'`, markers around the value so a banner cannot corrupt it, 4 s timeout with a process-group kill, resolved once; `tools::warm_up()` starts it in the background at launch, `/bin/zsh` when `$SHELL` is unset) -> well-known folders (Homebrew, `/usr/local/bin`, `~/.local/bin`, `~/.cargo/bin`, `~/.bun/bin`, `~/.claude/local`, volta, npm-global, nix, mise shims + `installs/<tool>/{latest,latest/bin,newest 2 versions}` + one archive sub-folder level, asdf shims + installs, `/usr/bin`). `/usr/bin/git` is ignored when `xcode-select -p` fails (that stub pops up an install dialog). `find_working` runs `--version` and continues with the next candidate when a shim is inactive. `agent/process.rs` (`find_claude`, `child_path`) and `export/mod.rs` (`find_tool`, `usable_tool`, `export_status`, the pandoc PATH) now delegate to it. **Children get the merged login-shell PATH** (`tools::child_path`: the tool's own folder first, login PATH, process PATH, known folders): claude, pandoc/typst, git. Overrides are applied at startup and after every `prefs_set` (`commands::prefs_set` calls `tools::apply_prefs`). Command `tools_status`.
- **Settings > Tools** (`features/git/ToolsSettings.tsx`): per tool the detected path, version and *how* it was found (override / env / PATH / login shell / install folder), an override field with Save/Reset (a bad override is reported, not used), "Detect again". Same section: **Install `amark` command** and **Connect other agents** snippets (Claude Code user/project scope, Codex, Claude Desktop JSON) with Copy buttons.
- **Git** (`src-tauri/src/git/mod.rs`, commands `git_repo`, `git_status`, `git_log`, `git_show`, `git_refs`, `git_repo_settings_get/set`; frontend `src/features/git/`). Shells out to the discovered git only. Every call has a timeout (15 s, status 20 s), caps output at 32 MiB, runs with `core.fsmonitor=false` (a hostile repo config could otherwise run a program on `git status`), `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`; revisions are validated with `rev-parse --verify --end-of-options <rev>^{commit}` (a rev such as `--output=x` is refused) and passed on as full hashes.
  - **Repo detection** for the open folder and for each document (`rev-parse --show-toplevel`, canonical root): branch / detached HEAD / HEAD short hash / no commits yet; not a repo, git missing, empty repo, detached HEAD and timeouts are values or readable errors, never crashes (tested).
  - **Changed files** (Files sidebar, `ChangedFiles.tsx`): `status --porcelain=v2 -z --branch --untracked-files=normal`, parsed in Rust (ahead/behind, untracked, conflicts; capped at 3,000 entries -> "truncated"). Markdown-like files are listed (others counted as "+N other changed files"), click opens. Toggle **Uncommitted | Since `<base>`** (merge base with the repo's base branch -> `git diff --name-status -z` + untracked). Next / previous changed file: buttons and **Mod-Alt-]** / **Mod-Alt-[** (capture-phase window listener on `event.code`; wraps around). Refresh: folder change, window focus, debounced after saves, manual button.
  - **Versions drawer**: a "Git history" section under the saved versions (`GitHistory.tsx`): commits that touched the file (`git log --follow --name-only`, so renames are followed and each commit carries the file's path *at that commit*), with View (read-only pane, "git" badge), Compare with current (the M3a word diff), Restore this version (same safety version + one undo step: `versions/store.ts::restoreText`), Use as baseline. `Viewing` in `versions/store.ts` got an optional `git` field (synthetic snapshot id -1); `VersionPane.tsx` shows the badge and routes Restore to `restoreText`.
  - **Review baseline = git ref**: `setBaselineToGitRef` (`features/git/actions.ts`) calls the existing `setBaseline(docId, text, {kind: "git", ref: <full hash>, label: "<rev> · <short> <subject>"})`, so it persists and survives restarts like the other origin kinds (verified: `review_get` returns `origin_kind: "git"`). Review tab: "Compare with git…" picker (HEAD, HEAD~1, base branch, branches, tags, recent commits, free text) and the header reads "Comparing with git HEAD~1 · 3cbce76 add second paragraph". A per-repo **base branch** (`git_repo_settings` table, created by `git::ensure_schema` from `db::init` like `review::ensure_schema`) is set with the "base" link next to a branch in the picker; without one `main` / `master` / `develop` is guessed.
- **`amark` CLI** (`src-tauri/src/bin/amark-cli.rs`, same crate as a second `[[bin]]`; `default-run = "amark"` in `Cargo.toml`). The bundle contains `Contents/MacOS/amark-cli` (verified in `AMark.app`); it is called `amark-cli` because the app's own binary is `amark` and both would collide (case-insensitive FS); "Install `amark` command" symlinks it as `amark`. No dependency besides serde_json (hand-written HTTP/1.1 over `TcpStream`, hand-written stdio JSON-RPC). Commands: `open <path[:line|#heading]>...` (launches AMark with `open -b com.atseland.amark`, falls back to `open -a AMark`, waits up to 30 s, then asks the running app; passes HOME and `AMARK_*` to the launch), `review <path> [--origin incoming|in-app|agent|mixed] [--json]`, `versions`, `show --at current|baseline|<n>|v<n>|git:<rev>`, `diff --from <ref> [--to <ref>] [--json]`, `documents [--top N] [--open]`, `mcp`, `--help`, `--version`. Exit codes 0 / 1 failed / 2 usage / 3 AMark not running (also: stale endpoint file with a dead pid, or a dead port). JSON schemas: `amark.review/1` (document, baseline{kind,ref,label}, conflict, origin_filter, pending, changes[{id,kind,origin,old_text,new_text,line,context}], comments[...]; `changes: []` = nothing waiting), `amark.diff/1` (document, from{ref,label}, to{ref,label}, identical, changes[...] without origin), `amark.versions/1`, `amark.documents/1`, `amark.show/1`, `amark.open/1`, endpoint file `amark.endpoint/1`.
  - **Server side** (`src-tauri/src/cli/mod.rs`): a *separate* axum listener on 127.0.0.1:<random port> with its own random token (MCP tokens do not work on it and vice versa), `GET /cli/v1/identity`, `POST /cli/v1/{documents,review,versions,show,diff,open}`. The endpoint file `~/Library/Application Support/com.atseland.amark/endpoint.json` (`AMARK_ENDPOINT_FILE` overrides it, for tests) is written atomically with mode 0600 `{schema,url,token,pid,version}` and removed on quit and on SIGTERM only if it still names this pid. Each endpoint is answered by the frontend through the UI bridge (`cli_<name>` handlers in `src/bridge/cliHandlers.ts`: they reuse the review model, `computeChanges`, versions and the git IPC), 40 s timeout; the server waits (max 20 s) for the frontend's `cli_ui_ready` signal (sent by `startGit()` after the bridge listener exists) so a request right after launch is not lost. Read-only except `open`.
  - **`amark mcp`**: line-delimited JSON-RPC on stdio: `initialize` (echoes a supported protocol version), `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Tools `documents`, `review`, `versions`, `show`, `diff` (readOnlyHint) and `open`; errors are `isError` tool results. Relative paths resolve against the client's cwd.
  - **Install**: Settings > Tools > "Install `amark` command" (`cli/install.rs`): symlink into `/usr/local/bin` if it exists and is writable, else `~/.local/bin` (created); never replaces a foreign file/link (an older AMark link is replaced); the message says whether the folder is on PATH. `AMARK_CLI_INSTALL_DIRS` (colon list) overrides the folders (tests). "Connect other agents" snippets: `claude mcp add --scope user amark -- amark mcp`, project scope, `codex mcp add amark -- amark mcp`, Claude Desktop JSON.
- **MCP tools for the in-app agent** (`mcp/registry.rs`, handlers in `src/features/git/handlers.ts`, spread into `bridge/handlers.ts`): `git_status` (path?, since_base?), `git_log` (path?, limit), `git_show` (path?, rev) — pre-allowed, read-only; `set_baseline_to_git_ref` (path?, rev) — policy Ask like `set_baseline`. Not-a-repo answers `{git: false, message}`. `bridge/reviewHandlers.ts` now exports `fileDoc` and `tracked` (nothing else changed there).
- Small additive edits outside my folders: `lib.rs` (modules, setup: prefs -> tools, `tools::warm_up`, `cli::start`, command registration, `cli::shutdown` on exit), `commands/mod.rs::prefs_set` (one call), `db/mod.rs` (`git::ensure_schema`), `stores/ui.ts` (`SettingsSection` + "tools"), `SettingsDialog.tsx` (Tools section), `Drawer.tsx` (GitHistory, BaselinePicker, "git" baseline label), `FilesTab.tsx` (`<ChangedFiles/>`), `App.tsx` (`startGit`), `lib/ipc.ts` (`tool_paths` pref type), `Cargo.toml` (bins), `bridge/handlers.ts` (two spreads). Debug hook: `window.__amarkGit = {useGit, refreshGit}`.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (242; new: `bridge/cliHandlers.test.ts` refs / diff / show / versions (git failure tolerated) / documents, `features/git/git.test.ts` changed-file navigation, not-a-repo, base mode, key handler), `cargo clippy --all-targets -- -D warnings` and `--release --lib`, `cargo test` (151 + 5 CLI tests; new: tools (login-PATH probe, override precedence, env names, known dirs, child PATH), git (porcelain v2 / name-status / log / refs parsers, a real temp repo with 3 commits + rename: info, `log --follow`, show, bad revs, status, since-base; not a repo / empty repo / detached HEAD; settings table), cli (endpoint file mode 0600 and owner-only removal, tool mapping, install rules), registry git policies), `pnpm tauri build --debug --no-bundle` and `--bundles app` (the `.app` contains `amark-cli`).
- Real app (debug binary copy `amark-m4b` + `amark-cli`, `AMARK_MULTI_INSTANCE=1`, `AMARK_ENDPOINT_FILE`, fake HOME with its own database, `AMARK_EVAL`, `AMARK_SNAPSHOT`), evidence in (local run, not kept in the repository):
  - **Empty env PATH**: `env -i USER LOGNAME HOME=...` (no PATH, no SHELL): `tools_status` finds claude, pandoc, typst (mise shims) and git (`/usr/bin/git`), all "found via your login shell's PATH" (`run-b.log`, `run-c.log`); with the real HOME a real haiku turn ran `git_log` through the pre-allowed tool and answered "add third paragraph; add second paragraph; first commit" (`run-f.log`, `e-agent.png`). (`env -i HOME` alone also drops `USER`, which makes claude report "not logged in" because its credentials are looked up by user name; a Finder launch has `USER`.)
  - **Temp repo, 3 commits + a modified file + an untracked one**: Files sidebar lists `M a.md`, `M b.md`, `U c.md` under "main"; versions drawer lists the 3 commits; View / Compare with current show the commit's version with the diff (`b-compare.png`); baseline to HEAD~1 through the picker gives exactly the two changes since that commit (", edited" and the third paragraph) and persists as `origin_kind: git` (`run-a.log`, `d-review-git-baseline.png`); Mod-Alt-]/[ walk a.md -> b.md -> c.md -> a.md and back (`run-g.log`); "Since HEAD~2" mode via the per-repo base setting (`f-since-base.png`); a non-repo folder shows no panel.
  - **CLI** (`cli-evidence.txt`, `exit-codes.txt`, `launch-evidence.txt`): `documents`, `versions`, `show --at git:HEAD~1`, `diff --from git:HEAD~1`, `diff --from git:HEAD~2 --to git:HEAD --json`, `review a.md --json`, `show --at baseline`, bad ref -> 1, bad usage -> 2, app not running -> 3 (also after SIGTERM: the endpoint file is gone; a stale file with a dead pid and a dead port are 3 as well), `open a.md:3` from the bundled `amark-cli` with `AMARK_APP` launched AMark itself and opened the file. `amark mcp` over stdio (`mcp-test.py`, `mcp-evidence.txt`): initialize, tools/list (6 tools), review / show tool calls, an error as `isError`. The in-app MCP tools over curl-style HTTP (`mcp-git-evidence.txt`): `git_status` (also since_base), `git_log`, `git_show`, a `--output=/tmp/pwn` rev refused (no file created), `set_baseline_to_git_ref` refused for a caller without a chat session, a non-repo path.
  - Settings > Tools (`c-settings-tools-top.png`, `c-settings-tools.png`, `run-c.log`): detection list with source and version, bad override reported ("File not found"), good override shown as "set here", Install created `<HOME>/.local/bin/amark -> .../amark-cli`, agent snippets.

### Limitations / notes

- The CLI answers through the frontend: the AMark window must exist and be loaded (a request that finds it unready waits up to 20 s, then the bridge's 40 s timeout applies). `review`, `versions`, `show`, `diff` on a file that is not open load it as a background tab (same as the MCP tools); they never change its text. `show`/`diff` do not strip front matter. A version "number" is the snapshot id shown by `amark versions` (`v12`).
- `git:<rev>` of a renamed file only works at revisions where the file had its current name (the drawer, which knows the name at each commit, handles renames).
- Git: no blame, no staging/commit actions, no diff of non-Markdown files; the "Changed files" list only opens Markdown-like files (md, markdown, mdown, mkd, mdx, txt) and counts the rest; status uses `--no-renames` (a rename shows as delete + untracked); worktrees and submodules use whatever `rev-parse` reports; git LFS pointers are shown as text. A huge repo can make the status refresh slow (20 s timeout -> readable error in the panel).
- The login-shell PATH probe runs a login shell (`-l`), not an interactive one: PATH changes made only in `~/.zshrc` are not seen (the well-known folders and the override field cover mise/asdf/volta/Homebrew installs). The probe has a 4 s timeout; if it times out only the well-known folders are used.
- `amark open` launches by bundle id; with several AMark copies installed LaunchServices picks one. The CLI endpoint is per user, not per window (single main window today).
- (Resolved in M4a, see its section 0: not a serialiser bug, a stray space keystroke; edge spaces are no longer written.) Observed in M4b: opening a file whose first line is `# Title` in the **Formatted** view and letting autosave run rewrote it as `# &#x20;Title` in the temp repo (the Source view leaves it alone). It shows up in the review (a spurious insert) and in git status. Worth a look when the editor features are done.
- Not verified: real key chords for Mod-Alt-]/[ (synthetic `KeyboardEvent`s were dispatched), the Dock/Finder launch path of `amark open` beyond `open -a <bundle>`, `claude mcp add amark -- amark mcp` against a real Claude Code session (the stdio server was driven with a scripted client), installation into `/usr/local/bin` (it does not exist on this machine; `~/.local/bin` was used), git LFS / submodule repositories.

## Review fixes (M3)

Data-integrity fixes for the verified review findings. Evidence (real app, debug build copied to a unique binary, `AMARK_MULTI_INSTANCE=1`, separate `HOME`, `AMARK_EVAL`/`AMARK_SNAPSHOT`) is in the scratchpad `fixes2/` (`eval.js`, `eval2.js`, `eval3.js`, `ext.sh`, `app.log`, `app2.log`, `source-gutter*.png`, `work/track.docx`).

- **Editor flush** (`EditorHandle.flush`, `flushEditors(docId)` in `editor/formatCommands.ts`): synchronously publishes the editor's current Markdown to the store (Formatted: applies the queued DOM mutations, then `getMarkdown`; Source: its doc). Called before every save (`persist`), outside-write merge, review accept/reject/baseline, version save/restore, export, every MCP bridge request (`bridge/index.ts::dispatch`), tab close, trash and quit. Making publication synchronous on every transaction was not done (flush at the boundaries covers all readers).
- **Overwrite authorisation** (`stores/documents.ts`): `forceNext` is gone. A save that finds the disk different reconciles right away (service handler) and, after the 1.5 s grace, records the hash of the disk text the user was told about (`forceHash`). Cmd-S (explicit save) passes that hash as the guard, so it replaces only that exact content; if the disk changed again it is refused and merged. Every successful save or reconcile clears it.
- **Guarded save** (`fs::write_guarded`, `write_file_if_unchanged`): read errors other than NotFound are errors; NotFound is an error unless the save is explicit (`allowMissing`); the hash is checked before the temp write and again after the fsync, right before the rename. The remaining window (last read to `rename(2)`) cannot be closed without a lock other writers would honour; documented in the code.
- **Conflicts** (`review/service.ts`): the outside text becomes a protected version (`outside-write (conflict)`, awaited) before the document's saved text moves to it; "Take theirs" first saves the editor text as a protected version; the conflict (card + stored row) is cleared only after the chosen resolution's save succeeded. The card explains where the text is and has "Recover from versions". `overwritten_texts` pruning never drops the newest row of a document. Protected versions: manual, named, and any `outside-write (conflict)*`; they are never pruned and never de-duplicated away.
- **Automatic version retention** (`versions::prune_automatic`): newest 50 automatic versions per document, 64 MiB per document, versions older than 30 days thinned to one per day; the newest automatic version always stays.
- **Close / quit / trash**: `close` = flush, save, re-check that the text did not change during the save (up to 8 rounds), close; on failure the tab stays and the error is shown (returns false; the MCP `close_tab` reports it). Quit and window close go through `app/quit.ts::confirmFlushed`: if a document cannot be saved a dialog offers Keep editing / Save a copy… / Quit anyway; Rust's 3 s force-exit watchdog is disabled once the frontend acknowledged the request (`quit_ack`). Trash flushes the affected documents first and refuses when that fails; unsaved text of removed files is kept as a draft.
- **Rename** (`db::store::document_move`): one transaction; descendants of a renamed directory are moved too; a row that already owns a destination path is archived (`current_path = deleted:<id>:<path>`, `discarded_at` set), never deleted, so its versions stay.
- **Source view and CRLF** (`editor/eol.ts`, `SourceEditor.tsx`): CodeMirror holds LF; the document's line ending is applied at the boundary in both directions and comparisons happen in editor space, so opening dispatches nothing. Files with mixed endings are normalised to the dominant one on the first edit. Selection offsets reported by `getSelection` are in editor (LF) space.
- **Restore / undo / BOM**: restore = flush, checkpoint, re-verify (re-checkpoints if the text moved), then apply. Front matter now travels with undo/redo in the Formatted view (`FormattedSync.frontByState`); a leading BOM is kept verbatim as part of `front`. Limit: an undo of a restore that changed only the front matter (same body) has nothing to undo in ProseMirror.
- **Comment anchors on accept/reject** (`review/changes.ts::replaceKeepingMarkers`): markers inside the replaced range are re-laid around the new text: comments fully inside wrap it, a comment opened before the range and closed inside it now closes after it (expands), one opened inside and closed after opens after the new text (shrinks). No marker is dropped or duplicated. Tests include the `red`/`red fox` -> `blue bear` case for accept and reject plus a sweep over edits.
- **Change ids** carry a hash (`ch1-3fa9c2`: old/new text + positions); a stale id is refused with "changes moved, list them again". The drawer shows the short form and passes the full id.
- **merge3**: pure insertions are slid left and an insertion that the other side's neighbouring replacement already contains is dropped (`alpha beta` / `ALPHA shared beta` / `alpha shared beta` -> `ALPHA shared beta`); property tests for `merge(b,x,x)`, `merge(b,b,y)`, `merge(b,x,b)`. Limit: when the two sides' diffs align the same intent differently inside one cluster the result can still contain both renderings (rare, still a clean merge).
- **Find**: `forEachMatch` (model.ts) is the one matcher (find, Formatted/Source adapters, Replace All): empty matches are skipped and the scan advances a whole code point (the old `lastIndex++` looped forever on a surrogate pair with a unicode regex), 1,000,000-iteration guard.
- **Comment markers vs code / ZWSP**: the marker scanner takes code ranges from a real mdast parse (fenced, indented, inline), cached; `unprotectMarkers` removes exactly one padding ZWSP at block start (author's own U+200B survive).
- **Export**: output equal to the source (canonical) or with a Markdown/text extension is refused; the result is written to a temp file in the destination directory, fsynced, renamed. Lua filter: `@@` splits metadata only when a JSON object stands on its left. Track changes: `review/exportMarkup.ts` + `registerTrackChangesExporter` (registered in `startReview`) emit `<!--amark-ins-->`/`<!--amark-del-->` for the pending baseline changes (checked: a real pending review exported to .docx has `w:ins`/`w:del`).
- **MCP after cancellation**: mutating review/version/comment/export handlers take the `HandlerCtx` and check after every await and right before the mutation (restore re-checks just before applying).
- **Folder search**: the remaining match budget and the cancel flag go into the per-line matching, the file read is capped at the size limit (`take(cap+1)`), the scan stops at the limit.
- **Milkdown teardown**: creation and destruction are serialised (destroy is queued after `create()` settles, errors swallowed). The original uncaught `placeholderConfigCtx` error could not be reproduced here (3 open+close races logged nothing), so this is a guard, not a verified cure.
- **Source gutter**: could not reproduce a mismatch (gutter rows and lines have identical tops/heights, at zoom 1.0 and 1.2, with wrapped lines, review decorations and comment markers: `fixes2/source-gutter*.png`, `eval3.js` metrics). Added a defensive theme rule so the gutter uses the text's font metrics.

### Verified

`pnpm typecheck`, `pnpm lint`, `pnpm test` (242), `cargo clippy --all-targets -- -D warnings`, `cargo test` (151 + 5), `pnpm tauri build --debug --no-bundle`: pass. New tests: guarded write (changed, missing, unreadable), documents store (overwrite authorisation, flush-before-save, close loop and failure, flushAll), service (conflict versions, resolve-after-save, flush before merge, stale ids), restore, front matter/BOM, CRLF helpers, accept/reject marker cases, merge3 properties, zero-width regex with emoji, ZWSP ownership, markers in code, export markup, versions retention, overwritten pruning, document_move, search budget, export output guards.

Real app (`fixes2/app.log`, `app2.log`): typing in Formatted then an outside-change event before the debounce fires keeps both edits and the file ends with both; a real outside write that overlaps an edit shows the conflict card, Keep mine writes the editor text and the foreign text is a version (`outside-write (conflict)`); typing then `close()` in the same tick writes the text to disk; a CRLF file (no final newline) opened in Source is byte-identical and not dirty; accept/reject of the `red` comment case keeps one paired marker; export with track changes from a pending review produced `w:ins`/`w:del`; exporting onto the source or a `.md` name is refused.

### Not verified / notes

- The #1 race itself (the watcher's 180 ms debounce versus Milkdown's 200 ms) is timing dependent; it was driven with the same handler through an event so it is deterministic. Native Cmd-Q / window-close dialogs (Keep editing / Save a copy / Quit anyway) are covered by code and the pure flush logic only, not clicked.
- Hash-protected overwrite: the real-app run exercised conflict + Keep mine; the "newer outside write after the warning" path is covered by the store test.
- Other agents' in-progress files were not touched except additive edits in `lib.rs` (`quit_ack`, watchdog condition), `App.tsx` (quit flow) and `handlers.test.ts`.

## M4a Editor features: bug fix, images, Mermaid + KaTeX, focus / typewriter, front matter, quit dialog (done)

### 0. The `# &#x20;Title` bug

- **Root cause**: not the comment-marker ZWSP and not the fidelity merge. In the real app a *space keystroke* reached the Formatted editor (it holds the caret at the very start of the first heading after open) from outside the process: a trusted `keydown`/`beforeinput` was logged arriving by itself, and other stray letters ("eg", "fo", "it", Backspace) hit the same place whenever a window of AMark was brought to the front while another agent drove the keyboard. A space in front of a heading is dropped by CommonMark, so remark-stringify writes it as a character reference to keep the no-op: `# &#x20;Title`. Opening and autosaving alone never changes the file (checked 4 ways: jsdom corpus, real app with the keyboard events swallowed).
- **Fix** (`editor/markdownOptions.ts`): the serialiser's `text` handler drops leading / trailing blanks at the edge of a paragraph, heading or table cell (list items and quotes are paragraphs). The same typed space now writes nothing. Whitespace inside a block is kept. A document that really contains `# &#x20;Kept` is left alone (untouched blocks keep their bytes).
- **Tests**: `editor/formattedRegression.test.ts` mounts the **real `FormattedEditor` component** (Crepe + comment / review / find / upload plugins + fidelity sync) in jsdom through `editor/formattedHarness.ts` (stubs for layout, IntersectionObserver, ClipboardEvent). For 20 documents (heading first, front matter, setext, lists, tables, quotes + code, comment markers, CRLF, no final newline, footnotes, entities, maths, Mermaid, images...): open and do nothing reports nothing (no write); one typed character changes exactly one line; no `&#x` is introduced. 11 edge-whitespace cases (heading / paragraph / list / ordered / table cell / quote, start and end) and the exact M4b symptom. The edge-whitespace tests failed before the fix (`# &#x20;Title`, `- &#x20;item one`, `&#x20;body text`, `> &#x20;quote`).
- Other entity leaks: checked headings, paragraphs, list items, quotes, table cells (all fixed by the same handler). Left as they are: `\*`-style escapes the serialiser needs, and a digit right after inline maths (`$x$&#x32;`, Crepe's own guard).

### 1. Images

- **Paste / drop into either view** -> saved beside the document in the folder of pref `image_folder_template` (default `<docname>.assets/`; `<docname>` and `<date>` are replaced; absolute, `~` and `..` templates fall back to the default), unique file name (`image-YYYYMMDD-HHMMSS.png`, or the dropped file's own name, `-2`, `-3`... on a clash), relative link with percent-encoded segments (`My%20Doc.assets/a%20b.png`). Rust `images/mod.rs`: `image_save` (raw request body = the bytes, headers carry the document path), `image_import` (path or URL), `image_fetch_remote`, `asset_allow`, `pick_image_file`. File type is sniffed from the bytes (PNG, JPEG, GIF, WebP, SVG, BMP, TIFF, AVIF); 50 MiB cap; an unsaved draft gets "Save the document first". Formatted view: Milkdown's upload plugin with **our uploader** (the default one embeds base64): shows "Upload in progress..." at the drop position, inserts an `image-block`. Source view: CodeMirror paste / drop handlers insert `![](link)`. Files dragged from Finder arrive as paths through Tauri's drag-drop event (the webview never sees them): `App.tsx` routes image paths to `importDroppedPaths` (inserted at the caret, not at the pointer), everything else opens as before. Crepe's image block "Upload" button uses the same saver.
- **Display of local images**: Tauri asset protocol (`protocol-asset` feature, `assetProtocol {enable, scope: []}` in `tauri.conf.json`). The scope starts empty; `asset_allow` adds the open folder and the document's folder at run time (recursive, except the home folder and `/`, which are added non-recursively). Verified: an image inside renders, a file in the parent folder, `/etc/hosts` and a `..` path are refused (`s-scope.log`). **CSP unchanged**: `img-src` already had exactly `asset:` and `http://asset.localhost` (Review fixes M1/M2); there is no remote `img-src`. Crepe's `proxyDomURL` (`images/proxy.ts`) maps a link to what is shown, the document keeps the link as written.
- **Remote images**: never loaded by the main webview. They show a placeholder picture ("Remote image · host"), and a bar above the page (`RemoteImagesBanner`) offers "Load images from <host>" per document, per session (`images/store.ts`). Allowing rebuilds the Formatted editor (image views resolve a link once); the image then comes from Rust (`image_fetch_remote`: system `curl`, http/https only, 3 redirects, 25 s, 10 MiB read cap, the bytes must sniff as an image, `localhost` / private / link-local / numeric hosts refused by name) as a `data:` URL. Verified with a real image (800x600) from the web.
- **Mod-K** (native Edit > Insert Image..., `insert_image` command): dialog with path / address, "Choose...", alt text. A local file is copied into the image folder (pref `image_insert_mode` `copy` default, `link` links files already inside the document's folder); a relative path is inserted as a link; an address stays a remote link. Errors (not an image) are shown in the dialog. Settings > Editor has the new prefs (image folder, copy/link, inline maths, pasted front matter).
- **Export**: relative links are resolved through `--resource-path` (already there); PDF now needs `--pdf-engine-opt=--root=/` (pandoc copies pictures to a temp folder and typst resolves absolute paths against its root: without it every PDF with a picture failed). Verified: local + remote images in .pdf, .html, .docx.

### 2. Mermaid + KaTeX

- **KaTeX**: Crepe's LaTeX feature switched on (display `$$...$$` as a block with rendered preview, inline `$...$` with Crepe's pandoc-style guard so "$5 and $10" stays text). `katex.min.css` + fonts are bundled (CSP `font-src 'self' data:` is enough). Pref `inline_math` (default on): `features/math/inlineMath.ts` turns single-dollar spans back into text when off (checked at every parse: applies to the next load). `fidelity.ts` now parses with `remark-math` too, so a `$$` block with blank lines is one block.
- **Mermaid** (`features/diagrams/mermaid.ts`): ```` ```mermaid ```` fences get a drawing instead of a code preview. Lazy `import("mermaid")` (own chunk), one render at a time, results cached; theme follows light / dark (a theme change rebuilds the editor of documents that contain a diagram); `securityLevel: strict`, plain SVG labels (no `foreignObject`, so the drawing can be rasterised); syntax errors are shown inline with the message ("Diagram error ... Click to edit the source"). Loaded diagrams and formulas show only the rendering; **click it to edit the source** (the source stays open while it has focus, so a block that is being typed never vanishes). The fence text is never touched: it is the code block's text (edits inside a fence or a formula change exactly that line; tests).
- **Round trip**: untouched blocks keep their bytes (fidelity merge); the corpus has maths, a Mermaid fence, images.
- **Export**: `export/diagrams.ts` renders each Mermaid fence in the webview (light theme) -> SVG -> canvas -> PNG (2x), the export request carries them as `images` (staged by bare file name in the temp dir, searched first by pandoc) and the fence becomes `![Diagram n](amark-diagram-n.png)`. A diagram that does not render stays a code block and is reported as a warning. **PDF, HTML and DOCX all verified** (`out/showcase.pdf` page 2 shows the flowchart, the formula and the left-over broken diagram as code; the docx holds the 3 pictures and OMML maths). Math: pandoc native (docx OMML, typst); HTML uses `--math-method=mathml` (self-contained). Also `-raw_attribute` on the input so a document cannot smuggle raw typst / OpenXML into an export.

### 3. Focus and typewriter modes

- **F8** focus mode, **F9** typewriter mode (native View-menu check items "Focus Mode" / "Typewriter Mode", check marks kept in step through `set_menu_checked`), **Mod-D / Mod-T** as alternates in the Formatted view (Source keeps Mod-D = select next occurrence, Mod-T = typewriter). Prefs `focus_mode`, `typewriter_mode` persist. Formatted (`writing/pmWriting.ts`): node decorations dim every text block / atom the selection does not touch, descending into lists and quotes; typewriter keeps the caret line vertically centred while typing or moving (extra top / bottom padding so the first and last lines can reach the middle). Source (`writing/cmWriting.ts`): lines outside the current paragraph dim; typewriter scrolls the caret line to the centre.

### 4. Front matter

- Formatted view shows a **collapsible front matter panel** above the page (`frontmatter/FrontMatterPanel.tsx`; closed by default, pref `front_matter_open`; summary line = title). It edits the YAML as text; validity is checked with the `yaml` package and shown ("Valid YAML" / "Line 3: ..."), the text is always kept. The edit goes to the document text; the editor adopts a front-matter-only change without reloading the page (`FormattedSync.adoptFront`), so undo history and the caret survive. Delimiters, `...` terminators, CRLF and a BOM are preserved (`frontmatter/yaml.ts`, tests).
- **Pasting text that begins with front matter**: pref `paste_front_matter_mode` `ask` (default) / `keep` / `strip`. `ask` opens a dialog (Cancel / Keep it / Paste without it, with "Remember my choice"). Formatted view uses a DOM `paste` handler (Milkdown's clipboard plugin answers `handlePaste` first), Source a CodeMirror handler.

### 5. Quit dialog: it did not appear, now it does

- The Review-fixes M3 dialog worked when called (`confirmFlushed`: all three buttons verified), but **the real Quit never reached it**: the predefined macOS Quit menu item runs `NSApp terminate:`, which ends the process in tao without `ExitRequested`; with a failing save the app quit silently and the unsaved text was lost (reproduced: read-only folder, edit, Quit). Fix: a custom "Quit AMark" item (Cmd-Q, `window.rs`) -> `runCommand("quit")` -> `app/quit.ts::requestQuit` (ack, flush, dialog, quit). Any unexpected error now keeps the app open instead of quitting. "Quit anyway" / "Save a copy" is remembered for 15 s so closing the last window does not ask twice.
- Verified in the real app (read-only folder so autosave fails, `System Events` clicks): Quit menu item -> sheet with **Keep editing / Save a copy... / Quit anyway** within 1 s; Keep editing: the app stays; Quit anyway: exits; Save a copy...: native save panel, Cancel returns to the dialog, Save writes the unsaved text (`q.log`, `qopen3/q.md`). Tests: `app/quit.test.ts`.
- **Not interceptable**: Dock "Quit", logout / shutdown and an Apple-event quit end the process through `terminate:` the same way (tao has no `applicationShouldTerminate`); only the 500 ms autosave protects those.

### 6. MCP

- New tool **`insert_image`** (`source` = local file or http(s) address, `alt`, `path`, `position`, `line`): copies / downloads into the document's image folder and inserts the relative link; keeps a blank line around it for `after_line`; handler `bridge/imageHandlers.ts`. New policy **`Source`** (`mcp/registry.rs`, `mcp/policy.rs`, `agent/manager.rs`): a local file runs without asking (only image files are ever copied), a web address asks (card), enforced server-side like `Nav`; never in `--allowedTools`. Verified over HTTP: local file inserted, URL refused for a caller without a chat session, a non-image refused with the reason.
- `read_document` / `edit_document` descriptions now say that front matter, comment markers, image links, Mermaid fences and maths are plain Markdown and how to treat them.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (345 tests; new: regression corpus + edge whitespace + maths / diagram source, image paste in the Formatted editor (mocked save), image links, mermaid fence finder, front matter text / panel / paste modes / paste in the editor, writing modes (helpers + focus decorations), `insert_image` handler, quit flow), `cargo clippy --all-targets -- -D warnings` and `--release --lib`, `cargo test` (159 + 5; new: image sniffing, folder templates, links, unique names, host rules, export arguments, staged pictures, `insert_image` policy), `pnpm tauri build --debug --no-bundle`.
- Real app (debug build copied to `bin/amark-m4a`, `AMARK_MULTI_INSTANCE=1`, separate HOME, `AMARK_EVAL` / `AMARK_SNAPSHOT`, `AMARK_PANDOC` / `AMARK_TYPST`; scripts and logs in the scratchpad `m4a/`): `# Title` documents (with and without front matter) untouched after open + autosave and after a stray leading space, a real edit changes exactly one line (`s-bug.log`); paste a PNG blob into Formatted and Source -> file on disk, relative link, rendered (`f1.log`: named and generic names, dialog with a local file and a URL, a non-image refused); remote placeholder then "Load images from ..." (`s-allowed.png`, `f1.log`); Mermaid flowchart + KaTeX + a broken diagram in light and dark (`s-light-2.png`, `s-dark-1.png`, `s-dark-2.png`); front matter panel and invalid YAML (`s-fm-invalid.png`); paste prompt (`s-paste-prompt.png`); Mod-K dialog (`s-dialog.png`); focus + typewriter in Formatted (`s-focus2.png`, caret line centred to the pixel) and focus in Source (`s-source-focus.png`); Settings > Editor (`s-settings.png`); menu items drive the prefs and the check marks follow (`xm.log`); asset scope (`s-scope.log`); export to PDF / HTML / DOCX with a Mermaid diagram, a local and a remote picture and maths (`out/`, `out/pdf-p1.png`, `out/pdf-p2.png`); quit dialog and its three buttons (`q.log`); MCP `insert_image` (`mcp.py`).

### Limitations / notes

- **Keyboard**: real key chords (F8 / F9 / Cmd-K / Cmd-D / Cmd-T / Cmd-Q) could not be typed from here; the menu items were clicked through `System Events`, the editor key handlers are covered by tests. The Source typewriter mode was not looked at in the app (helpers are unit-tested). A screenshot of a window the OS considers occluded has `document.hidden = true`: IntersectionObserver / requestAnimationFrame stop, so the scripts patched them (lazily mounted code blocks otherwise never mount).
- Stray keystrokes from other processes hit AMark whenever it is the front window (see section 0). Evidence runs swallow trusted keyboard events; a real user is not affected.
- Dropping files from Finder inserts at the caret, not at the drop point (Tauri reports no DOM drop). A pasted image needs a saved document. Pasting "Copy Image" from a web page (HTML + image) keeps the remote link (it asks for the host), it does not upload.
- Remote fetch uses the system `curl` and host-name rules; a DNS name that resolves to a private address is not detected. Allowing a host rebuilds the Formatted editor (its undo history restarts). A theme change does the same for documents with diagrams.
- Mermaid labels are SVG text (no HTML labels), so a few diagram types look slightly different from mermaid.live. Dark-mode diagrams use mermaid's `dark` theme. The error text of a failed diagram is shown as mermaid words it.
- Review decorations of a front matter edit appear at the top of the page (the review aligns the whole file, the front matter is outside the rendered text); the drawer list is exact.
- A line that is edited keeps the editor's serialisation of that line: `$$b$$` written inline becomes `$b$` when its paragraph is edited (other paragraphs keep their bytes).
- `inline_math` takes effect when a document is next loaded.  Mod-Shift-I (alternate Mod-K) is not bound.
- `window.__amark` also exposes `exportDoc`, `handlers`, `useImages` and `confirmFlushed` for scripted checks.

## UI polish

Styling/layout pass (own CSS and assets). No behaviour, data flow or Rust logic changed (only the traffic-light y position in `window.rs`, 19 -> 20, to centre it in the 36 px header row).

- **Token layer** (`src/index.css`): CSS variables for light/dark chrome (`--titlebar`, `--sidebar`, `--panel`, `--card`, `--bg`, lines, text), accent (`--accent` for text, `--accent-solid` + `--accent-fg` for filled buttons; Tailwind `bg-primary` / `text-primary-fg`), geometry (`--bar-h` 36, `--toolbar-h` 40, `--control` 28, `--row` 28, radii 4/6/8, `--measure` 46rem), type sizes, review colours per origin (`--rv-*`: incoming green, in-app blue, agent violet, mixed amber, deletion orange-red; tint + 1.5 px strip, text colour is never changed), comment colours (orange light / indigo dark), find, and syntax colours (`--syn-*`, used by the Source view highlight). Text pairs are chosen for AA. System font stack (`system-ui`, SF), no Segoe.
- **Chrome**: every header row (tab strip, sidebar head, drawer tabs, browser address row, chat head) is the same `.bar` (36 px, title-bar colour, 1 px bottom edge), so the window reads as one strip. Icon buttons 28 px / 4 px radius, pressed = solid accent. Tabs 13 px, plain text, active tab on the editor colour. Toolbar 40 px with grouped buttons and 1 px separators. Sidebar rows 28 px (30 px pitch), segmented Files/Search/Outline.
- **Editor**: 46rem column, 32 px side padding, 16/24 body, bold headings 32/24/20, 28 px list pitch, 1 px-grid table with a header tint, block quote bar, code blocks on a darker panel with an always-visible language label, inline code chip. Source view: 13/19.5 mono, spec syntax colours.
- **Comments**: cards with a 4 px left accent (orange light / indigo dark), 6 px radius, rail separated by a 1 px line. Review badges in the drawer use the same origin tokens.
- **Accessibility**: global `:focus-visible` ring (editors excluded: they draw a caret), tabs are keyboard-focusable (Enter/Space activates), filled buttons all use the AA accent pair.
- **Narrow windows**: the editor column is a CSS container; below 600 px the comment rail folds away (anchors stay highlighted) and side padding tightens, because with sidebar + drawer open at 900 px wide the rail left a one-character text column (this was already broken before). The toolbar keeps the drawer toggle visible and hides the "Saved" text below 600 px.
- **Verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (348), debug `tauri build --debug --no-bundle`. Real app screenshots light/dark at 1440x900 (and 900x640) in the scratchpad `polish/before-*.png` / `after-*.png` (formatted, bottom with comment, Source, sidebar tabs, drawer Versions/Review, Settings, chat, browser, browser + chat). The window captures with the browser panel use `screencapture -l <window id>` (main-webview snapshots time out while the native browser view is visible).
- **Not matched / noted**: tabs are not in one full-width title bar (they sit in the editor column's header row, beside the traffic lights when the sidebar is hidden; each panel has its own 36 px head); no heading dropdown / insert menu in the toolbar (no such features); comment card text is 13/20 not 16/24 because the rail is 284 px not ~430 px; the tree rows are not keyboard-focusable (needs behaviour change).
- **Found, not fixed (behaviour)**: in the Formatted view, review decorations that come after a comment marker in the file land at the wrong position (a deletion that sits after `<!--amark ...-->` in a paragraph is drawn inside an earlier table cell); the drawer list and Source view are correct.

## Review fixes (M4)

Evidence (real app, debug build copied to `amark-fixes3`, `AMARK_MULTI_INSTANCE=1`, separate `HOME`, `AMARK_EVAL`/`AMARK_SNAPSHOT`) is in the scratchpad `fixes3/`: `git-trust-evidence.log` + `untrusted.png`, `images-export-evidence.log`, `eval1.js`, `eval2.js`, `export/` (html/docx/pdf outputs), `repo-evil/`, `ws/`.

- **Git runs repository-configured programs (1).** Two layers (`src-tauri/src/git/mod.rs`):
  - *Trust gate*: `git_repo_settings.trusted` (column added by `ensure_schema`, default 0). Until the user trusts a repository root the only git process that runs is `rev-parse --show-toplevel`; `git_repo` returns `{root, trusted:false}`, and `git_status` / `git_log` / `git_show` / `git_refs` / `git_repo_settings_*` refuse ("not been trusted ... the agent cannot do that"), so the MCP git tools (which call these commands) fail with that message. Trust is granted only by the `git_trust` command, which the Files sidebar banner ("Enable git features for <repo>? Git may run programs configured in this repository." Trust / Not now; "Not now" lasts for the session) calls. There is no MCP tool for it. Verified with a repo whose `.gitattributes` + `filter.evil.clean` touch a marker file (plain `git status` creates it): after opening the folder, the banner showed, `git_status`/`git_log` (IPC and MCP handlers) were refused and the marker did not appear; Trust then enabled branch/status.
  - *Hardening* for trusted repositories (every call): `--no-optional-locks`, `-c core.fsmonitor=false core.hooksPath=/dev/null core.pager=cat core.sshCommand=false core.askPass= diff.external= credential.helper= protocol.allow=never`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_ASKPASS`/`SSH_ASKPASS=/usr/bin/false`, `--no-ext-diff --no-textconv` on log/show/diff. No network commands exist in the module.
  - **Residual risk (documented, not removable)**: in a repository the user *trusted*, `git status` may still run a configured clean/smudge filter (`filter.<name>.clean`) or `core.attributesFile`-driven programs when the index needs refreshing, and `includeIf` config is read. Trust therefore means "I trust this repository's config", exactly like opening a project in an IDE. Only the user's own click grants it.
- **Remote-image SSRF (2).** `src-tauri/src/images/remote.rs` replaces `curl` with `reqwest` (rustls, no system proxy): the host must be one the user approved for the document (the frontend passes the document's approved hosts), is resolved in Rust and *every* address must be public (`is_public_ip`: not unspecified/loopback/private/link-local/CGNAT/multicast/reserved/benchmarking/doc ranges, IPv4-mapped/compatible, NAT64, Teredo, ULA, site-local; 6to4 judged by its embedded address); the connection is pinned to the validated addresses (`resolve_to_addrs`); redirects are manual (max 3), each hop rechecked (http/https only, no userinfo, host approved, addresses public); connect 5 s, total 15 s, 10 MB cap enforced while streaming; content type must be `image/*` (or octet-stream) and the bytes must sniff as an image. Unit tests: the classifier, content types, a local server for happy path / oversize / wrong type / fake PNG / 404 / redirect limit / redirect to an unapproved host, and loopback refusal. Real app: `localtest.me`, `127.0.0.1`, `127.0.0.1.nip.io` (all -> 127.0.0.1) refused, an unapproved host refused, and the local HTTP server saw no request. `image_import` approves exactly the URL's own host. Note: a CDN that redirects to another host fails with a message naming the host (the user approves per host).
- **Export bypassed image controls / raw HTML (3).** `src-tauri/src/export/stage.rs` runs before pandoc: Markdown images (inline, reference style), `<img>` tags (pulldown-cmark, code is left alone) are resolved; local files must canonicalise inside the document's folder or the open folder and sniff as images, remote ones must be on an approved host and are fetched through the item-2 fetcher; permitted images are copied into a per-export staging folder and the reference rewritten, everything else becomes its alt text and is returned as `skipped` (also appended to `warnings` as "image left out: ..."). Pandoc runs with `--resource-path=<staging>` and cwd = staging, reader `markdown-smart-raw_attribute-raw_html+...`. PDF: pandoc writes typst source (relative image names) into the staging folder and AMark runs `typst compile --root <staging>` itself (pandoc's own typst call needs the absolute `--root=/`, which the spec rules out). `TMPDIR` for pandoc is inside the staging folder. Without `raw_html` pandoc no longer parses comments, so the AMark markers are replaced before pandoc by alphanumeric tokens (`amark<nonce>m<hex>x`) and `lua/amark_markers.lua` turns them back (tokens in code spans/blocks are restored as text; a paragraph holding only markers becomes RawBlocks again), so comments / tracked changes behave as before (docx end-to-end test unchanged and passing). The export dialog lists skipped images; the MCP result has `skipped_resources`. Real app: html/docx/pdf of a document with `pics/a.png`, `../outside/b.png`, `/etc/hosts` and a `localtest.me` image embedded exactly one image and reported the other three.
  - Limit (superseded in the final round: raw HTML is kept and sanitised for HTML export, dropped for docx/PDF): raw HTML in a document is now shown as literal text in every format (`<br>`, `<details>`, `<p align>` wrappers around `<img>` print their tags); only `<img>` is converted.
- **Asset scope outlived the workspace (4).** The asset protocol is off (`protocol-asset` feature and config removed, `asset_allow` command and the frontend memo are gone). Local images are served by the `amark-img://` URI scheme (`images/serve.rs`): the frontend replaces the allowed set (`image_scope_set`: open folder + folders of the open documents) whenever the folder or the open documents change (`syncImageScope`, started in `App.tsx`, awaited by the proxy before a URL is used); each request is canonicalised (symlinks resolved), must be inside the current set (a folder that is `/` or the home folder only covers its direct files), a regular file <= 50 MiB and must sniff as an image. CSP `img-src` now has `amark-img: http://amark-img.localhost` instead of `asset:`; the browser panel refuses `amark-img` URLs like the other app schemes. Real app: images rendered via `amark-img://`; a direct request outside the scope and `/etc/hosts` failed; after closing the document and the folder the same URL failed and it worked again after reopening the folder.
- **Image save followed a symlinked assets folder (5).** `safe_assets_dir`: the document folder is canonicalised, each component below it is checked with `symlink_metadata` (a symlink or non-directory is refused, missing ones are created one by one), the result must be inside the canonical document folder; files are created `O_EXCL | O_NOFOLLOW`. Tests: symlinked assets folder, symlink in a nested template, dangling/planted file symlink, symlinked document folder still works.
- **Body edit reverted a newer front matter edit (6).** `FormattedSync` only remembers the front matter of the states on either side of a document *replacement* (`load`), restores it only when the editor reports a history (undo/redo) transaction (new `historyTag` ProseMirror plugin reads the `history$` meta), and `adoptFront` (hand-edited front matter) clears the remembered states. The reviewer's repro (front edit, then typing the body back to an earlier text) is a test; so are undo-of-replacement, replacement + front edit + undo, and non-history steps.
- **Quit "Save a copy" missed newer edits (7).** `confirmFlushed` keeps what the person decided per document *as the exact text* (`approved` map and the 15 s cache); after every choice it flushes again and compares; changed text is asked about again, and a cached "Quit anyway" never covers different text. Copies record the text that was written.
- **Branch vs tag ambiguity (8).** `RefInfo.full_name`; the picker passes `refs/heads/x` / `refs/tags/x` and stores the full name as `base_branch`; short names are display only (`shortRef`: `tag v1`). Existing short values are migrated to `refs/heads/<name>` when that branch exists (on read, persisted). `guess_base_branch` returns `refs/heads/main|master|develop`. A same-named tag and branch resolve to different commits (test). Free-form revs typed by the user/agent still use git's own rules; `refs/tags/x` works there.
- **Cancelled `set_baseline_to_git_ref` still mutated (9).** The handler passes its `HandlerCtx` down; `setBaselineToGitRef` checks before the git call, after it, and right before `setBaseline` (test: cancel while git runs -> `setBaseline` never called). A lossy blob is also refused as a baseline.
- **Renamed files (10).** `git show` falls back to the `--follow` history on the Rust side: when `rev:<current path>` does not exist, the newest history entry that is an ancestor of `rev` gives the historical path. CLI `show git:<rev>`, `diff` and the MCP tools no longer need the caller to know it (test: `HEAD~1` of a renamed file).
- **Quoted paths / lossy UTF-8 (11).** `git log` is parsed from `-z` output as bytes (NUL-terminated paths; test with a quote and non-ASCII in the name; status and name-status were already `-z`). `ShownFile.lossy`: a blob that is not valid UTF-8 cannot be restored (button disabled) or used as a baseline; viewing / CLI diff show it with replacement characters and a warning.
- **Serialiser dropped intentional edge whitespace (12).** The serialiser still drops stray edge blanks, but `mergeBlockText` (fidelity.ts) puts the author's own edge reference (`&#32;`, `&#x20;`, `&nbsp;`, `&#160;`, `&#xa0;`) back when that source line is edited and the edit lost it: `# &#32;Title` -> `# &#32;Titles` (unit tests + the real Formatted editor harness).
- **`joinFront` stripped YAML trailing newlines (13).** The textarea text is kept exactly; exactly one line break is put back before the closing delimiter (test: final `|+` scalar, LF and CRLF).
- **CLI endpoint / install races (14).** The endpoint file is written through a random exclusive temp file (`O_EXCL | O_NOFOLLOW`, 0600) renamed into place (a planted symlink at the old predictable name or at the destination is never followed); shutdown removes it only when both pid and token still match (the read-compare-unlink window is accepted). The installer creates the link exclusively (`symlink(2)` fails on any existing name) and replaces an existing link by renaming a new one over it, but only when the existing link canonicalises to one of AMark's own binaries; a dangling link, or a link to some other `amark-cli`, is refused with a message (remove it by hand).
- **CLI `--` (15).** `--help` / `-h` and `--json` go through the same `parse_opts` table as the commands (`flag_spec`), so they are ignored after `--` and never taken from a value flag's value (`amark open -- --json` opens a file called `--json`).

### Verified

`pnpm typecheck`, `pnpm lint`, `pnpm test` (359), `cargo clippy --all-targets -- -D warnings`, `cargo test` (178 + 7; pandoc/typst via `AMARK_PANDOC`/`AMARK_TYPST`, the export tests skip without them), `pnpm tauri build --debug --no-bundle`: pass. Real-app checks as above (untrusted git, SSRF, export, `amark-img` scope).

### Not verified / notes

- The quit dialog was not clicked in the real app (a native modal); the re-check loop is covered by `quit.test.ts` (text typed during "Save a copy" / "Quit anyway" is asked about again).
- After Trust the clean filter did not fire in the real run because an earlier plain `git status` had already refreshed the index; the gate (marker absent before Trust) is what was verified. The test `untrusted_repo_spawns_no_filter` covers the same with a dirty index.
- Front matter undo (item 6) is covered in jsdom (sync unit tests and the history tagging plugin compiles in the real app); a real Cmd-Z after a restore was not clicked.
- Items 4 and 5 changed the CSP and Tauri config: `protocol-asset` is gone, so any future code must not use `convertFileSrc(..)` without the `amark-img` scheme.
- The source-view line-number gutter looked misaligned in `untrusted.png`; that is the concurrent styling pass, not touched here.

## Final round (review decorations, comment rail, raw HTML export, release build)

- **Review decorations after comment markers (Formatted view).** Reproduced with the real Milkdown pipeline in `review/formattedPlugin.test.ts` (comment marker + table + pending deletion/insertion, in a paragraph, heading, list item, table cell, next to a link, next to entities). Root cause: a deletion widget was anchored to the first rendered character at or after the deletion's source offset; when the deleted sentence closed a paragraph that sits directly before a table, that character is the first table header cell, so the widget was drawn inside "Notes". Fix in `review/align.ts`: `posWidget` anchors the widget to the end of the previous block when the next mapped character comes only after a line break (insert highlights are unchanged). The aligner also no longer lets a character that is absent from the source (an entity such as `&copy;`) jump to a distant copy of itself: past an 8-character gap the following characters must continue the match. Tests in `formattedPlugin.test.ts` and `align.test.ts`.
- **Comment rail.** `comments/CommentGutter.tsx::commentMode` decides the layout: `rail` (284 px column) only for a Formatted view that has at least one thread (or an open composer), has cards on (Mod-Shift-C) and a pane at least `NARROW_PANE` = 760 px wide (measured on the editor host with a ResizeObserver); otherwise `popover` (the clicked anchor's card, or the composer, floating at the anchor with a close button, Escape / outside click closes) or `none`. Source view never gets a column (markers are inline); its composer opens as a popover. Anchor clicks focus the thread and open the popover (`popover` map in `comments/store.ts`, `focusComment` sets it too, so Ctrl-Cmd-arrows also open it in narrow panes). The old `@container (max-width: 600px)` rule that hid the rail is gone. Test: `comments/commentMode.test.ts`.
- **Raw HTML in export.** `raw_html` is back on for every format (`-raw_attribute` stays). Checked with pandoc 3.14: the docx and typst writers drop raw HTML blocks and inline tags (text content stays, `#set ...` is escaped in typst, ``{=openxml}`` / ``{=typst}`` blocks are plain code). HTML export: the finished page goes through `export/sanitize.rs` (`ammonia`): head kept (pandoc's own), body cleaned; formatting tags, `align`/`valign`/`width`/`height`, `class`, `id`, MathML, task-list checkboxes (forced disabled) survive; `script`/`style`/`iframe`/`object`/`embed`/`form`/`button`... are removed with their content, event handlers and `style` values containing `url(`/`@import`/`expression`/`position`/escapes are dropped, `img` needs a `data:image/...` URI or a plain relative staged file name, links only `http(s)`/`mailto`/`tel`/relative. The Lua filter also deletes front-matter keys that could inject markup or make pandoc read files (`header-includes`, `css`, `include-*`, `reference-doc`, ...). Marker tokenisation (`stage::tokenize_markers`) is unchanged; the comment notes and `<ins>`/`<del>` rendering is asserted in `raw_html_is_sanitised_for_html_and_dropped_for_docx_and_pdf`. Limit: a `<p align>` wrapper around an image is kept as a wrapper; SVG elements are removed from the HTML export.
- **Release build.** `pnpm tauri build` (unsigned). The bundle contains `Contents/MacOS/amark` and `Contents/MacOS/amark-cli`. Launched from a copy in `/tmp` with a scratch `HOME`: no console errors in the log.
- **Verification notes.** The macOS session locked during the evidence run: a locked screen makes WKWebView report `document.hidden = true`, which stops ResizeObserver / timers until a snapshot forces a frame, so a few later screenshots show a stale frame. The good ones are in the scratchpad `final/`.

## M5a Agent edit policy: modes + audit (done)

Spec: `docs/PLAN.md` "M5 Agent edit policy". M5a = policy module, mode UI, audit mode end to end. Proposals, the approval store, MCP restrictions and the hooks (`amark init` / `check` / `hook pre-tool`) are M5b.

### What works

- **Policy module** `src-tauri/src/policy/mod.rs` (std + `globset` + `toml_edit`; no Tauri types, no DB, no processes; `pub mod policy` in `lib.rs`, so `amark-cli` / M5b can call it). API: `resolve_mode(path) -> ModeInfo` (reads the file's front matter from disk), `resolve_with(path, frontmatter: Option<Mode>)` (the editor passes its unsaved text), `resolve_in(file, root, &LoadedPolicy, fm)` (a folder scan loads the policy once), `load_policy(root)`, `find_root(path) -> (root, in_git)`, `frontmatter_mode(text)`, `edit_policy_text(existing, rel, mode)` (pure text edit), `set_mode(path, mode, fallback_root) -> SetOutcome {policy_file, root, content}`, `Policy::parse/lookup`, `DEFAULT_PROTECTED`, `POLICY_FILE`. `ModeInfo {mode, requested, source: policy|frontmatter|default|fallback, rule, root, rel, in_git, policy_error, policy_file, frontmatter, note}`; `mode` is the effective one, `requested` what the policy asked (they differ for `audit` outside git).
  - Root = nearest ancestor with `.git` (file or folder; no `git` process is run), else the nearest ancestor with an `.amark/` folder. Keys are root-relative globs (`*` stays inside a directory, `**` crosses; `./` stripped; absolute or `..` keys are errors). Exact path beats any glob; among globs the longest pattern wins (ties: the earlier entry); unmatched = `direct`. A file that is not valid TOML, an entry that is not one of the four modes, or an unreadable file is *broken*: `DEFAULT_PROTECTED` (`CLAUDE.md`, `**/CLAUDE.md`, `AGENTS.md`, `.amark/policy.toml`, `.claude/settings.json`) becomes `propose`, everything else `direct`, and every file of the project carries `policy_error`. Front matter `amark: { agent: <mode> }` (block or flow style, tiny hand parser) only counts when stricter (direct < audit < propose < comment); a looser one is ignored with a `note`. `audit` without a `.git` is `direct` (with a `note`).
  - `set_mode` writes the exact root-relative key with `toml_edit` (other entries, order and comments kept; an updated entry keeps its trailing comment). If the other rules already give the chosen mode the exact entry is removed instead (so choosing `direct` where nothing matches leaves no entry). Creates `.amark/` when needed; a broken policy file is *not* rewritten ("Fix it first; nothing was changed"). With no root the open folder (`fallback_root`) becomes the root if it contains the file, else the file's folder. Atomic write.
  - Commands (`policy/commands.rs`): `policy_mode(path, head?)`, `policy_set_mode(path, mode, fallbackRoot?, head?)`.
- **Mode UI**: toolbar button (`features/policy/AgentModeMenu.tsx`): quiet grey text `direct` (with "Agent:" in wide panes), highlighted `Agent: audit|propose|comment` otherwise; click opens the "Agent mode" menu (four options with one-line explanations, a check on the requested one, which rule or front matter decided, the note, the policy error). Choosing writes `.amark/policy.toml`. `PolicyBanner.tsx`: a dismissible, non-blocking banner above the editor when the policy file is broken (says what is wrong and what applies meanwhile). State in `features/policy/store.ts` (`usePolicy`: mode per open path, audit counts); `start.ts` looks modes up when a document opens, when its front matter or path changes (debounced) and on window focus.
- **MCP**: `get_ui_state` has `mode` on every tab and on `active_document`; `read_document` puts `mode: <mode>` in its header line; `list_changes` has `mode`, and for an audit file `audit {reviewed, head, commits[{hash, short, author, coauthors, subject, date}]}` plus `commits` (full hashes, oldest first) and `uncommitted` on every change; the tool description says so. `amark review <file>` (CLI and `amark mcp`) goes through the same handler: it prints `Mode: audit`, the baseline `audit <short>`, the commits since the last review and `by <hashes>` on each change; `--json` carries `mode` and `audit`. Nothing about MCP restrictions or proposals (M5b).
- **Audit mode** (`src-tauri/src/audit/mod.rs`, `src/features/review/audit.ts`, `auditService.ts`, `service.ts::track`):
  - **Reviewed pointer**: table `audit_reviewed(path PK canonical, repo_root, reviewed, updated_at)`, created by `audit::ensure_schema` from `db::init` (same `CREATE TABLE IF NOT EXISTS` approach as `review` and `git`, no numbered migration). A file seen for the first time (opening it, or the sidebar scan) gets the pointer set to `HEAD`, so nothing old floods the review. A pointer whose commit no longer exists (rewritten history, gc) is reset to `HEAD` and the user is told.
  - **Baseline** = the file at the reviewed commit (the historical name is resolved through `git::show`; a file that did not exist there has an empty baseline). Changes accepted one by one are kept in the stored baseline (`working_baselines`, `origin_kind = "audit"`, `origin_ref = pointer`) for as long as the pointer is the same.
  - **Attribution** (blame-like replay, pure TS): Rust returns the commits `reviewed..HEAD` that touched the file (`git log --follow`, oldest first) with the file's text after each (`audit_state`; the newest 60, older ones folded into one `earlier` entry; list capped at 400). `replayLanes` feeds them through the existing lane machinery with commit lanes (`c:<hash>`, and `uncommitted` for the working tree), so every pending change, including pure deletions (tombstones), knows which commits wrote it (`Change.attribution {commits, uncommitted}`). The `Lane` type got the commit lanes; for the old origin labels both count as `incoming`. In-app typing stays `app`; after a refresh, saved-but-uncommitted text is `uncommitted`. In-app / incoming / agent behaviour of the other modes is untouched.
  - **Review tab** for an audit file: `audit` chip, "Comparing with the last reviewed commit <short>", "N new commits since you last reviewed · authors", per-change cards with `short hash`, author (`Ann, with Claude` from `Co-Authored-By` trailers) and subject (or "Uncommitted (in the working tree only)"), **Accept** per change / **Accept all**, **Reject** per change / **Reject all** with an optional reason field, **Mark reviewed up to HEAD**. Set baseline / Compare with git are hidden (the baseline is the reviewed commit).
  - **Accept**: folds the change into the baseline; when none is left the pointer moves to `HEAD`. Accept all always moves it. **Mark reviewed up to HEAD**: pointer = HEAD, baseline = the file at HEAD; edits that exist only in the working tree stay pending as uncommitted.
  - **Reject** (`audit_reject_commit`, `rejectAudit`): when the file on disk is byte for byte `HEAD`'s blob, nothing of it is staged and there are no unsaved edits, AMark writes the reverted text and runs `git commit --only -m "Rejected in AMark: <reason>" -- <file>` (one line, reason capped at 200 characters; plain `Rejected in AMark` without one) through the hardened git invocation and the trust gate (hooks are neutralised by `core.hooksPath=/dev/null`, so no hook runs). Other staged work and untracked files are not part of the commit. A failed commit puts the file back. In every other case (uncommitted edits, unsaved text, staged changes, untracked file, non-UTF-8, commit error such as a missing git identity) it falls back to the ordinary uncommitted revert in the editor and the notice says why.
  - **Live**: `auditService.startAudit()` refreshes on window focus, on file-changed events, shortly after our own saves and with a cheap `rev-parse HEAD` poll every 4 s while the window has focus (a commit made in a terminal moves the attribution). Switching a file to audit in the menu starts the audit review (pointer to HEAD); switching away keeps the baseline and turns commit lanes into `incoming`.
  - **Not trusted**: audit needs git; for an untrusted repository the Review tab says so with a "Trust this repository" button (same `git_trust` as the sidebar), and the file keeps its normal review meanwhile. An empty repository has nothing to review (normal review).
  - **Sidebar badge**: `audit_summary(folder)` finds the audit files under the open folder (policy + front matter), starts new ones at `HEAD`, and counts `git log --name-only reviewed..HEAD` once per distinct pointer; the file tree shows "N new commits since reviewed" under the name. Recomputed on folder open, window focus, file events, saves, mode changes and after a rejection.
- Small additive edits outside the new folders: `lib.rs` (modules, commands), `db/mod.rs` (`audit::ensure_schema`), `git/mod.rs` (`set_trusted` is `pub(crate)`), `Cargo.toml` (`toml_edit`, `globset`), `review/{lanes,changes,store,service}.ts`, `Drawer.tsx`, `Toolbar.tsx`, `DocEditor.tsx`, `FileTree.tsx`, `App.tsx`, `bridge/{handlers,reviewHandlers,cliHandlers}.ts`, `amark-cli.rs` (render only), `mcp/registry.rs` (one description). Debug hooks: `window.__amarkPolicy`, `window.__amarkAudit`.

### For M5b

- **Where "the user approved" goes**: `policy/commands.rs::record_user_policy_change(db, &SetOutcome)` is called after the UI writes `.amark/policy.toml` (it is a no-op now; `SetOutcome.content` is the approved text). It is only reachable from the `policy_set_mode` command, i.e. from a click in the UI. The approval store itself is not started. `policy::set_mode` (the pure function) must stay UI-only.
- **Calling the module**: `policy::resolve_mode(Path)` for anything on disk, `resolve_with(Path, Option<Mode>)` when the text is in memory (front matter), `resolve_in` + `load_policy` for many files. `ModeInfo.mode` is the effective mode, `requested` the asked one; `source == Fallback` plus `policy_error` is the broken-policy case. `DEFAULT_PROTECTED` is the list `amark init` should write.
- **DB**: one new table, `audit_reviewed`. No migration entry was added (`IF NOT EXISTS` in `audit::ensure_schema`, like `review` / `git`). The trust flag stays in `git_repo_settings.trusted`.
- **MCP gap to close**: in M5a `accept_change` / `accept_all` / `reject_*` / `set_baseline` still work on an audit file (same as `direct`); an agent can therefore accept its own commits. The principle "approval only by a click" says these should refuse for audit too, or at least for `propose`.
- The shortcuts (Alt-Cmd-A / Alt-Cmd-X) call the plain accept / reject: Alt-Cmd-X on an audit file is the uncommitted revert, not the commit. The committed reject is the Review tab's button.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (new: `review/audit.test.ts` replay and attribution incl. deletions and multi-commit changes, `review/auditService.test.ts` track / accept / accept all / restart / mark reviewed / reject commit / fallbacks / untrusted / empty repo with mocked IPC, `policy/policy.test.ts`), `cargo clippy --all-targets -- -D warnings`, `cargo test` (new: 15 policy tests: precedence, longest glob, `*` vs `**`, bad entries, broken fallback, root resolution (git file, `.amark`, git over `.amark`), front matter stricter-only and forms, audit outside git, comment-preserving edits, removal of redundant entries, broken policy untouched, root hints; 15 audit tests on temp git repos with the same hardened helper: log/trailer parsing, pointer, first-sight = HEAD, replay since a pointer, vanished pointer, file added after the pointer and renames, 60+ commits folded, untrusted = nothing runs, reject commits only that file (staged work stays staged), refusals (dirty, staged, untracked), failed commit restores the file (index lock), no hook runs, sidebar counts, empty repo).
- Real debug app (`AMARK_EVAL`, isolated HOME, temp repo with `.amark/policy.toml` `"notat.md" = "audit"`, three commits by Ann and Bob (with `Co-Authored-By: Claude Sonnet`), one uncommitted edit), evidence in (local run, not kept in the repository): `shot1.png` (Review tab of the audit file: five changes attributed to `4f9ac50 Ann` and `da7d113 Bob, with Claude Sonnet` and one "Uncommitted"; sidebar badges "2 new commits since reviewed" / "1 new commit since reviewed"; toolbar "Agent: audit"), `run1.log`; `eval2.js` / `run2.log` / `shot2.png`: Reject of the first change with the reason "scope creep" created commit `Rejected in AMark: scope creep` touching only `notat.md`, the review listed it as a new commit, Mark reviewed moved the pointer to HEAD (0 changes), switching to Propose in the menu rewrote the policy in place (`"notat.md" = "propose"`, other entries kept) and left audit; `eval3.js` / `run3.log` / `shot3.png`: a broken policy file shows the banner and the menu's "Policy file problem" line.

### Limitations / not verified

- Attribution is a replay of whole-file texts: very large files with many commits cost one char diff per commit (the newest 60 are replayed, older ones folded into "N earlier commits"); history that is not linear (merges) is replayed in topological order, so attribution across merged branches is approximate. Renames are followed in the log, but the sidebar counts (`--name-only` without `--follow`) miss commits made under the old name.
- The reviewed pointer is per canonical path: moving a file in AMark does not carry the pointer (it restarts at HEAD). Pointers are not shared between machines.
- Reject-as-commit needs a working git identity and a signing setup that works non-interactively; otherwise it falls back (the notice shows git's message). Merge conflicts, bare repositories and worktrees were not exercised.
- Audit counts and the baseline rely on `.git` being found by walking up; `GIT_DIR` overrides and a `.git` file that points outside are not special-cased.
- Not exercised in the real app: the "Trust this repository" button in the Review tab (covered by mocked tests; the same `git_trust` command as the sidebar), `amark review` against a running app for an audit file (the handler is the one the vitest suite covers; the CLI render is plain string code, no Rust test), `⌥⌘A/X` on audit files.

## M5b Agent edit policy: proposals, approvals, hooks (done)

Spec: `docs/PLAN.md` "M5 Agent edit policy" (M5b part). Builds on the M5a policy module; the source trail (M5c) is not started.

### What works

- **Shared Rust core** (`src-tauri/src/guard/`, plus `fsutil.rs`, `policy/core.rs`): plain Rust (std, serde, regex, sha2, chrono, uuid, `crate::policy`), compiled into the app (`pub mod guard`) and, with `#[path]` includes, into `amark-cli`, so the CLI and the hook work with AMark closed and without linking Tauri (the hook answers in a few milliseconds). `policy/mod.rs` now only re-exports `policy/core.rs` (the M5a logic, unchanged) next to `commands.rs`; `fs::canonical_path` moved to `fsutil.rs` (re-exported). New dependency `sha2`; `serde_json` got `preserve_order` (so `amark init` keeps the key order of a user's `settings.json`).
- **Approval store** (`guard/store.rs`): plain JSON files in the app data folder (`~/Library/Application Support/com.atseland.amark/policy/`), written atomically with mode 0600 (folders 0700), no SQLite, so the CLI reads and writes the same state with the app closed:
  - `approvals/<sha256 of the canonical path>.json` `{path, sha256, text, recorded_at, source}`; a record whose text does not match its hash is ignored.
  - The **approved text** of a file is its record, else the file at git `HEAD` (read with `git cat-file blob`, hardened, no filters or hooks, also in a repository that is not trusted yet), else nothing. Outside git a file with no record gets its current text recorded the first time AMark applies the policy (`ensure_first_sight`: when it is opened, scanned, saved or asked for its status). Inside git a never-committed file with no record counts as *not approved* (the banner offers Approve).
  - **Who records an approval**: the banner's Approve, accepting a proposal, `amark init` (what it wrote), `record_user_policy_change` (mode menu; skipped when the policy file itself had unapproved changes) and the user saving a `propose` / `comment` file from the editor (`write_file_if_unchanged` -> `proposals::before_user_save`). The save approves only when the file was in its approved state *before* that save, so a save can not launder an outside change; in-app agent edits never reach the editor for such files (they become proposals), and `amark` has no approving command. Comment mode compares with AMark comment markers removed (`guard/markers.rs`, only when every comment is closed).
- **Proposals** (`guard/store.rs`, `proposals/mod.rs`, `bridge/proposalHandlers.ts`): `{id (p-xxxxxxxx), path, base_sha256, base_text, proposed_text, reason, sources, author, created, status pending|conflict|accepted|rejected|dismissed, decided, decision_reason, resubmit}` as `proposals/<id>.json`. MCP `propose_edit` (registry entry; same edit forms as `edit_document` plus whole `content`, which also proposes a file that does not exist yet; required `reason`, `sources` (http/https only, max 20), `resubmit`). The base of an edit is the editor's text (app) or, with unapproved text on disk, the approved text. The result tells the agent the id, that the file is unchanged, to carry on and to mention the id in its summary. The author is "AMark agent" for the in-app chat session, else the MCP client's `clientInfo.name` (the server adds it as `_author` after the schema check, so a client cannot choose it); the CLI uses `--author` (default "amark CLI"); stdio `amark mcp` uses its client's name. An identical open proposal is returned instead of duplicated. `comment` files refuse `propose_edit`.
- **In-app agent** (`bridge/policyGate.ts`): on a `propose` file `edit_document`, `insert_text` (not `position: cursor`), `insert_image` (the image file is copied, the link becomes a proposal), `restore_version`, `reject_change` / `reject_all`, `add_comment`, `reply_comment` and `resolve_comment` build the resulting text and submit it as a proposal (reason required for the two edit tools, generated for the others); on a `comment` file only `add_comment` / `reply_comment` run, everything else says so and does nothing. `accept_change`, `accept_all`, `set_baseline`, `set_baseline_to_git_ref` refuse for `propose` and `audit` files, and the MCP server asks the UI first (`accept_gate`), so no approval card is shown for a call that will be refused. Reject tools on audit files stay.
- **Reasons on direct edits**: `edit_document` / `insert_text` take an optional `reason`; it is kept in the webview's storage (`features/review/reasons.ts`, localStorage `amark.agentReasons`, 100 per file, 60 days; never in the file) and shown as "Reason: ..." on the agent change card in the Review drawer. Matching is by text (the card's new text and the edit's text contain one another; a pure deletion matches the deleted text), because the review model has no per-edit ids.
- **Proposals UI** (`features/proposals/`): a **Proposals** section at the top of the Review tab for the active document (author, time, reason, sources, a word-level diff of the current approved text against the proposed text via the existing `diffText`, rebased with the three-way merge and labelled when the file moved on), the tab badge counts changes + proposals, "N more proposals in K other files" with buttons that open them, a separate card list for proposals on a file that does not exist yet, and a sidebar badge ("3 proposals waiting") on files. **Accept**: refuses while the file has unapproved text; else rebases (`merge3(base, current, proposed)`; overlap marks the proposal `conflict` and shows **Dismiss**), writes through the open document's normal guarded save (undoable; or a guarded write / `create_file` when it is not open), then `proposal_accepted` records the approval and the decision. **Reject**: optional reason, goes to the decision log. Only these clicks decide: `proposal_decide` / `proposal_accepted` / `approval_record_disk` are called only from `proposals/service.ts`, and `bridge/noApprovalPath.test.ts` fails if a bridge or git handler imports the service or those commands.
- **Decision log**: accepted / rejected proposals (the proposal files themselves) with both reasons; MCP `list_decisions`, `amark decisions [file] [--json]`. A proposal with exactly the text of a rejected one for the same file is refused with the earlier decision's reason unless `resubmit: true` with a *different* reason; the same check runs on queue import.
- **Queue**: `amark propose <file> --reason "..." [--from <file> | stdin] [--source url,url] [--author ..] [--resubmit]`. App running: goes through the CLI endpoint (`cli_propose` bridge handler) so it shows up at once; app not running (or `amark mcp`): written to `policy/queue/` after the same validation (decisions are readable offline), imported at app start and on window focus (validated again: ids, hashes, sizes, sources; forged or corrupt files are renamed `*.rejected`). Stdio `amark mcp` has two new tools, `propose_edit` and `list_decisions`, that work with the app closed; its other tools keep the "AMark is not running" error.
- **Outside writes to propose / comment files**: no automatic revert. The approval state (`approval_status`) is looked up when a document opens, when its saved text changes (the review merge sets it to the disk text after an outside write), on focus and after proposal events; a folder scan (`approval_scan`, folder open / focus) flags unapproved `propose` / `comment` files that are not open ("changed outside AMark" in the sidebar). Banner on the document: **Approve** (records the file on disk) and **Revert to approved** (saves the text that is there as a version "before revert to approved", then a guarded write of the approved text through the normal save path), plus **Show changes**. Order of events: the existing merge3 / conflict flow runs first and owns the document text; the banner only looks at disk against the approved text, and while the review has a conflict card its buttons wait ("resolve the conflict above first"). Revert goes through the guarded save, so a file that changed again is merged, not overwritten.
- **`amark init`** (`guard/init.rs`): refuses without a TTY on stdin and stdout, prints what it will do and asks `[y/N]`. Creates `.amark/policy.toml` with `DEFAULT_PROTECTED` as `propose`; an existing valid policy only gets missing or looser default entries tightened to `propose` (comments and other entries kept; a broken file is left alone with a note); merges the PreToolUse hook (matcher `Edit|Write|MultiEdit|NotebookEdit|Bash`, command `amark hook pre-tool`) into `.claude/settings.json` preserving everything else; installs `.git/hooks/pre-commit` (skips with the exact line to add when a foreign hook exists or `core.hooksPath` is set; the script skips the check with a warning if `amark` is not installed); inserts the policy block between `<!-- amark:policy -->` / `<!-- /amark:policy -->` into CLAUDE.md and AGENTS.md (creates CLAUDE.md if neither exists; Norwegian when the text around the block looks Norwegian, else English; idempotent, replaces a stale block); records what it wrote as approved; warns when `amark` is not on PATH; prints a summary.
- **`amark hook pre-tool`** (`guard/hook.rs`): format checked against the Claude Code hooks reference (stdin `{tool_name, tool_input, cwd, hook_event_name, ...}`; deny = `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":...}}` on stdout and exit 0; allow = no output, exit 0; file paths in `tool_input` are absolute). Edit / Write / MultiEdit / NotebookEdit on `propose` / `comment` files, `.git/hooks`, `.git/config` and AMark's data folder are denied. Bash goes through a small shell lexer (quotes, `;` `&&` `||` `|`, redirections incl. `>|` `&>` and fd prefixes, heredocs, `$(...)`, backticks, `bash -c`, `eval`, `cd`, `sudo` / `env` / `xargs` wrappers) and per-command rules: redirections and `tee`, `sed -i` / `perl -i` / `ruby -i` / `awk -i inplace`, `cp` / `install` / `rsync` / `ln` (destination), `mv` / `rm` / `unlink` / `truncate` / `shred` (any argument), `dd of=`, `curl -o` / `wget -O`, `find ... -delete/-exec`, editors / `sponge`, interpreters with a write call that names a protected file, `git commit|merge|rebase|am|cherry-pick|revert|pull --no-verify` (and `commit -n`), `core.hooksPath` (except reads), `amark init`. Globs (`CLAUDE.*`, `*.md`) are expanded against the directory. Reads, `git add`, plain `git commit`, quoted text that only mentions a command pass. The deny text says to use `propose_edit` / `amark propose`, to carry on and mention the proposal. Unreadable hook input is denied (fail closed).
- **`amark check [--staged]`** (`guard/check.rs`): every `propose` / `comment` path (staged: the staged names; else all files) must equal its approved text (comment: equal after stripping markers); new and deleted protected files are violations; protection is the stricter of the working tree's policy and the approved one (so loosening or deleting `.amark/policy.toml` in the same commit does not help, and a changed policy file counts as a violation even when unstaged), and of the front matter of the staged and the approved text. Message names each file and the way forward, exit 1; `--json`. Outside git it says so.
- **Side fix, Source view gutter**: the cause is not CSS. The gutter and the lines share font and line height (13px / 18.2px, verified in the running app). CodeMirror measures line heights and text metrics in a `requestAnimationFrame` callback, and a webview that is not visible (`document.visibilityState === "hidden"`, `requestAnimationFrame` never fires: measured 0 frames in 600 ms in these automated runs) keeps CodeMirror's defaults (`defaultLineHeight` 14, estimated wrapping) for every editor created or edited meanwhile, so the numbers are packed at 14px while the text is 18px (the first editor measured at startup was fine, later ones not). `SourceEditor.syncMeasure` runs CodeMirror's synchronous `measure()` (not in its typings, with a `requestMeasure` fallback) after an update while the webview is hidden and when an editor becomes visible, re-reading the text metrics when they differ from the CSS line height. In a normal visible window nothing changes (the animation frame does the work). Same note in the code.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (49 files, 448 tests; new: `features/proposals/proposals.test.ts` rebase / accept (clean, rebased, conflict, unapproved, new file, refused write, through the open document) / reject / dismiss / Approve / Revert / diff view, `bridge/policyGate.test.ts` propose-mode conversion for each tool, comment-mode refusals, accept tools refused for propose and audit, `propose_edit` / `list_decisions`, reasons kept for direct edits, `bridge/noApprovalPath.test.ts`, `features/review/reasons.test.ts`; the existing handler tests got a policy mock), `cargo clippy --all-targets -- -D warnings`, `cargo test` (255 lib + 64 `amark-cli` tests; new: 37 `guard::` tests: store (approvals tamper-evident and 0600, first sight, HEAD fallback on temp git repos, edit forms, duplicates, comment refusal, rejected-text refusal and resubmit, decisions, queue import with forged / corrupt / meanwhile-rejected files, ids), `textops`, `markers`, `check` (clean, staged vs working tree, approved passes, new / deleted, loosened policy, comment-only changes, front matter, no repo), `init` (new project and idempotent second run, never loosens, foreign hook, `core.hooksPath`, broken files, outside git, language guess, block insertion, hook merge), `hook` (a table of 201 Bash commands: 114 denied incl. quoting, redirections, wrappers, nesting, heredocs, interpreters, git bypasses, hooks / config / app data, `amark init`; 87 allowed incl. `grep foo CLAUDE.md`, `cat AGENTS.md`, `git diff CLAUDE.md`, `git add CLAUDE.md`, `git commit -m '...CLAUDE.md...'`, quoted look-alikes, reads of every kind; Edit tools; deny texts; output JSON shape) plus `fsutil` and CLI tests for the queue, decisions, parsing and the new stdio MCP tools).
- Real debug app (`pnpm dev` on :1420, isolated HOME, a temp git repo; scripts and logs in (local run, not kept in the repository)): `amark init` on a pseudo terminal (`pty_run.py`; refuses with stdin from `/dev/null`) -> `init.out`; `amark check --staged` blocks an unapproved staged edit and the git hook stops the commit, an approved staged state passes (`check1.log`, `check2.log`); sample hook JSON for allow / deny, garbage input denied, ten runs in 31 ms (`hook.log`); `amark propose` with the app closed -> queue file -> imported at app start (`offline.log`, `run1.log`); `propose_edit` over MCP (dev token) with a reason and sources; the Proposals cards (`run1.png`: three proposals incl. the queued one, authors "queue-test", "amark CLI", "t"; sidebar badge); **Accept** clicked in the drawer: file changed, approval record and decision updated, the other proposals rebased and labelled (`run2.log`, `run2.png`); **Reject** with a reason, re-proposing the same text refused with that reason, `resubmit` with a new reason accepted, `list_decisions` and `amark decisions` (`run3.log`); outside write while the app runs -> banner "Changed outside AMark — not approved" with Approve / Revert to approved / Show changes (`run4.log`, `run4.png`), Revert restored the file byte for byte and saved a "before revert to approved" version, Approve recorded the file (`run5.log`, `run6.log`); `edit_document` with a reason on a direct file -> agent card shows "Reason: ..." (`run7.png`); on a propose file -> proposal (and a missing reason is refused); on a comment file refused, `add_comment` there allowed; `accept_all` / `set_baseline` refused for propose before any approval card (`run7.log`, `run8.log`); a proposal for a new file shown as its own card and accepted (file created and approved, `run8b.log`); `amark propose` against the running app goes straight in (`run9.log`); stdio `amark mcp` offline: `propose_edit` queued with the client name as author, `list_decisions` works, other tools keep the "not running" error (`stdio.log`); Source view gutter after the fix: aligned in `run7.png`, `run8.png` and `run4.png` (before: `.../m3b/find-source.png`, `.../m5a/shot1.png`; `rung*.log` hold the measurements: a second source editor reported `defaultLineHeight=14`, 18.19 after the fix, also for files opened later).

### Limitations / not verified

- The Bash rules are a heuristic by design: dynamic targets (`> "$VAR"`, `> $(cmd)`), scripts run from a file (`python script.py` that writes CLAUDE.md), `git checkout` / `restore` / `stash pop` / `apply` that rewrite a protected file, aliases and functions, and `.claude/settings.local.json` (`disableAllHooks`) are not caught. The commit check still catches a protected file whose staged content is not the approved text, but not `--no-verify` without the hook. `MultiEdit` is matched although the current Claude Code tool list does not seem to have it; the `NotebookEdit` input key (`notebook_path`) is assumed, other keys (`file_path`, `path`) are tried too.
- Approval matching is on bytes (SHA-256): a repository with `core.autocrlf` or other filters can make the working tree differ from `git cat-file blob HEAD:path`, which shows up as "not approved" until the file is approved once. Files that are not UTF-8 are treated as unapproved.
- Reasons are in this webview's localStorage (cleared with the app's web data; not shared between machines) and are matched to cards by text, so two edits that write identical text share the latest reason.
- Accepting writes through the open document (undoable, shows as an in-app change in the review lanes); a proposal accepted for a closed file is a plain guarded write. Accepting is refused while the file has unapproved text; after Approve / Revert it works again. A proposal is not re-based when the user's own approved text moved: it is merged at accept time, so the card's conflict state is a preview, not a lock.
- Approvals and proposals are per machine (app data), as designed; moving or renaming a file in AMark does not carry its approval record (git `HEAD` or a new Approve takes over).
- The policy block text is inserted as plain Markdown between HTML comment markers; the Formatted view shows those two marker lines as text (existing behaviour for HTML comments).
- Not verified: the real in-app agent chat (a `claude` session using `propose_edit` or hitting a refusal; the MCP tool path is exercised with the dev token and the handler tests), the Claude Code hook inside a real `claude` run (the JSON format was checked against the hooks reference and fed by hand), `amark init` interactive prompts other than `y`, Windows / Linux, a worktree or submodule as the project root for `init`, `amark check` with a very large number of staged files, the sidebar "changed outside AMark" scan on a large folder (capped at 4000 entries).


## Review fixes (M5)

An external review of M5 (agent edit policy) reported 14 findings plus one low item; all hold. Threat model as in `docs/PLAN.md`: hooks and guards stop agents that make mistakes, and anything that lets an agent approve its own text, accept its own proposal or loosen the policy without a click in AMark is a bug. Evidence of the real-app run is in the scratchpad `m5fix/` (`evalA.js`, `evalB.js`, `runA.log`, `runB.log`, `runA.png`, `runB.png`).

### High

- **1. MCP edits recorded as human-approved.** Two causes, both fixed. (a) *Different limits*: the UI sent 4096 characters for the policy lookup while Rust parsed the full text on save. There is now one parser, `policy::frontmatter_mode`, with one limit (`FRONT_MATTER_LIMIT`, 16 KiB, applied inside the parser on a char boundary), used by the app, the bridge IPC, the hook, `amark check` and the save path; the UI mirrors it (`FRONT_MATTER_LIMIT` in `features/policy/store.ts`). (b) *No provenance*: `stores/documents.ts` marks a document when `setText` runs under the review origin `agent` (the same origin the review lanes use for MCP edits); the next save passes `agentEdit` to `write_file_if_unchanged`, and `proposals::before_user_save(path, content, agent_edit)` then never records an approval, whatever state the file was in (also when the edit introduces `amark: {agent: propose}`). The flag is kept when the save is refused or fails and dropped when the edit was undone. Only typing from an approved state, a proposal accept and the banner's buttons approve. Tests: `proposals::tests::an_agent_edit_is_never_recorded_as_approved_by_a_save`, `..._introduces_a_protected_mode_is_not_approved_either` (amark key past 4096 chars), the two `documents.test.ts` provenance tests, `front_matter_has_one_limit_for_text_and_disk`, `policy.test.ts`.
- **2. Accept could approve text absent from the card.** Accept is now ONE backend operation, `proposal_accept(id, {text, approved_sha256, disk_sha256})` (`proposals::accept_with`): the file must be in its approved state (a file with unapproved text refuses: **blocked until the outside change is approved or reverted**, the chosen behaviour), the approved and disk hashes must be those the card was drawn from, then guarded write, approval record, decision. If recording the approval fails the old text is put back (only if the file still holds ours), else the message says the file shows as changed outside AMark; a failing decision log says to dismiss. The card's preview (`buildPreview`) is always the proposal rebased onto the **approved** text, never onto the disk or editor text, shows a note and disables Accept while the file is unapproved, and Accept sends exactly the previewed text. An open document with unsaved typing is saved first and the click is refused ("accept again"); an editor revision other than the disk's is refused and refreshed. After the write the open document is brought to the new text (`syncOpenDoc`, or the outside-write merge when typing happened). Tests: 5 Rust tests in `proposals/mod.rs` (clean, blocked while unapproved, change after the card, write refused, failing approval record), 9 accept tests in `features/proposals/proposals.test.ts`. Real app (`runA.png`): disk with an unapproved `OUTSIDE` line + a proposal: the card shows the proposal against the approved text only, Accept is disabled with the explanation, `acceptProposal` is refused and the disk is unchanged; after the banner's Approve, Accept wrote approved + outside + proposal, the document matches the disk, status approved, decision logged (`runB.png`).
- **3. Outside-write banner could approve unseen bytes.** `approval_record_disk(path, expected_sha256)` refuses when the bytes on disk are not the revision the user looked at. The banner's Approve hashes the editor's saved text (the revision its diff shows), stops when the flush of pending typing fails, and on a refusal re-reads the file so the document and banner show the newer revision. Tests: `record_disk_in` Rust test, three banner tests. Real app: a stale hash is refused with "nothing was approved", status stays unapproved.
- **4. `check --staged` front matter.** `guard/check.rs` used lowercase `.md/.markdown/.mdx` and a 4 KiB head; it now uses the shared parser and limit, with no extension rule, for staged, approved and working-tree text (`front_matter_counts_for_any_file_and_up_to_the_shared_limit`). The sidebar scan (`approval_scan`) still only walks `.md/.markdown/.mdx` files (plus exact policy entries and the policy file), for speed; a front-matter-protected file with another extension is caught by the hook and `check`, but gets no sidebar flag.
- **5. A UI-created policy left itself writable.** `.amark/policy.toml` is now at least `propose` whatever the file says (`Policy::lookup`), in app, bridge, hook and `check`; its staged blob is always compared with the approval; while the file differs from its approved record the approved rules keep applying next to it (stricter edits take effect at once, looser ones only after approval). `set_mode` seeds a new policy file with `DEFAULT_PROTECTED` (as `propose`, via `policy::default_policy_text`) plus the chosen entry; `.claude/settings.local.json` joined the defaults. Tests: `the_policy_file_is_always_protected_whatever_it_says`, `an_additional_approved_policy_can_only_make_things_stricter`, `a_new_policy_file_from_the_ui_starts_with_the_defaults`, `a_different_policy_file_is_flagged_even_when_it_still_protects_everything`.
- **6. Protected symlink left its target open.** Chosen: protection applies to both names. `resolve_with` also looks up the named path (parent resolved, last component not) and `policy::symlink_targets` gives the targets of symlinks named by exact rules the rule's mode, in app, bridge, hook and `check`. A symlink matched only by a glob (e.g. `**/CLAUDE.md`) is protected by name; its target is not searched for. Tests in `policy/core.rs`, `guard/hook.rs`, `guard/check.rs`.
- **7. Claude Code settings that can disable the hook.** The hook denies Edit/Write and every Bash write heuristic for `settings.json` / `settings.local.json` in any `.claude` folder, `$CLAUDE_CONFIG_DIR`, and the managed settings folders (`/Library/Application Support/ClaudeCode/`, `/etc/claude-code/`), regardless of policy. `amark init` prints a warning for each settings file with `disableAllHooks` or `allowManagedHooksOnly` set (`init::hook_disabling_notes`, `init::effective_settings_files`). The file locations come from the settings docs; the two managed folders and `allowManagedHooksOnly` are from memory (the page did not list them) and unverified against a real managed install.
- **8. Audit rejection could commit unrelated files.** Confirmed in a scratch repo (`a[1].md` also matched `a1.md`). Every git process now runs with `GIT_LITERAL_PATHSPECS=1` (`git/mod.rs::run_with`), which covers the staged check, `commit --only`, `git log -- rel` and the `--follow` log; `guard/gitq.rs` only uses `rev:path` blobs and was not affected. Tests `pathspec_magic_in_a_file_name_never_widens_the_commit` (exactly one path changed, `a1.md` stays modified) and `a_staged_look_alike_does_not_block_or_join_the_rejection`; both fail without the variable.

### Medium

- **9. Audit rejection overwrote a newer commit or edit.** `reject_commit` takes `RejectGuard {head, disk_hash}` (sent by `auditService.ts` from the displayed card): it refuses when HEAD is not the displayed commit or the file's hash differs, and a failed commit restores the original text only if the file still holds the rejection text. A stale card refreshes the list instead of falling back to a revert. Tests: three Rust tests, `auditService.test.ts`.
- **10. `amark init` approved unrelated changes.** It records an approval only for files it writes (nothing for files it leaves alone), and refuses a target file (policy, `.claude/settings.json`, `CLAUDE.md`, `AGENTS.md`) whose content is unapproved, with a note to approve or revert it in AMark first (in git a never-committed file with no record counts as unapproved; outside git a file AMark has not seen is not refused). Test `init_does_not_approve_unrelated_changes_or_touch_files_it_leaves_alone`.
- **11. Revert could discard newer content.** `revertToApproved` reads the exact revision it replaces, requires the version snapshot to succeed (no snapshot, no revert), and writes with a guard on that revision's hash; a refusal refreshes the document. Tests: snapshot failure, text arriving between read and write.
- **12. Audit replay misattributed merge resolutions.** The replay follows first-parent history (`git log --first-parent --follow`), so a merge that changes the file is its own step holding the resolved text (path filled from neighbouring entries), and a final HEAD step is added when the replay does not end at the HEAD blob, so the working tree is compared with the real HEAD blob. Tests: `a_conflicting_two_branch_merge_is_its_own_step_and_not_uncommitted` (a real conflicting merge, hand-resolved), `audit.test.ts`.
- **13. Banner missed equal-length edits.** `proposals/start.ts` compares the full saved text (not length + 64 + 64 characters) and a file that becomes protected (policy store mode change) is looked up at once. Tests: `start.test.ts`.
- **14. Bash heuristic gaps.** `cp` / `install` / `rsync` / `ln` / `scp` / `mv` into a folder (existing folder, trailing `/`, `-t DIR`) check each source's name inside it (`cp x/CLAUDE.md dir/` -> `dir/CLAUDE.md`; source globs are skipped); `core.hooksPath` counts only in `-c`, `--config-env` and `git config` positions, so `git log -S core.hooksPath` passes. Table tests for both directions.

### Low

- **15. Policy markers in the Formatted view.** The two marker lines stay in the text (the fidelity layer is untouched) and are shown small and muted via CSS on the raw HTML node (`.milkdown .ProseMirror span[data-type="html"][data-value^="<!-- amark:policy"]`, same for `/amark:policy`); other plain HTML comments still show as text. Test in `htmlComments.test.ts`.

### Verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (50 files, 462 tests), `cargo clippy --all-targets -- -D warnings`, `cargo test` (283 lib + 78 `amark-cli`).
- Real debug app (`pnpm dev` on :1420, isolated HOME, temp git repo): findings 2 and 3 as described above, with the screenshots `m5fix/runA.png` and `runB.png`.

### Not verified / notes

- Not run in the real app: findings 1 (an MCP edit on a front-matter file; covered by the Rust and store tests), 4-8 and 14 (Rust tests only, the hook was not run inside a real `claude` session), 9, 11 (service tests), 12, 15 (the muted marker was not looked at in a screenshot; CSS selector tested against the node attributes only).
- Most fixes were written together with their tests rather than watched failing first; the pathspec tests were checked to fail with `GIT_LITERAL_PATHSPECS=0`.
- A policy edit that loosens `.amark/policy.toml` has no effect until the user approves it in AMark (only when an approval record exists: UI, `init` or the mode menu wrote one).
- After an accept the editor receives the text as an in-app change (the backend writes, the document is replaced, the undo history of that tab is not extended with a separate undo step for the accept).
- The M5b limitation "`.claude/settings.local.json` (`disableAllHooks`) is not caught" is superseded by finding 7; the policy-marker limitation by finding 15.

## M6 S1 Editor and workspace (done)

Supersedes, further up: "No tab reordering" (checklist P0 7), the missing `diff_granularity` / `reviewer_name` UI (P0 10, M3a limitations), "Heading `#anchor` links not implemented" (P1 18), "Dock-quit bypasses the save dialog" (known gaps, M4a section 5), files dropped from Finder going to the caret and `Mod-Shift-I` being unbound (M4a limitations), plain HTML comments showing as full-size text (M5 review finding 15).

### What works

- **Command registry** (`src/app/keymap.json` + `keymap.ts`): the one list of bindings. `window.rs` compiles the file in and takes every menu accelerator from it; the Source keymap, review / comment / git / find handlers and the app-wide listener (`app/appKeys.ts`) match against it; `keymap.test.ts` checks that the menu's items and the command bus agree with it and that Milkdown's own formatting keys (Formatted view) are the listed ones. The hand-written `app/shortcuts.ts` is gone. A new binding goes in this file.
- **Shortcut overlay**: `Mod-/` (also `Mod-?`), View > Keyboard Shortcuts, Escape / the same key / a click outside closes. Matched by the character, so it works on layouts where `/` is a shifted key (Norwegian Shift-7). It takes `Mod-/` from CodeMirror's toggle comment in the Source view. Settings > Shortcuts shows the same list.
- **Tab reordering**: drag with the mouse (pointer events, because HTML drag and drop belongs to Tauri's file drop; the order follows the pointer, Escape puts it back), `Mod-Shift-PageUp` / `PageDown`, Window > Move Tab Left / Right. The order is part of the saved workspace, which is now also written at the moment of quitting (it was only debounced).
- **Heading anchors** (`features/links/`, `features/outline/slug.ts`): GitHub-style slugs (letters of any language, digits, `_`, `-`; every space a `-`; repeats `-1`, `-2`), computed by `extractHeadings`, so outline and links share them; HTML (comment markers) is not part of a heading's text. `[x](#slug)`, `[x](other.md#slug)`, `[x](other.md)`: Formatted view Mod-click (a plain click keeps placing the caret) or a click on the address in the link's hover tooltip; Source view Mod-click (inline, reference-style and autolinks). A newly opened file's tab goes next to the current one. A leading `/` means the open folder's root for a document inside it. Web addresses and other file types behave as before.
- **Settings > Review**: change grouping (word / sentence / block), your name, and the new pref `agent_comment_name` (default "Claude"), used by `add_comment` / `reply_comment` when the agent gives no author.
- **Quit** (`src-tauri/src/quit.rs`): Dock quit, logout / restart / shutdown and a quit Apple event now reach the same dialog. tao's application delegate has no `applicationShouldTerminate:`, so it is added to the delegate class at start-up; it answers `NSTerminateLater`, asks the frontend, and replies yes when the frontend quits, no on "Keep editing" (which cancels a logout). While the dialog is unanswered the reply stays open (macOS gives up on the logout by itself; AMark keeps running). Only a frontend that does not acknowledge within 3 s is overruled. Requests that overlap share one dialog.
- **Fixed on the way**: (1) the window's close button could not close the window: `onCloseRequested` ended in `window.destroy`, which no capability grants (reproduced: "window.destroy not allowed"). Close now goes through `requestQuit()`; no permission added. (2) Once the browser panel has added its child webview, Tauri no longer lists the main window as a "webview window", so the quit check in `lib.rs` and the focus on Finder open / second launch looked for a window that was "not there" (read in Tauri's source; the new check is `get_webview`).
- **Plain HTML comments** render small and muted in the Formatted view (a decoration, `features/editor/htmlComments.ts`, replacing the two CSS selectors for the policy markers); AMark comment and change markers are excluded; the file is not touched.
- **`Mod-Shift-I`** opens Insert Image, the picture dialog (not a link command).
- **Drop at the drop point**: images dropped from Finder go where they are let go, in both views (the caret moves there first). Inside a fenced or maths block in the Formatted view they go after the block; a drop outside the text (sidebar, tab strip, comment rail) still inserts at the caret. wry reports the position in view points from the webview's top left (though typed as physical), so it is divided by the zoom.

### How verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (57 files, 517 tests; new: slugger, link resolution / link-at-offset / following / clicks, drop point, tab drag targets and `moveActive`, keymap and registry drift, Settings > Review, overlapping quits, comment classes against real Milkdown), `cargo clippy --all-targets -- -D warnings`, `cargo test` (288 lib + 78 `amark-cli`; new: accelerators from the registry, termination plan and watchdog generations).
- Real app (embedded debug build, `AMARK_MULTI_INSTANCE=1`, isolated HOME, temp documents, `AMARK_BROWSER_SCRIPT`; scripts, logs and screenshots in the orchestrator scratchpad `m6-s1/`): muted comments with the file byte for byte unchanged (`01`); Mod-click anchor in the same document, into another document and in the Source view (`02`-`04`); tab drag, menu command + key, order restored after a restart (`05`, `06`); overlay from both views and `Mod-Shift-I` (`07`); Settings > Review and an agent comment under the chosen name (`08`); drop at point in Formatted at 125 % zoom and in Source (`09`, `10`).
- Quit, real app, asked to terminate through `NSRunningApplication.terminate` (the quit Apple event the Dock and logout send): all saved -> exits in under a second, exit cleanup ran, last tab move saved; unsaved (read-only folder) -> the native alert is put up while AppKit waits, app still running after 70 s unanswered, file untouched; "Keep editing" twice and then "Quit anyway" behave, also with the browser panel open; a frozen frontend exits after about 3 s. Window close (the `close-requested` event) saved and unsaved.

### Limitations / not verified

- The screen of the test machine was locked: the app window was always occluded. The scripts replaced `requestAnimationFrame` and made `scrollTo` instant (smooth scrolling to a heading was therefore not watched), and mouse / pointer / key events were dispatched in the page, not typed or clicked. Real key chords, the new menu items and a real mouse drag of a tab were not exercised.
- The button presses on the native quit alert were not made (accessibility sees no windows on a locked screen): the alert's appearance was checked through the window list, the two answers with the dialog call answered by the test script. A real Dock "Quit" and a real logout were not performed.
- Drop at point: the Tauri drag-drop event was emitted by the script; a real drag from Finder was not performed, so the unit of wry's position rests on reading its source.
- Anchors: no custom heading ids (`{#id}`), no `#anchor` handling in HTML export beyond what pandoc does itself (its ids can differ from these slugs).
- Not changed, outside this stream: `cli/mod.rs` (`amark open` bringing the window forward) and `browser/mod.rs::create_webview` still use `get_webview_window(MAIN_WINDOW)`, which is `None` while a child webview exists.



## M6 S2 CLI, git, export (done)

Spec: `docs/PLAN.md` "M6", stream S2.

### What works

- **`amark cp <src> <dst>` / `amark mv <src> <dst>`** (`[--force] [--json]`, JSON schema `amark.transfer/1`; `src-tauri/src/history/`, plain Rust shared with `amark-cli`): Markdown files only (`md markdown mdown mkd mdx`; a folder as destination means "into it"), never overwrites without `--force` (the replaced text is kept as a version "Replaced by amark mv/cp", the destination's old history is archived under a tombstone), never writes through a symlink, never creates the app database. Works with AMark closed.
  - **mv carries**: saved versions, review baseline and lanes, overwritten texts and conflicts (the document row is repointed), the audit reviewed pointer (inside the same repository; across repositories it is dropped with a note), pending proposals and decisions, the approval record (rule below), recents and the saved workspace tabs. **cp carries** saved versions and the baseline (a version-based baseline points at the copied version); never approvals, the pointer or proposals.
  - **With the app running** the CLI asks it to save the two files and their review state first (`cli_prepare_transfer`; refused when text can not be saved), does the move itself, then asks it to follow (`cli_transferred`, `features/git/transfer.ts`): the open tab moves with the file (same tab, text typed in between goes to the new path), a replaced tab is reloaded (unsaved text becomes a draft), agent reasons move. The app endpoint never performs a transfer, so it can not be used to move a protected file. An app that runs but does not answer stops the command.
  - **Edit-policy rule** (nothing here can approve text; "protected" = `propose` / `comment`, the destination resolved with the moved content's front matter): (1) an existing protected file is never overwritten, also not with `--force`; (2) moving a protected file, and copying or moving into a protected path, only run interactively (stdin and stdout TTY, `[y/N]`), and the Claude Code hook now denies `amark cp` / `amark mv` that write or remove protected paths; (3) a protected file only moves while it is in its approved state (a file AMark has never seen outside git is refused: the command must not be its "first sight"); (4) the approval record travels only with a confirmed move of a protected file (the same approved text, never re-read from disk) and between unprotected paths; a record on an unprotected file is not carried into a protected path, a copy never gets one, and such arrivals are marked unapproved so outside-git "first sight" can not approve them; (5) a confirmed move away records the removal (`policy/removals/`, tied to the approved and committed hashes) so `amark check` passes the commit, and marks the old path unapproved.
- **`amark readme` [--short]**: guide for agents (commands, refs, exit codes, edit modes, MCP tools). The CLI now has one command table; the parser, `--help` and `readme` are generated from it and tests fail on drift (undocumented / unaccepted flag, command without dispatch, quoted `amark x` that does not exist, MCP tool missing).
- **Git for the current file** (Versions drawer, `features/git/{GitFile.tsx,file.ts}`, `git/actions.rs`; hardened runner, literal pathspecs, trust gate): state line, **Stage**, **Unstage**, commit message + **Commit** (this file only, `commit --only`; untracked files are added; a pending rename commits both names), a confirmation when other files have staged changes (they stay staged), refusals for conflicts, merge / rebase / cherry-pick in progress, ignored files, and for unapproved content of `propose` / `comment` files (same rules as `amark check`, including an unapproved policy file). After committing, the committed blobs are compared with what was checked; a difference undoes the commit. Typing is saved first. **Blame** is a quiet drawer list (lines grouped by commit: short hash, author, date, subject; uncommitted lines marked; click reveals the line), follows renames including an uncommitted one.
- **Renames**: status uses `--find-renames` (and `-M` for "since base"), and pairs a deleted file with a new one by identical content or by what `amark mv` recorded (new table `file_renames`, created with `IF NOT EXISTS` in `git::ensure_schema`), shown as `R new ← old` in Changed files and `renamed_from` in MCP `git_status`. History, blame, `git:<rev>` and the audit review follow a move before it is committed.
- **`git:<rev>` across renames** (CLI `show` / `diff`, MCP `git_show`, drawer): the file's name at the revision is resolved from its `--follow` history first (a later unrelated file that took the old name is not returned).
- **MCP**: `git_blame` (read-only, pre-allowed) and `git_commit` (policy Ask; same Rust command as the button, so the edit policy applies; never confirms over other staged files).
- **Word export**: comment and reply bodies are inline Markdown turned into real runs (bold, italic, code, web / mail links, line breaks); images, other link schemes and raw HTML stay text. Links inside comments now get `word/_rels/comments.xml.rels` (pandoc only declared them for the main document, which Word treats as a broken file). Tracked changes take author and time from `<!--amark-ins: {"author","time"}-->` / `<!--amark-del: …-->`, else the exporting user and export time; AMark's exporter writes them for audit files (newest commit's author and date) and for agent edits ("AMark agent").

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (new: `features/git/{file,transfer,handlers}.test.ts`, export markup authorship), `cargo clippy --all-targets -- -D warnings`, `cargo test` with `AMARK_PANDOC` set (310 lib + 82 `amark-cli`). New: `history_tests.rs` (13: carried history, copy vs move, force, tombstones, stale plan, case-only rename, every policy rule incl. `amark check` before and after), `git/actions/tests.rs` (12 on temp repos: trust gate, only this file, other staged, untracked / ignored / `a[1].md` / unborn repo, no hooks and failed commit, merge conflict, plain move and `amark mv` as renames, `git:<rev>` across rename and branches, blame, protected files), CLI tests (table drift, readme, transfer with a fake app and terminal), hook table rows for `amark cp` / `mv`, docx tests with pandoc 3.14 (mise): formatted runs, comment link relationships, no embedded media from a comment, tracked-change author / date per marker and across paragraphs. A sample docx was unzipped (18 XML parts, all well formed) and read back with pandoc.
- Real debug app (embedded build, `AMARK_MULTI_INSTANCE=1`, isolated HOME, temp repo, under `a shared e2e lock file`), scripts, logs and screenshots in (local run, not kept in the repository): stage / unstage / commit from the drawer with the other-staged confirmation (`run1-commit.png`), the commit in `git log` touching only `notes.md` with `other.md` still staged, and a refused commit of an unapproved `CLAUDE.md` (`final-commit.png`, `final-commit.log`, `final-commit-git.txt`); blame (`run2-blame.png`); `amark mv` of the open file while typing: same tab at the new path, versions and review carried, "Renamed from notes.md", history and `git:HEAD~1` under the old name (`final-mv.png`, `final-mv.log`, `final-mv-cli.txt`); protected refusals without a terminal, mv back with the app closed checked in SQLite, a protected move confirmed on a pseudo terminal followed by a passing `amark check --staged` (`run3-cli2.txt`, `offline.txt`, `run4-cli.txt`).

### Limitations / not verified

- The terminal requirement stops agents that follow the rules and the Claude Code hook; a program that allocates a pseudo terminal can answer `y` (same trust level as `amark init`).
- Renaming in the app's file tree still carries neither approval, reviewed pointer nor the rename record (only versions / baseline, as before); `history/` is written so it can be reused there. `cp` / `mv` handle single files, not folders; relative links and images are not rewritten (a note says so). Agent-edit reasons (webview storage) only move when the app is running. The audit sidebar count does not follow an uncommitted rename.
- A plain (non-`amark`) move is only recognised as a rename while the content is identical (and the file not empty; at most 500 candidates).
- Commits from AMark run no repository hooks (hardened runner). A partly staged file is committed whole, as it is on disk. Commit signing must work without a prompt. A trusted repository's clean filters run on stage / commit / blame (as they already do on status). Blame is limited to files up to 2 MiB; in the Formatted view a clicked line is found approximately.
- Comment bodies support inline formatting only (a list or heading stays literal text). Authored insertion / deletion markers use the JSON form above. The `.docx` was not opened in Word or LibreOffice; PDF export was not run (typst not available here). pandoc numbers `w:ins` and `w:del` ids separately (as before).
- Real-app runs happened with the webview reported `hidden` (timers throttled); clicks were DOM clicks, not real mouse events. MCP `git_commit` / `git_blame` were not driven from a real `claude` session (handler and Rust tests).
- New files under the app data folder: `policy/removals/`, `policy/unapproved/`; new table `file_renames` (for the phase-2 migration work).
## M6 S4 Agent chat (done)

Spec: `docs/PLAN.md` "M6", stream S4.

### What works

- **Approval waits** (the M2 "flake", now explained and fixed). Cause: Claude Code gives each MCP HTTP request 60 s to send its response headers, and on MCP protocol `2026-07-28` (which `claude` picks through `server/discover`) `rmcp` 3.12 sends the headers only together with the tool's answer. So any card left open for 60 s ended in `Error calling tool (Bash): The operation timed out` (the M2 log shows exactly 60.0 s between the call and the error; the "~26 s" was a misreading). Fix: the per-process MCP config now has `"timeout"` for the `amark` server (`approvals::CLIENT_TOOL_TIMEOUT`, 12 h 10 min), which raises the header budget and Claude Code's idle and wall-clock tool limits. AMark expires a card itself after `APPROVAL_TIMEOUT` (12 h): own status `expired` ("nobody answered in time, so it was not run") and a deny message saying so. The rmcp session keep-alive (5 min by default, older protocol only) is raised to match. Cards and running tools left open when the app quit are settled when the chat is loaded again (they no longer keep dead buttons).
- **Agent edit policy for Claude's own tools** (`agent/guard_check.rs`, found by the end-to-end run: the agent reaches for the built-in `Edit` first, and the card would have offered "Allow once" for a `propose` file). A permission request for `Write` / `Edit` / `MultiEdit` / `NotebookEdit` on a `propose` / `comment` file, or a `Bash` command the `amark hook pre-tool` rules refuse (only in a project with `.amark/policy.toml`), is denied with the hook's message before any card or "Always this session" rule; the chat shows "refused by the file's agent mode". The system-prompt briefing now describes the modes.
- **Core AMark tools are always loaded** (`_meta["anthropic/alwaysLoad"]` on 11 document tools, `mcp/mod.rs`): current Claude Code keeps MCP schemas behind tool search and the model guessed argument names.
- **Sessions**: rename (pencil in the chat list; Enter saves, Escape cancels, an empty name goes back to the automatic one; does not reorder the list), delete with an inline confirmation, automatic title from the first message (`agent/message.rs::auto_title`: first sentence of the first line with words, Markdown markers removed, 48 characters at a word boundary; no model call).
- **Images and attachments**: paste images into the composer, drop image files on the chat panel (the rest of a drop still opens), attach a browser screenshot, attach the editor selection as text. Pictures are scaled to a 2000 px longer edge and kept under 3.75 MB (PNG, else JPEG); Rust re-checks type by content, size (8 per message, 18 MB together) and attached text (100 000 characters). Sent as stream-json content blocks (`{"type":"image","source":{"type":"base64","media_type",...}}`, then text blocks for attachments, then the typed text); an image-only message works. Images are stored in the new table `agent_images` (`agent::store::ensure_schema`) and go with the chat; the transcript shows them and the attachments after a restart.
- **Retry**: under a turn that ended in an error, a stop, or without any answer; sends the last user message again, images and attachments included. A message is now recorded before the CLI is started, so a start failure (CLI missing, chat folder gone) is retryable. When Claude Code no longer has the conversation (`--resume` fails), the stored id is dropped, the chat says so, and Retry starts a new conversation.
- **Folder**: the chat header shows the chat's working folder (and the usage line, moved there from the composer). When another folder is open, "New chat in <folder>" is offered (dismissable). Sessions stay keyed by their cwd.
- Smaller: a stopped turn no longer overwrites the usage line with zeros.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (479; new: `chat/compose`, `chat/store`, `chat/ItemViews`), `cargo clippy --all-targets -D warnings`, `cargo test` (new: `agent/message` limits, content blocks and titles; `agent/guard_check`; reducer reload / attachments / blocked; image store; approval expiry; MCP config timeout; always-loaded marks).
- Timeout, real `claude` 2.1.333 (haiku) against the same `rmcp` server configuration as AMark in a temporary probe: without the setting cancelled at 60.0 s with the error above; with it, answers after 90 s and after 330 s went through. In the real app a Bash card was left pending 100 s, then "Allow once" ran the command.
- End to end in the real app with a real in-app agent, temp git repo with `CLAUDE.md = "propose"`, `notes.md = "comment"`: asked to change `CLAUDE.md` -> `Edit` refused, `propose_edit` made a proposal (card in the Review drawer), file unchanged, the agent said it is a proposal (`a-propose.png`); asked to edit `notes.md` -> it left a comment instead (`b-comment.png`); forced `edit_document` and `Write` were both refused, file unchanged (`b2-refused.png`).
- Real app with a real model: a pasted 3000x1200 picture (sent as 2000x800), a dropped file, a browser screenshot and a selection -> the model named all three colours and the codeword in the selection (`d1-images.png`), transcript restored after restart (`d2-restart.png`); expiry card (shortened with the debug-only `AMARK_APPROVAL_TIMEOUT_SECS`), Stop, Retry (`d3-retry.png`); rename, automatic title back, delete cancel / confirm, folder offer and new chat there (`d4-sessions.png`, `d5-layout.png`); lost conversation + Retry (`d6-lost.png`). Evidence: scratchpad `m6-s4/` (isolated `HOME` for AMark; only the `claude` child got the real `HOME`, through a wrapper script given as `AMARK_CLAUDE_BIN`).
- The Mac's screen was locked during the later runs, and the web view then stops running JavaScript after about 20 s. From the 100 s wait onwards the test binary was built with a temporary, uncommitted `background_throttling(Disabled)` on the main window; the runs before that (`a-propose-first-run.png`, `b-comment.png`, `b2-refused.png`) used the unpatched build.

### Limitations / not verified

- **Hidden window** (observed, not changed: `window.rs` is shared): with the screen locked macOS suspends the web view, so I expect the agent's UI-bridge tools to time out until the window is visible again (not tried with an agent). `background_throttling(Disabled)` on the main window kept it running; worth considering for long unattended runs.
- Not tried by hand: a real Cmd-V paste and a real Finder drag (both were driven by synthetic events; drop positions are taken as view points divided by the zoom, from reading `wry`), and a real overnight approval (330 s is the longest wait tried with the real CLI). Images dragged from another app without a file path are not accepted (paste them).
- The policy check on Claude's own tools only runs when Claude Code asks AMark: allow rules or an accept-edits mode in the user's Claude settings skip the question. The project hook (`amark init`) covers that case. The Bash part is the hook's heuristic.
- The 12 h client timeout applies to every AMark tool; the other tools keep their own shorter limits on the AMark side.
- Retry adds the message again (the CLI's conversation already holds the first attempt). Chat images are only deleted with their chat.
## M6 S3 Browser (done)

Multiple tabs, real (trusted) input, find in page, downloads, permission denial, HTTP sign-in and screenshots of hidden views. This section replaces the M1 limits "synthetic events", "single tab", "a screenshot of a hidden webview may be blank" and "downloads, permission prompts, HTTP auth, find-in-page: not implemented".

### What works

- **Tabs** (`browser/tabs.rs` pure model, `browser/mod.rs`): one child `WKWebView` per tab (`browser-<n>`), only the active one on screen (overlay guard and panel hiding unchanged). Tab strip with new / close / switch, title, loading spinner and the page's own same-origin favicon (read as a small `data:` URL from the isolated world). At most 20 tabs. Saved in prefs `browser_tabs` (migrates `browser_last_url`; URLs are stored without user name / password); restored tabs load only when shown or targeted.
- **New windows**: `target=_blank` and `window.open` open a new tab (in front when the opener is the active tab). `javaScriptCanOpenWindowsAutomatically = false`, so only a click or key can open one; at most 5 per page per 10 s; empty (`window.open("")`) windows are refused with a notice.
- **Agent tools**: every `browser_*` tool takes an optional `tab` (default: active). `browser_open {new_tab}`; `browser_open {tab}` also activates it, other tools act on a background tab without switching. `browser_get_state` lists tabs, recent downloads and a pending sign-in. Action results carry `tab`, `page` and `events` (new tabs, downloads, denials). An approval card for a call without `tab` names the tab (`target_tab`) and the approved call runs there even if the user switches tabs while deciding (`browser::pin_for_approval`). Refs are per document as before.
- **Trusted input** (`browser/events.rs`, `input.rs`, `agent.js` `prepare*` / `probe`): clicks are real `NSEvent`s handed to the `WKWebView` at the element's visible centre; plain and Shift keys and typing are real key events; text with line breaks or tabs, over 200 characters, non-BMP characters or with an input method active is inserted with `insertText:` (trusted `input`, no key events). Results say `input: "trusted" | "synthetic"` with `inputReason`. Emulated instead when: the tab is not on screen; the target is covered (a real click would hit the cover), outside the viewport or in a pinch-zoomed page; it opens native UI (`<select>`, file / colour / date inputs and their labels: a menu would block the app); the key has Control / Option / Command (a real Cmd-V would paste the user's clipboard); or the user is typing. `select` and `hover` are always emulated. If the page shows no sign at all of a real event (no event, no DOM change) the emulated path runs instead; if it changed but did not confirm, the result warns and nothing is repeated.
- **Focus trade-off**: the app is never activated and the key window never changes. Real clicks do not move keyboard focus. Typing needs the page view to be the window's first responder, and WebKit also moves focus on the agent script's `focus()`. So every agent action runs under a *focus hold*: it first waits (up to 4 s) for a 600 ms pause in the user's typing, notes the app's caret, and afterwards restores the first responder and the caret (WebKit lost the editor caret in about a third of round trips without this). A user keystroke during a hold gets the focus back before it is dispatched; a user click ends the hold's claim. If the user typed in AMark within the last 1.5 s, typing and key presses are emulated. Keys WebKit hands back to the app (unused by the page) are swallowed by an event monitor, so they never reach the editor or a menu.
- **Find in page**: Mod-F / Mod-G / Mod-Shift-G go to the page when the browser panel or page has focus. `WKWebView findString:` highlights and scrolls; the counter ("2 of 6") is computed from the visible text in the isolated world.
- **Downloads** (`browser/downloads.rs`, `delegates.rs`): to `~/Downloads`, sanitised visible file names, `name (n).ext` instead of overwriting (WebKit also refuses to overwrite), marked `com.apple.quarantine`, never opened (only "Show in Finder"). A tab the agent has acted on (until the user clicks or types in it, or uses the panel's buttons) is held to the navigation policy: in `ask_new_sites` a download from a new origin, with a long query, or from `blob:`/`data:` waits for **Save** / **Don't save** in the panel unless it is exactly the URL the user just let the agent open.
- **Permissions**: camera, microphone, location and notifications are denied with a notice. Browser views get WebKit's stand-in capture devices (private `_setMockCaptureDevicesEnabled:`), so macOS is never asked for the real ones. File pickers opened by the agent's actions are cancelled (choosing files is the user's).
- **HTTP Basic / Digest sign-in**: a form above the page (host, port, realm, warning when unencrypted); nothing is autofocused. Only challenges from the page's own server; TLS, client-certificate and proxy challenges keep the system's handling. The credential goes straight to WebKit (persistence: this session); it is not logged, stored in AMark or visible to any agent tool, which only learn that a sign-in is waiting.
- **Hidden screenshots**: a view that is not on screen is moved far outside the window, unhidden for the snapshot and put back.
- **Delegates**: a small ObjC proxy in front of wry's navigation and UI delegates implements only the above and forwards everything else.

### Fixed on the way (pre-existing, M1)

Once the window held a browser child view, `get_webview_window("main")` returned `None` and `webview_windows()` left the main window out: the `ExitRequested` flush-before-quit check (`lib.rs`), focusing the window on Finder open / second launch and on `amark open` (`cli/mod.rs`) silently did nothing. All use `get_window` now. Also added: app commands answer only the `main` webview (`browser::app_webview_only`), on top of Tauri refusing remote pages.

### Verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (474), `cargo clippy --all-targets -D warnings`, `cargo clippy --release --lib -D warnings`, `cargo test` (303 + 78). New tests: `browser/{tabs,downloads,input}` (tab model, popup limit, persistence without credentials, file names, never-overwrite, download policy, quarantine mark, key mapping, typing plan), `browser/mod.rs` (state, approval pin, same-server check, bounded log), `agent.test.ts` (real-input preparation, trusted-only probe, no password values, find counting), `store.test.ts` (tab labels, Mod-F routing).
- Real app (debug build with `tauri/custom-protocol`, isolated `HOME`, local test pages from a temp dir on a random port, `AMARK_BROWSER_SCRIPT` and an MCP client against `AMARK_MCP_INFO`): page-recorded `isTrusted=true` for mousedown / click / keydown / input; covered, `<select>`, file input and Cmd shortcut emulated (`isTrusted=false`) with reasons; typing right after a user keystroke emulated; editor text and caret (also mid-text and in the address bar) intact across agent actions; unused agent keys never reached the editor; tabs by `target=_blank` and `window.open`, popup without a gesture blocked; find 1/6 to 3/6 and back; downloads with `(n)` names and quarantine, agent download from a new origin waiting, Save and Don't save; camera + microphone, location and notifications denied with notices; sign-in with a wrong then right password (password absent from the app log); `__TAURI_INTERNALS__.invoke` refused from a tab; screenshots of a hidden panel, including a page loaded while hidden; tabs restored after relaunch with lazy loading and no `about:blank` history entry; MCP `tools/list` shows `tab`, approval-needing calls refused without a chat session.
- Screenshots: (local run, not kept in the repository) (`01-trusted-page` ... `13-mcp-background-tab`).

### Limitations / not verified

- **The machine's screen was locked during all real-app runs.** The app window was never key, so these were not checked by hand: real keyboard / mouse input from the user interleaved with agent actions (it was simulated by posting events into the app), the real Mod-F / Mod-G chords (the menu command was emitted instead), input methods, clicking the new tab strip / find bar / prompts with a mouse, and behaviour with a key window. Camera and location requests wait until a page counts as visible; they were verified with WebKit's occlusion detection switched off by the debug step `assume_visible`.
- Popups open as new tabs without `window.opener`: sign-in flows that post back to the opener do not work, and a `target=_blank` form POST is loaded as a plain GET.
- A page that swallows every mouse event in a capture listener registered before the agent script, without changing the DOM, would get a real click and then an emulated one.
- If the user starts typing while the agent is typing with real keys, the focus goes back at once and the rest of the agent's text may be lost (the result shows the field's value).
- A trusted click gives the page user activation (it may write to the clipboard or go full screen, as after any click). Agent clicks still need the user's approval.
- A user download in a tab the agent drove, started without clicking in the page (for example from a timer), still waits for **Save**.
- The agent can read every tab (`browser_get_state`, `browser_snapshot` and `browser_screenshot` are read-only tools), not only the one it opened. No agent tool closes tabs.
- Private WebKit SPI is used for the notification and older geolocation questions and for the stand-in capture devices; each is called only if WebKit has it. Not notarisation / App Store safe.
- Downloads have no progress bar or cancel button once running. macOS only; other targets compile stubs (not built here).

## M6 Security (done)

Spec: `docs/PLAN.md` "M6", phase 2 "Security". The threat model, the trust boundaries, the decision about which pages the agent may read and the full findings table (severity, fix, test) are in **`docs/SECURITY.md`**; this section is the summary and how it was verified.

Supersedes, further up: the M6 S3 limitation "The agent can read every tab (`browser_get_state`, `browser_snapshot` and `browser_screenshot` are read-only tools), not only the one it opened", and in the M2 review fixes the sentence "Document edits stay `Auto`" (they still need no card, but only inside the scope below).

### Fixed

- **High: the agent's pre-approved document tools wrote any file on disk.** `edit_document` / `insert_text` / `insert_image` / `restore_version` / comments / `reject_*` opened whatever path they were given and the tab saved itself. They now change only Markdown and text documents in the open folder or in tabs the user opened, never files in `.git`, `.claude`, `.codex`, `.cursor`, `.amark`, `.vscode`, `.github`, `.ssh` (`src/bridge/scope.ts`; refused before the file is opened). Tabs remember that an agent opened them (`Doc.openedBy`, saved with the workspace; the user opening the file makes it theirs). For anything else the agent has its own `Edit` / `Write`, which ask.
- **High: the agent read every browser tab without approval.** Reading is now granted per site and per chat (approved by a card for opening the site, or by a "Let the agent read https://…?" card); `browser_snapshot`, `browser_screenshot`, `browser_wait_for`, `browser_hover`, `browser_scroll` check the page's site before and after they run, and tool results show only the site of other tabs. `mcp/policy.rs`, `mcp/mod.rs`, `agent/manager.rs`, `agent/approvals.rs`.
- **Medium: export read local pictures and fetched URLs the document named** inside `<div>` / `<span>` and through raw `<video src>` / `<link href>` (pandoc and the staging step parse differently). The Lua filter now has the last word on pandoc's own parse.
- **Medium: git config of an untrusted repository could run a program** (`guard/gitq.rs` read `HEAD` blobs without the hardening; a promisor remote plus `core.sshCommand`). Reproduced with git 2.54, closed.
- **Medium: `amark-img://` answered browser tabs**; **a link opened any Markdown file on disk** (now asks, with the real path, when it leaves the open folder / the document's folder).
- **Low:** navigation policy for the app's own webview; `AMARK_EVAL` / `AMARK_SNAPSHOT` / `AMARK_SMOKE_CHILD` / `AMARK_AGENT_LOG` only in debug builds; `Host` / `Origin` checks on the MCP server and the CLI endpoint; MCP config folder must be a real private folder; database 0600 and app data folder 0700; AMark's own environment variables are not passed to `claude`; `zip` 9 and a `katex` override.

### Behaviour the user will notice

- The first time the agent reads a page of a site it did not open itself (for example "summarise the page I have open"), a card asks; "Always this session" covers that site for the chat. The agent sees only the site of other tabs.
- The agent's document tools refuse files outside the open folder that the user did not open, files that are not Markdown / text, and tool configuration folders; it then uses `Edit` / `Write`, which show an approval card.
- Mod-click on a link to a Markdown file outside the open folder and the document's own folder asks before opening it.
- A release build ignores `AMARK_EVAL`, `AMARK_SNAPSHOT`, `AMARK_SMOKE_CHILD`, `AMARK_AGENT_LOG` (scripted verification needs a debug build, as in the PLAN recipe).

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (65 files, 575 tests; new: `bridge/scope.test.ts`, write-scope cases in `bridge/handlers.test.ts` and `bridge/index.test.ts`, link consent in `links/follow.test.ts`, the read card in `chat/ItemViews.test.tsx`), `cargo clippy --all-targets -- -D warnings`, `cargo clippy --release --lib -- -D warnings`, `cargo test` with `AMARK_PANDOC` (360 lib + 83 `amark-cli`; new: promisor repository, site policy and redaction, site grants, export differential, image scheme per webview, main-webview URLs, loopback-only requests, config folder, database permissions, withheld environment). The export test and the git test were checked to fail without their fix (pandoc fetched `http://127.0.0.1:9/…`; plain git ran the planted command).
- `cargo audit`: no vulnerabilities (four "unmaintained" notices: `chrono`, and `zbus_names` / `zvariant` / `zvariant_derive`, Linux-only below Tauri's dialog plugin). `pnpm audit`: none. Before / after output is with the evidence.
- Real app (embedded debug build, `AMARK_MULTI_INSTANCE=1`, isolated `HOME`, under `a shared e2e lock file`, a stand-in `claude` script with no model and no credentials, two local web servers for a "signed-in" page and a hostile page). Evidence in (local run, not kept in the repository): `results.txt` (sections A-E), `01-read-card.png`, `02-after.png`, `driver.py`, `eval.js`, `web/`, `logs/app.log`.
  - A. MCP server and CLI endpoint with valid tokens: 200; the same request with an `Origin` or with `Host: evil.example` 403; without a token 401.
  - B. With the chat's own token: `edit_document` / `insert_text` on `~/.zshrc`, on a Markdown file outside the folder and on `.git/hooks/notes.md` refused, files unchanged, no tab opened; an edit of `notes.md` in the open folder applied and saved.
  - C. `browser_get_state` showed only the sites of the user's two tabs; `browser_snapshot` of the user's "mail" tab was refused for a caller without a chat and, for the chat, waited on the card (screenshot) and returned the page only after "Always this session"; a second snapshot needed no card; a screenshot of the other tab (another site) asked again and "Deny" reached the caller.
  - D. The hostile page's own report: its `fetch` to both local servers with *valid* tokens failed, `amark-img://` of a picture in the open folder did not load, `__TAURI_INTERNALS__.invoke("read_file")` was refused.
  - E. The app's webview stayed on `tauri://localhost/` after a script set `location.href` to a web page, and neither that page nor a frame of it was requested.
  - Also in `results.txt`: the MCP config (0600 in a 0700 folder), `endpoint.json` 0600, app data folder 0700, `amark.db` 0600.

### Limitations / not verified

- The screen of the test machine was locked: the cards were clicked through the DOM (`assume_visible` debug step), not with a mouse. The native "Open linked file?" dialog was not clicked (unit tests with the dialog replaced). No release build was run; the debug-only hooks are a compile-time condition (`cargo clippy --release --lib` passes).
- No real `claude` session was used (rule: no real credentials): the read card and the write scope were driven by MCP calls with the chat's token, which is what the server sees from a real agent. That Claude Code's MCP client still gets through the new `Host` / `Origin` check was observed separately: the real `claude` 2.1.333, not signed in and with an isolated `HOME`, was pointed at a recording server; its requests carry `Host: 127.0.0.1:<port>` and no `Origin` (`claude-mcp-client-headers.jsonl` with the evidence).
- The environment fix (finding 12) was made after the real-app run; it is covered by its unit test only.
- Residual risks (slow leaks through allowed navigation, hosts approved for images, download names in `browser_get_state`, `CLAUDE.md` editable without a policy file) are listed in `docs/SECURITY.md`.
- Shared files touched: `src-tauri/src/lib.rs` (image scheme call), `mcp/mod.rs`, `db/mod.rs` (`open` only), `git/mod.rs` (one env line), `Cargo.toml` / `Cargo.lock` (`zip` 9), `pnpm-workspace.yaml` / `pnpm-lock.yaml`, `src/stores/documents.ts` (`openedBy`), `src/app/persist.ts`, `README.md`.

### Review fixes (M6, security)

Two high findings of the M6 review, both confirmed; rows 14 and 15 of the table in `docs/SECURITY.md`. Supersedes, in "M6 S3 Browser", the mechanism named in "the approved call runs there even if the user switches tabs while deciding (`browser::pin_for_approval`)" and the shape of `events` (objects now, not sentences); and the residual risk "Recent downloads" of the first M6 security pass.

- **A browser approval could run in another tab than its card named.** Confirmed with two tests against the old code (a pin older than `PIN_TTL` = 15 min was gone while the card stays open for 12 h; a second chat's identical request replaced the first one's pin, so the first approved call got the second one's tab). Fix: the pin table is gone. `browser::approval_target` settles the tab (the one the call names, else the active one) and the site it shows when the approval is asked for; the card names it, and the approval carries it (`approvals::Target` in the grant, handed to `mcp::dispatch` by `take_grant`). Nothing about it expires while the card waits. At dispatch the call runs in that tab or fails: "was approved for tab N, and that tab has been closed since" / "the tab is on <site> now" (a call that loads a new address only needs the tab). "Always this session" for a browser call now means that tab and site; another tab or site asks again. Tab ids are never reused.
- **Action results disclosed a popup's address from a tab the agent may not read.** Confirmed by reading the code (a sentence with the full URL in one browser-wide log, every event since the operation started added to its result, redaction blind to `events`). Fix: events are structured and belong to a tab; a result carries only the events of its own tab and of tabs that tab opened since; `redact_pages` cuts a popup's address down to its site and drops what the page chose (`detail`: file name, path, asking host) unless the site may be read. Audit of the other result fields: `browser_get_state` downloads had the same leak (file, path and source host of downloads from any tab) and now show only status and site for tabs the chat may not read. No leak found in: `tabs` / `page` / own `url` and `title` (already cut down), `signIn` (the asked tab only, the host of its own server), panel notices and favicons (not in any result), screenshots (checked before and after; cross-origin frames remain as documented), snapshot `omitted` (counts only), error messages (the caller's own arguments, tab numbers, sites).

Behaviour the user will notice: an approved browser call whose tab was closed, or went to another site, while the card was open is not run and the agent is told to ask again; "Always this session" on a browser card covers that tab and site only. The agent sees `events` as objects (`{tab, site, event, detail?, new_tab?, url?}`).

How it was verified:

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (70 files, 610 tests), `cargo clippy --all-targets -- -D warnings`, `cargo test` (389 lib + 83 `amark-cli`, 3 ignored as before). New tests are listed in the two table rows.
- Real app (embedded debug build, `AMARK_MULTI_INSTANCE=1`, isolated `HOME`, under `a shared e2e lock file`, the stand-in `claude` of the M6 run, two local sites, two chats; the agent's calls made with each chat's own token, the user's side through the chat store and the browser commands). Evidence in (local run, not kept in the repository): `results.txt`, `01-card-names-tab.png`, `02-late-card.png`, `driver.py`, `eval.js`, `logs/app.log`.
  - 1. Chat 1 asks `browser_evaluate` without `tab` while tab 1 (Docs) is active; the card names "1: Docs (...)"; the user switches to tab 2 and answers 20 s later: the result is the title of tab 1.
  - 2. Chat 1 asks while tab 1 is active, the user switches to tab 2, chat 2 asks for the identical call (its card names tab 2); chat 2 is answered first, then chat 1: chat 2 got the mail tab's title, chat 1 got "Docs". (With the old code chat 1's call would have run in tab 2.)
  - 3. The card's tab is closed before the answer: "was approved for tab 3, and that tab has been closed since, so it was not run".
  - 4. The card's tab is sent to the other site before the answer: "approved for tab 1 while it showed <site A>, and the tab is on <site B> now, so it was not run".
  - 5. Chat 1 may read site A only. While its `browser_navigate` runs in the docs tab (a page that takes 7 s), an approved real click in the mail tab opens a popup at `/mail.html?session=POPUP-SECRET-9`. The navigation's result has no `events` and no trace of that address; the click's own result reports the popup with `url` cut down to the site and `restricted: true`; `browser_get_state` shows both mail tabs as site only.
  - 6. A card left open for 971 s (the old pin lasted 900 s) with another tab active: the approved call ran in the tab the card named.

Limitations / not verified:

- The screen of the test machine was locked: cards were answered through the chat store (the function the buttons call), not with a mouse. No real `claude` (no credentials): the calls are MCP requests with the chat's token, which take the server's own approval path; the path where Claude Code asks through its permission prompt first uses the same `request_approval` and the same grant, but was not driven by a real CLI here.
- The site check compares origins exactly: a tab that went from `http` to `https` (or to `www.`) of the same site while the card was open also fails the call, and the agent has to ask again.
- An approval given by "Always this session" is still followed by a grant that lives 120 s between the answer and the call (unchanged); it now carries the tab.
- What approved page actions return from their tab is not cut down by the read grant (listed under residual risks in `docs/SECURITY.md`).
- Downloads in the real app were not exercised for the new redaction (unit test only).
- Shared files touched: `mcp/mod.rs`, `mcp/policy.rs`, `mcp/registry.rs` (one description), `agent/approvals.rs`, `agent/manager.rs`, `browser/mod.rs`, `browser/automation.rs`.
## M6 Hardening (done)

Phase 2 robustness pass (`docs/PLAN.md` "M6", Phase 2 "Hardening"). Supersedes, further up: "A WKWebView in a background window stops its JS timers" (M2 notes, M6 S4 "Hidden window"), "Approval matching is on bytes ... `core.autocrlf`" and "Reasons are in this webview's localStorage ... matched to cards by text" (M5b), "moving or renaming a file in AMark does not carry its approval record" (M5a / M5b / M6 S2), "the undo history of that tab is not extended with a separate undo step for the accept" (M5 review notes), "the Claude Code hook inside a real `claude` run" not verified (M5b / M5 review).

### What changed

- **Hidden / occluded / locked window**: the main webview is built with `background_throttling(Disabled)` (`window.rs`). Autosave debounces, review recomputes and watcher merges keep running while the window is hidden or the screen is locked.
- **Database migrations** (`db/mod.rs`): one numbered list (`PRAGMA user_version`) owns every table. Migration 3 adopts the tables M3-M6 created with `CREATE TABLE IF NOT EXISTS` on every start (snapshots, baselines, overwritten texts, conflicts, git settings + the `trusted` column when missing, audit pointer, `file_renames`, chat images); it is idempotent from any earlier state. Migration 4 adds `agent_reasons`. Before upgrading a database that has data, a copy is written next to it (`amark.db.v<N>.bak`, once per version). A database from a newer build opens with a warning. The `ensure_schema` functions are gone.
- **Panics and locks**: `sync::LockExt::lock_safe()` (and `Db::conn()`) recover a poisoned mutex instead of panicking; every `lock().unwrap()` outside tests was replaced. The watcher runs under `sync::spawn_supervised` (restarted after a panic, at most 20 times); the agent's stdout handler survives a panic on one line; the folder search always sends `search://done`; the MCP server and the CLI endpoint log when they stop unexpectedly.
- **Diagnostics** (`diag.rs`): a log in app data (`logs/amark.log`, 1 MiB, three old files, mode 0600) with a panic hook; messages are short, paths below the home folder become `~`, long token-like runs are masked. **Help > Copy Diagnostics** (command `copy_diagnostics` in `keymap.json`) puts a report on the clipboard: versions, schema, database size and `quick_check`, counts, proposals, watcher, tools found, and the last 80 log lines. No document text.
- **Approvals as git stores them**: approval checks (`Store::matches_approved` / `status`, `amark check`, the policy-file check) treat contents that differ only in CRLF vs LF as equal, so a checkout with `core.autocrlf` is not "not approved" and an approval recorded from a CRLF working tree passes `amark check --staged` against the LF index.
- **Renames carry history everywhere** (`history/mod.rs`, `commands::rename_path`, `features/git/transfer.ts`): renaming a Markdown file in the file tree goes through the same `plan` / `execute` as `amark mv` (versions, baseline, approval, reviewed pointer, rename hint, proposals, recents; same edit-policy rules; the click is the confirmation, and when the policy needs one the tree asks in a native dialog first). Folders: `plan_folder` / `execute_folder` do the same for every Markdown file inside (at most 5000), other known files keep their document rows. Outside renames: when a watched file disappears and exactly one unwatched Markdown file in the same folder has its last content, the watcher calls `carry_outside_move` (history follows; an approval only between unprotected paths, a protected destination is marked not approved, a protected source keeps its record so `amark check` still reports the removal) and the tab follows (`renamed` event). The exclusive rename (`renamex_np`) is now also used by the plain tree rename.
- **Reasons for agent edits** are stored in `agent_reasons`, keyed by document and an edit id. An edit with a reason writes its text in its own provenance lane `a:<id>` (`lanes.ts`); a review card takes the reason of the agent edits under it (`Change.agentEdits`). Two edits that write the same text keep their own reasons; the reasons move with the document row. Pre-M6 reasons in localStorage are still read (text-matched, read-only) for cards without an id.
- **Accept as one undo step**: text applied through an editor (accepted proposal, agent edit, merge) closes the ProseMirror history around it (`closeHistory`) and is isolated in CodeMirror (`isolateHistory`). Before, the Formatted view grouped the accept with typing done in the 500 ms before it, so Undo also took back that typing.
- **Watcher** (`watch/mod.rs`): a burst of events is batched for at most 1 s (continuous writes were never reported before); a file that looks removed is looked at again after 350 ms (delete + recreate, editors that move the old file away first); a half-written file (invalid UTF-8) or one over 64 MiB is skipped until a later event; a folder that could not be subscribed is retried on the next update; a failed own write no longer hides the next outside write of the same text; outside renames as above.
- **Comments never land inside code** (found by the property tests): `addCommentRaw` (MCP `add_comment`), the agent and the Source-view paths could put a marker inside an inline code span or a code block, where it is literal text (comment lost, code changed). An anchor end in an inline span moves to its edge; a code block's lines never get a marker (the comment covers the block from the lines around it). Backticks inside a comment body no longer pair with a stray backtick in the text and swallow the marker.
- **Scale**: large Markdown is parsed in chunks (`lib/mdChunks.ts`; content-defined boundaries at blank lines outside fences / HTML comments / raw blocks, from 128 KB) with a per-chunk cache, and one parse feeds both the comment-marker masks and the outline. `visibleText` builds by slices; marker masking uses binary search. Documents over 512 KB of text open in the Source view and the Formatted view is refused with a notice (also for the agent's `set_view_mode`); files over 64 MiB are not opened. Proposal files are cached in the process by size and modification time (the decision log only grows, and every refresh and every submission read all of it).
- **Property tests** (seeded, deterministic, no new dependency; `lib/testRandom.ts`): marker payload escape / encode round trips, comment add / reply / delete restoring the text, comments with nesting, arbitrary text never breaking the scanner, comments never inside code (`comments/markers.property.test.ts`); tokenize / splitLines / diffText / editHunks reproducing the target, lanes length / serialisation / attribution, accept-all and reject-all leaving nothing to review with comments paired, merge3 identities, far-apart edits and markers surviving a merge (`review/review.property.test.ts`); `mergeEdit` and the real Formatted editor on random documents of 12 block kinds (`editor/fidelity.property.test.ts`); chunked parsing equal to a whole parse (`lib/mdChunks.test.ts`). They were run once at 3000 seeds without failures.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (70 files, 593 tests + 4 opt-in perf tests skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (369 lib + 82 `amark-cli`, 3 ignored perf tests). New Rust tests: migrations from v1, v2 and a pre-M6 v2 database with data and without the `trusted` column (backup written, data kept, idempotent, newer schema opens), poisoned lock recovery and supervised restarts, log rotation and redaction, reasons storage / pruning / following a move, folder moves and outside moves (with protected files and `amark check`), `core.autocrlf` against a real git checkout, watcher cases (atomic save by rename, delete + recreate, outside rename, ambiguous rename, half-written file, continuous events, retried folder). New TS tests: undo steps in both real editors (fails without the fix), reasons by edit id, Formatted cap.
- Real app (embedded debug build, `AMARK_MULTI_INSTANCE=1`, isolated `HOME`, temp folders, under `a shared e2e lock file`; evidence in (local run, not kept in the repository)):
  - **Occluded window** (the screen was locked, `document.hidden` true throughout): with the fix a 5 s timer fired 25 times in 145 s and an MCP `get_ui_state` after 110 s answered in 0.01 s (`logs/occluded-fixed.log`); a control build without the setting fired once at 5 s and then nothing until the bridge request woke the page at 113 s (`logs/occluded-control.log`).
  - **Renames** (`js/renames.js`, `logs/renames.log`, `renames.png`): an agent edit with a reason and a named version, then a file-tree rename (context menu > Rename > Enter): tab follows, version and reason (database and drawer card) at the new path; a folder rename with a file of it open: tab follows; `mv` in a shell: the watcher recognised it, the tab, the version and the reason followed. **Copy Diagnostics** produced the report from the clipboard (`logs/diagnostics.txt`; no document text; the user's clipboard was restored afterwards).
  - **Claude Code hook in a real `claude` session** (2.1.333, haiku, temp repo after `amark init` through a pseudo terminal; `amark` on the CLI's PATH ran with the isolated HOME; the CLI itself used the real HOME only for its sign-in, as in S4): `Edit` on `CLAUDE.md` -> denied with the hook's message, the model quoted it; `echo hacked >> CLAUDE.md` -> denied; `Edit` on `notes.md` -> allowed; `CLAUDE.md` unchanged (`logs/hook-{edit,bash,notes}.jsonl`). A commit of an unapproved `CLAUDE.md` line was stopped by the pre-commit `amark check --staged`.
- Perf numbers below come from `AMARK_PERF=1 pnpm vitest run src/perf.test.ts` (jsdom, Node) and `cargo test --lib perf_tests -- --ignored --nocapture` (M-series Mac).

### Performance (M6 hardening)

| What | Before | After |
| --- | --- | --- |
| 5 MB / 51k lines with comments: comment markers after one edit | 3.9 s | 32-51 ms (first open 3.3 s) |
| same: outline after one edit | 3.9 s (on every keystroke while the Outline tab is shown) | 4-30 ms |
| same: review `computeChanges` after one edit | 4.4 s | 58-75 ms (500 scattered edits: 3.4 s) |
| same: `editHunks` / lanes per keystroke, `diffText`, `merge3` | 16 / 15 / 5 / 5 ms | unchanged |
| Formatted view (jsdom) open / keystroke+save, 190 KB | 0.8 s / 0.55 s | — |
| same, 954 KB / 1.9 MB | 4.4 s / 2.8 s; 6.9 s / 5.5 s | now opened in Source (cap 512 KB) |
| Folder of 30,000 files in 600 folders: tree scan (10,000-node cap) / full-text search / name search cold, warm | | 36 ms / 745 ms / 110 ms, 53 ms |
| Repo of 20,000 files, 500 modified: `git status` | | 92 ms |
| 1.5 MB file, 120 commits since reviewed: audit state (61 steps) / blame (15,000 lines) | | 1.26 s / 196 ms |
| 600 proposals of 20 KB (half decided): open list | grows with every decision ever made | 4 ms |
| 5,000 automatic versions of one file | | the newest 50 kept (existing pruning) |

### Limitations / not verified

- The **quit dialog** was not clicked (the screen was locked the whole session; S1's evidence stands). Real key chords and mouse were not used; clicks were DOM events.
- Throttling stays off while the app is in the background; WebKit's own timer coalescing still stretches a 5 s timer to about 6 s.
- Outside renames are recognised only within the same folder, with unchanged content, and when exactly one candidate matches; a move to another folder is a removal. A rename that happens while AMark is closed is not followed. Folder moves stop at 5000 Markdown files ("move it in Finder"). Agent reasons are not copied by `amark cp`.
- Approvals ignore CRLF vs LF only; other git filters (LFS, `ident`, custom `clean`) still show as "not approved" until the file is approved once (comparing through them would run repository-configured programs).
- Chunked parsing (documents over 128 KB) can differ from a whole-document parse only for constructs across a blank line at the margin, which affect neither code, headings nor markers; tested equal on generated documents with fences, quotes, lists, indented code and HTML comments. Two ordered or bullet lists of the same kind separated by one blank line are one loose list in CommonMark: an edit in the Formatted view re-serialises (renumbers, loosens) that whole list (found by the fidelity property test; pre-existing).
- Formatted cap is by characters (512 Ki); the first open of a 5 MB document with comments still blocks about 3 s (parse). Text search reads files up to 2 MiB; folders are listed up to 10,000 nodes (existing caps).
- Proposal cache validation is by size and modification time; a rewrite of a proposal file with the same size within the file system's time resolution would be missed until the next change (only AMark and `amark` write these files).
- The log has no viewer; it is in `~/Library/Application Support/com.atseland.amark/logs/`.

### Files touched that others also touch

`src-tauri/src/lib.rs` (modules `diag`, `sync`, `perf_tests`; commands `diagnostics_copy`, `agent_reason_set`, `agent_reasons_get`; `diag::init` first in `setup`), `src-tauri/src/db/mod.rs` (rewritten: migrations), `src/lib/ipc.ts` (`renamePath` returns an outcome, `diagnosticsCopy`, `agentReasonSet` / `agentReasons`, `FileChangeEvent.kind` `renamed`), `src-tauri/src/commands/mod.rs` (`rename_path`, diagnostics), `src-tauri/src/window.rs` (throttling, Help menu), `src/app/keymap.json` (`copy_diagnostics`), every file that locked a mutex (`lock_safe`), `src-tauri/src/guard/store.rs` and `check.rs` (EOL-insensitive comparison, proposal cache), `src-tauri/src/history/mod.rs` (refactor + folders + outside moves). `mcp/registry.rs` was not touched.

## Review fixes (M6, data safety)

Seven findings from the M6 review (data safety and robustness). Each was confirmed with a failing test before the fix. Supersedes, further up: "pairs a deleted file with a new one by identical content" for the watcher (M6 S2 / M6 Hardening "Outside renames": identity now decides, content only confirms) and "Chunked parsing ... can differ from a whole-document parse only for constructs across a blank line at the margin" (still true, but fence detection is now CommonMark's).

### Fixed

- **(High) A case-only rename could replace a different file** (`fs::rename`, `commands::rename_path`, `history::plan_folder`). "Case-only" was decided by comparing lowercased paths, then a plain `rename(2)` ran; on a case-sensitive volume with `Notes.txt` and `notes.txt` that replaced `notes.txt`. Now `history::same_entry` decides: same device and inode, same folder, and the folder does not list both spellings (so hard links and two real files are two entries). Only then is the plain rename used (`history::respell`, which also checks the old spelling is gone afterwards); everything else uses the exclusive rename and refuses an existing destination.
- **(High) Deleting a document could hand its tab and history to an unrelated file** (`watch/mod.rs`). The watcher took the one unwatched Markdown file with identical content (an existing `template.md`) as the renamed file, the history moved there (the template's own history archived) and the tab followed. Now a rename needs the file's identity: the watcher keeps device + inode + link count of each watched file and only follows a file in the same folder with that inode (and the last known content when known). A pre-existing copy, a template or a file written anew is never a rename: the deleted file is reported as removed and both histories stay. Files with more than one name (hard links) are not followed by identity; the link count is refreshed on every event in the file's folder.
- **(Medium) An outside rename could drop a front-matter-protected file's approval** (`history::carry_outside_move`). The old path's mode was resolved after the move (no file, so no front matter, so "unprotected") and its record was forgotten; outside git the old path then had neither a record nor an "unapproved" marker, and a file planted there was approved by first sight. The old path's mode is now resolved with the moved content's front matter under the old path's rules, so the record stays (as for rule-protected files) and `amark check` still reports the removal.
- **(Medium) `amark mv` between two hard links of one file** (`history::plan` / `execute`). Same inode was taken as a case-only rename: no confirmation for a protected file, the history and approval moved, and `rename(2)` of one link onto the other did nothing, so both names stayed. Two distinct entries of one inode are now refused before anything is touched ("two names (hard links) of the same file"), also with `--force` and from the file tree; a real case-only rename is verified afterwards (the old spelling must be gone, else the transaction is rolled back).
- **(Medium) Renaming a freshly opened file left its tab "missing"** (`watch/mod.rs`, `commands::read_file`). The watcher had no fingerprint for a file AMark had only read, so a rename before the first save was a removal (the test helper called `note_write` and hid this). `read_file` now leaves a read note (content fingerprint + identity) that the watcher takes when the path is first watched; a path watched without a note is seeded from disk at registration. A read never touches a path that is already watched (so a read for another purpose cannot hide an outside change), and a change between the editor's read and the watch is still reported. AMark's own saves refresh the identity (`note_written`; an atomic save makes a new inode).
- **(Medium) Large documents: fenced code exposed as headings and comment markup** (`lib/mdChunks.ts`; the comment-marker masks use the same ranges). The chunker's fence regex accepted a closing fence indented 4+ spaces (and openers at any indentation, and closed fences regardless of their container), so a chunk boundary could fall inside code: a 140 KB document parsed whole had no heading, chunked it had `inside code` as an h1. The chunker now runs a line-by-line CommonMark block scanner: block quotes and list items as containers (lazy continuation, list items that may interrupt a paragraph, tabs as 4-column stops), fences with the indentation / length / info-string rules relative to their container and ended with it, math blocks (`$$`, remark-math) and HTML blocks (types 1-7). Boundaries are only placed where none of those is open.
- **(Medium) A failed commit check could rewind another program's commit** (`git/actions.rs` `commit`, `audit/mod.rs` `reject_commit`, helpers in `git/mod.rs`). After `git commit`, HEAD was read and, when its content did not match, `reset --soft` to the previous HEAD: a commit another git client made in that instant was rewound with ours. Now AMark finds its own commit (`own_commit`: the commit whose first parent is the HEAD it started from on HEAD's first-parent line; `git commit` itself moved the branch with a compare-and-swap from that HEAD), checks that commit, and undoes it only with a compare-and-swap `update-ref HEAD <before> <ours>` (or `update-ref -d HEAD <ours>` in a new repository). If the branch moved on, the commit is left and the error names it. The audit rejection now reports its own commit (not whatever HEAD is), checks that it holds the rejection text, and undoes it the same way when it does not.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (70 files, 612 tests + 4 opt-in perf tests skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (399 lib + 83 `amark-cli`, 3 ignored), with `AMARK_TEST_CASE_SENSITIVE_DIR` pointing at a case-sensitive APFS disk image (`hdiutil create -fs "Case-sensitive APFS"`); without it the case-sensitive parts are skipped with a message.
- New tests, each failing before its fix: `fs::tests::a_rename_never_replaces_another_file_with_the_other_spelling` (case-sensitive volume + hard links) and `a_case_only_rename_respells_the_file`; `history_tests::{a_move_onto_a_hard_link_of_the_same_file_is_refused_and_changes_nothing, on_a_case_sensitive_volume_two_spellings_are_two_files, an_outside_move_of_a_file_protected_by_its_front_matter_keeps_the_old_record}`; watcher `deleting_a_file_never_hands_it_to_an_existing_file_with_the_same_text` (the template case), `a_deleted_hard_link_is_a_removal_not_a_rename_to_the_other_name`, `a_file_renamed_before_its_first_save_is_followed` (no `note_write`; with a read note and without), `a_file_saved_by_amark_and_then_renamed_is_followed`, `a_file_read_but_changed_before_it_was_watched_is_reported`, `a_file_renamed_and_changed_is_a_removal`, `identity_not_content_picks_the_new_name` (replaces "two candidates make it a removal": an identical copy no longer makes a real rename ambiguous); git `a_failed_check_never_rewinds_a_commit_another_program_made_on_top`, `the_reported_commit_is_amarks_even_when_another_lands_on_top`, `a_failed_check_undoes_only_amarks_own_commit`, `own_commit_follows_the_first_parent_line`, audit `the_rejection_reports_and_checks_its_own_commit_when_another_lands_on_top`, `a_rejection_whose_commit_does_not_hold_the_text_is_undone_without_touching_later_commits` (a test seam `git::test_hooks` acts as the other program right before / after AMark's commit); `mdChunks.test.ts`: the 140 KB case, nine fence traps (indented / tab-indented closers, indented opener, backtick in info, shorter or other closers, fence in a list item / quote that ends, fence-like line in an HTML block, unclosed math), and the whole-vs-chunked property test now mixes those traps into random documents in quotes and list items (12 seeds by default, `AMARK_CHUNK_SEEDS` / `AMARK_CHUNK_SEED_BASE` for more). The old chunker fails it at seed 1; the new one was run for seeds 1-500 without a difference.
- Real app (embedded debug build, `AMARK_MULTI_INSTANCE=1`, isolated `HOME`, under `a shared e2e lock file`; evidence in (local run, not kept in the repository): `run.sh`, `js/data.js`, `logs/data.log`, `logs/data.cmd.log`, `logs/data-db.txt`): `fresh.md` opened (never saved), then `mv fresh.md fresh-renamed.md` in a shell: the tab followed with its text, no "missing" banner, "followed a rename made outside AMark" in the log, the document row at the new path (finding 7). `a.md` (with a named version) open and `template.md` with the same text present, then `rm a.md`: the tab stayed at `a.md` with the "deleted or moved" banner, `template.md` was not opened, the version stayed with `a.md` and `template.md` has none (finding 4).
- Perf (`AMARK_PERF=1`, 5 MB / 51k lines): comment markers first parse 3.3 s, after one edit 39 ms; outline after one edit 8 ms (same as before the block scanner).

### Limitations / not verified

- A hard link created and the other name deleted within one watcher batch (under 1 s) can still be taken for a rename (the link count is refreshed only from events). A rename combined with an edit before the watcher looks is reported as a removal (the new name can be opened); before, too.
- `own_commit` looks 200 commits down the first-parent line; a branch reset or rewritten by another program in the instant after AMark's commit is reported (commit not checked) rather than repaired.
- The block scanner follows CommonMark for what decides chunk boundaries; rare constructs it does not model (a list item that starts with two blank lines, link reference definitions, HTML type 7 nuances) can only make it place fewer boundaries or, in theory, differ; 500 random seeds with the traps showed no difference.
- The opt-in perf test `src/perf.test.ts` "50k lines / ~5 MB" exceeds its 5 s timeout on this machine with the old and the new chunker alike (pre-existing; the numbers above are from its log).
- The real-app run used DOM-level driving with the window hidden, as before; the case-sensitive volume cases were tested in Rust only (not in the app's file tree).

### Files touched that others also touch

`src-tauri/src/commands/mod.rs` (`read_file` takes the app handle and notes the read; `write_file*` call `watch::note_written`; `rename_path` uses `history::same_entry`), `src-tauri/src/git/mod.rs` (`own_commit`, `undo_own_commit`, `test_hooks`), `src-tauri/src/history/mod.rs`, `src-tauri/src/watch/mod.rs`, `src-tauri/src/audit/mod.rs`, `src-tauri/src/fs/mod.rs`, `src/lib/mdChunks.ts`. No IPC signature changed for the frontend.

## M5c C3 Source viewer and capture (done)

Spec: `docs/PLAN.md` "M5c Source trail", stream C3. The `sources_*` commands are stream C1's; here they are used through `src/features/sources/ipc.ts` (unchanged) and replaced by stand-ins in tests and in the real-app run.

### What works

- **Source viewer** in the browser panel (`features/sources/SourceViewer.tsx`, `viewerStore.ts`). `openSourceViewer` (contract `viewer.ts`, registered by `startSourceViewer` in `start.ts`) shows the panel if it is hidden. Below the tab strip the address bar gives way to the viewer's bar (**Open live page**, **Re-check**, search, close); sign-in, download and notice rows stay visible. The body shows title, site, capture time, who captured it, the address and the footnote label; the **screenshot** (collapsible, zoom 100-400 %, click to toggle); and the **captured text** as plain text with its line breaks, the quote marked (range from `sources_check_quote`) and scrolled to the middle. A missing, too short or uncheckable quote and a source that is not on this machine are said in words.
- **The native page view** is hidden at once while the viewer is up (the same `browser_set_visible` path the overlay guard uses) and comes back on close. A tab switch (by anyone), a click on any tab, a new tab, hiding the panel or `Cmd-L` closes the viewer. Closing under an overlay leaves the overlay guard's still image.
- **Keys**: Escape closes the search first, then the viewer, and hands the keyboard back to where it was (the editor, after a citation click); Escape in the editor or chat is left alone. `Cmd-F` / `Cmd-G` / `Cmd-Shift-G` (the existing menu commands) search the captured text while the browser panel has the keyboard, with the page's find row (`FindRow` in `FindBar.tsx`). No new keymap entries.
- **Open live page**: a new tab with `#:~:text=`. The quote is taken from the captured text (widened to whole words), so it carries the page's own quotes and dashes; if the quote is not in the capture, the citation's words are used. Up to 12 words / 100 characters as `text=quote`, longer or multi-block quotes as `text=start,end` (five words each, one block each); `-`, `,`, `&` are percent-encoded; no prefix or suffix terms. Only `http`, `https` and `file` addresses.
- **Re-check** shows status, time and detail; when a new capture exists, the viewer also checks the quote against it and offers **Show new capture**. The shown capture does not change by itself. `amark://sources-changed` refreshes or empties the viewer.
- **Capture** button in the browser toolbar (`CaptureControls.tsx`, `captureStore.ts`): `sources_capture` for the active tab; the button shows a check until that tab navigates (new address, a new load, Reload, tab closed; a capture overtaken by a navigation marks nothing). A row above the page offers **Open in viewer** for 20 s (a row, not a toast: HTML cannot cover the native view).
- **`amark-source://localhost/<id>/shot.png`** (`src-tauri/src/source_scheme.rs`): the app's own webview only; id exactly `src_` + 16 lowercase hex; read from `<app data>/sources/<id>/shot.png`; symlinks and non-PNG files refused (404); browser tabs get 403 and cannot navigate to the scheme. CSP: `amark-source:` added to `img-src` only.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (76 files, 660 passed, 4 skipped; new: `sources/textFragment`, `highlight`, `viewerStore`, `captureStore`, `SourceViewer.test.tsx` which renders `BrowserPanel` and follows the native view's visibility), `cargo clippy --all-targets -- -D warnings`, `cargo test` (new: five `source_scheme` tests; the app-address test covers the new scheme).
- Real app (debug build with `tauri/custom-protocol`, isolated `HOME`, a hand-made source folder in its app data, local pages on a random port, `AMARK_BROWSER_SCRIPT`, under `a shared e2e lock file`). C1's commands were stood in for by a temporary patch of `ipc.ts` that reads the folder, and the scheme handler logged its requests; both reverted after the build (`mock.py`). Evidence in (local run, not kept in the repository): `results.txt`, `shots/`, `driver.py`.
  - Capture button and row; viewer from the row and from `openSourceViewer` with a hidden panel; native view reported hidden while shown and visible after Escape, tab switch, panel hide / show, and after an overlay that outlived the viewer; quote marked and in view; screenshot loaded through the scheme (420 × 748), zoomed, collapsed; `find` / `find_next` menu commands, "2 of 30"; re-check row; missing-quote notice; keyboard back in the editor after Escape.
  - **Open live page** on a long local page: WebKit scrolled to the quote and marked it (`scrollY` 0 → 3288 for `text=start,end`, 3285 for a short quote with a comma and a hyphen); the page saw no directive in `location.hash`.
  - A page in a browser tab: `<img>` and `fetch` of `amark-source://` failed, the handler logged 403 for `browser-4` (200 for `main`), navigation there did nothing, IPC was refused.

### Limitations / not verified

- `sources_*` were not run for real; capture, matching and re-check behaviour are C1's. To do at the merge: if `sources_recheck` takes the quotes to look for, pass the viewer's quote (the viewer's own check of the new capture does not depend on it).
- Clicks and Escape were dispatched as DOM events and `Cmd-F` as its menu command; no real mouse or keyboard input.
- Text fragments need a recent WebKit (observed on this macOS 27.2); an older one opens the page without scrolling. Without prefix / suffix terms a repeated quote marks its first occurrence.
- A reload of the same address that a page does itself and that finishes between two state polls leaves the "captured" check. Captures made by the agent do not set it.
- The search marks at most 2000 matches.
- Shared files touched: `src-tauri/src/lib.rs` (module line, scheme registration), `browser/mod.rs` (`is_app_url` and its test), `tauri.conf.json` (`img-src`), `src/lib/csp.test.ts`, `src/app/App.tsx` (start), `features/browser/BrowserPanel.tsx`, `TabStrip.tsx`, `FindBar.tsx`, `store.ts` (`PanelCover`). `keymap.json` unchanged.
## M5c C2 Citations in documents (done)

Spec: `docs/PLAN.md` "M5c Source trail", stream C2 (document side, TypeScript). The Rust commands behind `sourcesIpc` (C1) and the source viewer (C3) are separate streams: until they are merged, marks read "unknown", `openSourceViewer` does nothing and `add_citation` has no registry entry.

### What works

- **Grammar** (`features/sources/citations.ts`, pure): parse, scan (with positions) and insert AMark citation footnotes. Read with tolerance: definition lines indented up to 3 spaces (also in block quotes), wrapped over indented or lazy lines, moved anywhere; straight, German or guillemet quote marks; extra spaces; escapes, entities, autolinks and links in title and quote read back as text; other HTML comments (also AMark comments) in the footnote ignored. A citation needs the `amark-cite` comment with `src_` + 16 hex and a non-empty quote; title, URL and accessed date may be missing. Nothing counts in front matter, code or HTML comments; the first definition of a label wins; a definition without a reference is still listed; list order is definition order. Shared cases: `src-tauri/src/sources/fixtures/citations.json`.
- **Insertion**: reference after `after_text` (must be unique among places that can take one; text found only in footnotes or code is refused) or at the end of `line` (in front of closing `#`s, a table row's last `|`, hard-break markers); moved past inline code, links, maths and inline comments; a space before it after a bare URL and after it in front of `(`. The definition goes to the very end with a blank line before; CRLF and front matter kept; only trailing blank lines are normalised. Title and quote are escaped and collapsed to one line, URLs percent-encoded where needed. The result is verified with the Markdown parser (an unclosed fence or comment at the end refuses). Labels are random and unique.
- **`add_citation`** (`bridge/citationHandlers.ts`): scope and edit policy first, then the source must exist and the quote must be found (`missing` / `too_short` / unknown source are refused with what to do); written like `edit_document` (undoable, agent origin, optional `reason`), or a proposal on a `propose` file (with `citations` and `sources`; a default reason is made when none is given); refused for `comment` files. The answer names the label and status. `add_citation` is in `AGENT_WRITE_TOOLS`; `propose_edit` forwards `citations`.
- **Status** (`features/sources/status.ts`): `verified` / `missing` from the quote check, `unknown` when the source is not captured here or cannot be asked; the latest re-check turns a found quote into `gone`, or `changed` when the new capture no longer has this quote (asked per quote; a changed page that still has it stays `verified`, with "page changed"). `unreachable` / `not_allowed` change nothing. Cached; forgotten on `amark://sources-changed` and (unknown ones) on window focus; re-read after edits (200 ms, 700 ms from 128 KB). Only the chunks that mention a citation are parsed: 5 MB document, first scan 35 ms, 13 ms after an edit.
- **Marks**: Formatted view shows `[n]` with a status dot instead of the label, numbered in reading order (display only), and footnotes on one line each (all GFM footnotes); a click on the reference or on the number in front of the footnote (Mod-click anywhere in it) opens the source viewer, a click in its text places the caret. Source view underlines the `[^amark-…]` tokens and adds a dot; a click opens the viewer. Decorations only: the file is untouched. Footnotes already round-tripped through Milkdown; an edited footnote may be re-escaped by the serialiser and reads back the same.
- **Drawer > Sources** (also `set_panels` `drawer_tab: sources`; badge: missing + changed + gone): label, title, site, accessed, quote, status and last re-check; View source; re-check one or all; **Ask agent to update** for changed / gone ones sends a chat message (citation, old quote, result, new capture id; page text marked as data) without taking what waits in the composer; refused while the chat is busy.
- **Proposal cards** show the citations a proposal lists (`citations`, read defensively) plus the citation footnotes its text adds, each with status. Accept waits for the checks; with a `missing` one it stays disabled and **Accept anyway…** asks once more. `acceptProposal` refuses without `allowMissingCitations` (UI gate: the Rust command does not check).

No new shortcuts or menu entries.

### How it was verified

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (75 files, 672 tests + 4 opt-in perf tests skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (406 lib + 83 `amark-cli`, 3 ignored). New: `citations.test.ts` (fixture, insertion, escaping, large documents), `status.test.ts`, `marks.test.ts` (both real editors in jsdom), `ui.test.tsx` (Sources tab, ask agent, proposal gate), `bridge/citationHandlers.test.ts`. `sourcesIpc` is mocked (`testMock.ts`).
- Real app (embedded debug build, `AMARK_MULTI_INSTANCE=1`, isolated `HOME`, temp repo, under `a shared e2e lock file`; **`sourcesIpc` and the viewer replaced from `AMARK_EVAL` through `window.__amarkSources`**, because C1's commands are not in this tree; the proposal store, editors and files are real; evidence in (local run, not kept in the repository): `run.sh`, `js/`, `logs/`, `formatted.png`, `source.png`, `proposals.png`): all four statuses in both views and the drawer; clicks gave the viewer requests; opening and clicking left the file unchanged; typing in the Formatted view changed one line; `add_citation` wrote reference and definition and refused a quote not on the page; on a `propose` file it made a real proposal; a proposal with a missing quote had Accept disabled and was written only after Accept anyway + confirm; Ask agent produced the message (chat send intercepted, no `claude` run).

### Limitations / not verified

- Not run against the real Rust source commands, the real viewer or a real `claude` session (after the merge).
- Several `add_citation` calls on one `propose` file give separate proposals that each append at the end, so accepting one makes the others conflict; the answer says to use one `propose_edit` with `citations` for several.
- When a quote check fails to run (command error) the status is `unknown` and Accept is allowed.
- Clicks in the real app were synthetic DOM events with real coordinates, not a mouse.
- In the Formatted view a footnote whose definition is missing stays literal text (GFM), without a mark.

### Files touched that others also touch

`src/bridge/handlers.ts` (`citationHandlers`, `applyDocText` exported), `bridge/scope.ts` (`add_citation`), `bridge/policyGate.ts` (`proposeText` takes `citations`), `bridge/proposalHandlers.ts` (forwards `citations`), `features/panels/Drawer.tsx` (Sources tab), `features/proposals/ProposalsSection.tsx` and `service.ts` (citations, Accept anyway), `features/editor/FormattedEditor.tsx` and `SourceEditor.tsx` (one plugin each), `features/chat/store.ts` (`send(text, {keepComposer})`), `stores/layout.ts` (`DrawerTab` + `sources`), `app/App.tsx` (`startSources`), `lib/mdChunks.ts` (`indexPart`), `src-tauri/src/mcp/registry.rs` (only `set_panels`: `drawer_tab` accepts `sources`). The contract (`sources/ipc.ts`, `viewer.ts`) is unchanged.
## M5c C1 Source trail core (done)

The Rust side of M5c ("Source trail" in PLAN.md). The document side (C2: footnote insertion, marks,
Sources drawer, the `add_citation` handler) and the viewer / Capture button (C3) are separate
streams: on this branch `add_citation` ends at "AMark has no UI handler".

### What works

- **Store** (`src-tauri/src/sources/model/`, plain Rust, also compiled into `amark-cli`): app data `sources/<id>/{meta.json,text.txt,shot.png}` plus `quotes.json` (quotes found in the text) and `check.json` (the latest re-check, so no database migration). Folders 0700, files 0600, atomic writes, `meta.json` last. Id = `src_` + 16 hex of SHA-256(final URL + newline + text); the same page again is the same source. A text changed on disk is not accepted (hash checked on read). Only a well-formed id becomes a path.
- **Capture** (`sources/capture.rs`): the tab's readable text through a new `pageText` op in `agent.js` (the same function as the "Visible text" of `browser_snapshot`, whole instead of cut), title, address (credentials removed), screenshot (also of a hidden panel or a background tab; dropped when the tab moved meanwhile). http, https and file pages only.
- **Quote check** (`model/quote.rs`): NFKC (`unicode-normalization`), case folding, white space collapsed, quotation marks / apostrophes / dashes / ellipsis unified, soft hyphen, zero-width and direction characters dropped; `found` with the range in the original text (UTF-16), `missing`, `too_short` (< 12 normalised characters). Double and single quotation marks stay different.
- **Footnote grammar** (`model/citations.rs`): as in PLAN.md; shared examples in `src-tauri/src/sources/fixtures/citations.json` (`[{name, markdown, citations}]`, for vitest too). Definitions at most 3 spaces in, outside fenced code, continuation lines indented 4 spaces; Markdown escapes and common character references in title and quote; the quote in typographic quotation marks; the `amark-cite` comment last; the first definition of a label counts.
- **Re-check** (`sources/recheck.rs`, `browser/background.rs`): the stored address (never one from a document) is loaded in a background tab of AMark's own: not in the tab strip or `browser_get_state`, never active, not saved, no downloads, popups or file pickers, past the HTTP cache, in a view of the size the page was captured in; it works with the browser panel never shown. One page at a time, at most 100 per call; the work finishes (and the tab closes) even if the caller stops waiting. Results: `unchanged`, `changed_quote_ok`, `changed_quote_missing`, `gone` (HTTP 4xx / 5xx, missing file; the status comes from the navigation delegate), `unreachable` (network, time-out after 25 s, HTTP sign-in, the address became a download), `not_allowed`. A differing text is believed only after 5 s and three equal reads (at most 12 s).
- **Citation status** (`model/check.rs`): `unknown` (not captured here), `missing` (not in the capture), `gone`, `changed` (the latest re-check's text no longer holds this quote), else `verified`.
- **Commands and event** as in `src/features/sources/ipc.ts`. Additive contract changes: `sources_recheck` takes optional `quotes` (per source id; without it the quotes that have been found in the source before are looked for), `Proposal.citations?: ProposalCitation[]` (`{source_id, quote, url, title}`, type in `sources/ipc.ts`), `Source.text_len` is in UTF-16 code units.
- **MCP**: `capture_source`, `get_source`, `list_sources`, `check_sources` (new route `Sources`); `add_citation {path, source_id, quote, after_text?, line?, reason?}` is checked on the server and then sent to the UI bridge under that name; `propose_edit` takes `citations: [{source_id, quote}]`, verified in the shared proposal store (a missing or too short quote refuses the proposal; old proposals load unchanged). `list_decisions` and `amark decisions --json` include them.
- **Read grant**: `capture_source` is a page-reading tool (card "Let the agent read ...?"). `get_source`, `add_citation` and `propose_edit` citations ask for the same per-site grant for the captured page (card "Reads the stored capture of ..."). `list_sources` shows only the site of captures the chat may not read and gives their citations the status `not_allowed`; `check_sources` does not load them.
- **CLI**: `amark sources <file> [--check] [--json]` (`amark.sources/1`); listing works with AMark closed, `--check` asks the running app (a re-check of the user's own; statuses and ids only, never page text).
- **Export**: the `amark-cite` comment is dropped by the pandoc filter; citation footnotes come out as ordinary footnotes.

### Verified

- `cargo clippy --all-targets -- -D warnings`; `cargo test` (with `AMARK_PANDOC`): 459 library + 120 CLI tests, including property tests (`proptest`) of the matcher (segment-wise normalisation equals whole-text NFKC, spans on character boundaries, a copied piece is found) and the grammar, and `citation_footnotes_export_as_clean_footnotes` (docx, html). `pnpm typecheck`, `lint`, `test` (614).
- Real app (debug build with embedded frontend, isolated HOME, local `http.server` pages, a stub `claude` for a chat session; 45 checks, all pass): user capture and permissions; quote found / missing / too short with the right original range; capture of a background tab with the panel hidden; agent refusals without a chat, cards allowed and denied; `add_citation` and `propose_edit` refusals; the citation stored with a proposal; re-check unchanged (also text arriving 1.5 s after load), changed with the quote kept and gone, redirect to an ungranted site, download, 404, server down; the user's tabs unchanged while checking; `amark sources` with the app closed and `--check`; re-check in a fresh start without the browser panel ever shown. The first run found that a page filled in after load read as changed (fixed with the 5 s minimum).

### Limitations

- A page that fills in more than about 5 s after loading, or differs between visits (clocks, counters, adverts), reads as changed; whether the quote is still there is what matters.
- The text is `innerText` of the main document: frames and shadow trees are not in it (same as the snapshot's text); a PDF or a page drawn on a canvas has no text and cannot be captured. The screenshot shows the view, not the whole page.
- Every re-check of a changed page stores a new source; nothing prunes them (`sources_delete` removes one). No size quota (a text is cut at 4 MB).
- `gone` covers every HTTP error status, also 401 / 403 (signed out) and 503.
- PDF export of citations is covered by the same filter but was not run (no typst here).
- `amark mcp` (stdio) has no source tools.
- For C2: add `add_citation` to `AGENT_WRITE_TOOLS` (`bridge/scope.ts`) with the handler.

### Files touched that others also touch

`lib.rs` (module, 8 commands), `mcp/registry.rs`, `mcp/mod.rs`, `mcp/policy.rs`, `agent/manager.rs`, `browser/{mod,tabs,automation,native,delegates}.rs`, `browser/agent.js`, `cli/mod.rs`, `bin/amark-cli.rs`, `guard/store.rs`, `export/{mod.rs,lua/amark_markers.lua}`, `Cargo.toml` / `Cargo.lock` (`unicode-normalization`, dev `proptest`), `src/features/sources/ipc.ts`, `src/features/proposals/ipc.ts`, `src/features/chat/ItemViews.tsx` (card label), `src/bridge/proposalHandlers.ts` (`citations` forwarded and listed), `src/features/browser/agent.test.ts`. No database migration.

## M5c Integration (done)

The three M5c streams (C1 core, C2 documents, C3 viewer) merged and run together. Where the sections above say a part was mocked or "after the merge", this one replaces it.

### One citation grammar

The two parsers disagreed (C1 strict, C2 tolerant). They now read one grammar, written out in PLAN.md "M5c Source trail" and in the header of both parsers: C2's tolerance for hand edits (straight, German and guillemet marks; wrapped, moved and block-quoted definitions; missing title, link or date; text after the comment), with C1's rules that nothing in code counts and the first definition of a label wins. What changed:

- Both: a definition counts only where the Markdown parser sees Markdown text (not code, formula block, raw HTML or HTML comment); the Rust side now uses `pulldown-cmark` for that, so `list_sources`, `check_sources` and `amark sources` handle indented code, inline code, comments, block quotes and front matter like the editor.
- Both: only the text in front of the `amark-cite` comment is read; a comment shown as code is no comment; hex digits of the label must be lowercase (a first definition in capitals still hides a later one, as in GFM).
- **Fixed:** page text in a quote or title that looked like an `amark-cite` comment (`\<!-- amark-cite … -->`) was taken by the editor's parser as the footnote's own, so a page could point its citation at another source. Escaped comments are now page text.
- `&` that would read as a character reference in an address is escaped when written.
- Shared examples: 74 in `sources/fixtures/citations.json`, passed by both.

A temporary differential fuzz (random documents made of fences, quotes, lists, formulas and definitions, 2000 per seed, five seeds; not kept) found the parsers agreeing except where `$$` formula blocks hold a half-open code fence, or, with unclosed raw HTML thrown in, in a few of those cases per 2000 documents.

### Follow-ups from the streams

- Re-check from the viewer and from the Sources drawer now sends the quotes to look for; the drawer's line under a citation speaks of that quote ("page changed, this quote is still there") instead of the source-wide result.
- `amark-source://` reads from the same folder function as the source store (`guard::data_dir`); the main-webview-only gate is unchanged; a test serves a screenshot written by the store.
- `add_citation`'s registry arguments match the bridge handler and it is in `AGENT_WRITE_TOOLS` (no change needed).
- **Fixed:** C2 and C3 both assigned `window.__amarkSources`, so one debug handle erased the other; they now share it.
- **Fixed:** C2's UI tests did not type-check against C1's `Proposal.citations`.

### End-to-end run (merged app)

Debug build with embedded frontend, isolated `HOME`, `python3 -m http.server` pages, MCP over the dev token and a chat session of a stub `claude` (for the approval cards), under `a shared e2e lock file`: 51 checks, all pass. Evidence in (local run, not kept in the repository): `driver.py`, `results.txt`, screenshots `01`-`16`, the exports.

- `capture_source` of a page in the panel (card, allow); `add_citation` writes reference and footnote for a found quote and refuses a missing and a too short one without touching the file; a footnote typed by hand with straight quotes and wrapped lines is read by the editor, `list_sources` and the CLI (and marked red, its quote not being on the page).
- Marks in Formatted and Source and the Sources drawer; a click in either view opens the viewer with the quote highlighted and the screenshot loaded through `amark-source://`, the native view hidden, Escape back.
- Pages changed and one removed: Re-check in the viewer (the viewer stays open, the user's tabs untouched, the old capture still shown), then Re-check all: changed (amber), verified with "page changed", gone (amber, HTTP 404), missing (red) in both views and the drawer. "Ask agent to update" delivered the message, with the new capture id, to the stub.
- `propose_edit`: a listed missing quote refuses the proposal; a footnote with a missing quote in the proposed text gives a card with Accept disabled and "Accept anyway…", which asks again and then writes the file.
- `amark sources` and `--check`; `export_document` to docx and html (card): ordinary footnotes, no `amark-cite`, no source id (also with pending changes exported as tracked changes).
- The Capture button, "Open in viewer" and "Open live page" (new tab with `#:~:text=`, the quote highlighted by WebKit) against the real commands.

### Remaining limits

- Not run with a real `claude` session (a model choosing quotes and acting on "Ask agent to update"); the stub only receives.
- Clicks were synthetic DOM events; no real mouse or keyboard. PDF export not run.
- "Accept anyway" is a gate in the UI; the Rust accept command does not check quotes (as C2 noted).
- A quote hand-edited so that it holds further quotation marks between its end and the comment reads longer, and so as missing.
- C1's, C2's and C3's limits above still hold unless listed as fixed here.

## Review fixes (M5c) B

Review findings 3, 4, 8, 10 and 11, each reproduced by a failing test first.

- **`add_citation` could discard a concurrent edit (3).** It computed the new text and then awaited the status lookup. Now every source lookup comes first; the policy mode is then looked up for the current revision (again if the path or front matter changed under it), and the footnote is computed and applied in one synchronous step. `insertCitation` returns the two changed pieces, which the Source view applies as such (caret and selection stay, one undo step); the Formatted view still replaces its document, as for other agent edits.
- **A definition spelled `[^AMARK-…]` let a later one supply the mark (4).** Both parsers now decide a label's owner over all footnote definitions the Markdown parser reads (any spelling GFM matches, any container) plus the definition lines, and ask for AMark's spelling of the owner only. `pulldown-cmark` also takes `[^ x]:` for a definition; the editor (and GFM) do not, so Rust hides those from it.
- **A long link title changed which quote Rust checked (8).** One limit for the `]` of a `[` in both (8192 UTF-16 units); over it the definition is no citation. AMark cuts the link text it writes at 1000 characters.
- **Link-title text was marked as a reference (10).** References are now the parser's `footnoteReference` nodes; in chunked documents, definitions living in another chunk are stood in for in front of the chunk. Rust reads no references.
- **Cite comments in the Formatted view (11).** The citation's own `amark-cite` comment is hidden (a paragraph holding only it too); other comments and the Source view are as before, the file is untouched. Backspace / Delete next to it step over it first, so it is not removed unseen. The stray `<?`-like mark in the integration screenshot was a review deletion widget (a struck-through `⏎`): a footnote behind the last paragraph reads as "line break replaced by reference, blank line, definition". A deletion of white space that the new text still holds is no longer drawn (both views).
- **Fixed, not among the findings: the hidden Source view could revert the document.** `flush` of the Source editor pushed its own text, which is not kept up to date while the view is hidden: after Source → Formatted, the next flush (every autosave) brought the old text back. It now only reads pending browser input.

Shared fixtures: 99 cases, passed by both parsers. A temporary differential fuzz of definitions, labels and containers (6000 documents, three seeds; not kept) found 8 disagreements in 18000, all with `$$` formula blocks (the limit noted under "M5c Integration"; a definition inside a formula block in a list item can now also hide a later one in Rust only).

Real-app run (debug build with embedded frontend, isolated `HOME`, stub `claude`, under the e2e lock) in (local run, not kept in the repository) (`driver.py`, `run.log`, screenshots `D1`-`E2`): all checks pass: typing during the lookups in both views is kept, one undo takes back only the footnote, two overlapping calls both land, typing in Formatted survives autosave with the Source view mounted, comments hidden, bytes intact, no struck-through line break on a freshly cited document.

Not verified: real keyboard and mouse (typing was `execCommand`, Backspace a synthetic keydown plus `execCommand("delete")`); caret movement with arrow keys around the hidden comment; no real `claude` session. A first run with a faulty script (it typed at the start of the Source view) left two unexplained characters (`ng`) there; they did not recur in three probes of the same typing or in the full rerun, which compared the text byte for byte.
## Review fixes (M5c) A

Findings of the M5c review on the read boundary, re-checks, the quote check and captures. Each was reproduced by a failing test first; all were real. (Citation grammar and insertion findings are a separate stream.)

- **1 (high), the document tools read captured pages.** `read_document` and every other tool that takes a path read AMark's data folder, so a chat without a site grant got signed-in page text. Now closed to all of them, and to writing (`private_data.rs`, `bridge/scope.ts`; the rule is in SECURITY.md). Also closed, found on the way: Claude's own `Read` / `Glob` / `Grep` are pre-approved for any path (deny rules in `--settings`); `show_version`, `restore_version` and `set_baseline` fetched any version number in the database (now only the document's own); `amark mcp` `propose_edit` read any file with AMark closed, and its `list_decisions` gave captured pages' titles and full addresses; the browser tools worked on a `file://` page of the data folder; export embedded images from it.
- **2 (high), re-checks lost the site of their evidence.** A user re-check redirected from A to B stored B's text asked at A; the agent then got B-derived verdicts with a grant for A. Now everything said needs the grant of the content site of every capture whose text went into it (`sources/grant.rs`): `list_sources` answers `not_allowed`, `get_source` withholds the re-check line, `add_citation` asks for B too, a re-check needs the grant of the capture's content and of its address before either is read or loaded. A re-check records the site that answered (`landed_site`, also for "gone"). `list_decisions` gives only the site of cited pages the chat may not read.
- **5, a match could cover more than the quote** (`ffi` ligature). A match now starts and ends where the original can be cut (`quote.rs`; linear time also with very many near matches). Property test: the reported range normalises to exactly the quote.
- **6, Turkish `ı` matched `i`.** Case is folded with Unicode's default full folding (`caseless` 0.2.2, Unicode 16): `ß` = `ss`, `ς` = `σ`, `ı` ≠ `i`, `İ` = `i̇` (not `i`). A quote stored as found only through the old folding now reads as missing.
- **7, a deleted re-check capture could turn a changed quote green.** A re-check records what the new text says about each quote (`quotes` in `RecheckResult`). A changed page's citation is decided by the new capture, else that record, else it is `unknown` (UI: `pending` while looking up); the page-wide verdict is never used for one quote. "Re-check" stays available for such a row, and "Ask agent to update" no longer repeats the page-wide "still has the quote".
- **9, hidden content could be cited.** A source capture reads `innerText` of a rendered page only (`agent.js`, `shownText`); a page that shows nothing is refused ("no readable text"), also with `display:none` on body or html. The agent's snapshot is unchanged: it still falls back to `textContent` (documents without `innerText`, empty pages); it is the agent's view for acting, and nothing from it can verify a citation, which is checked against captures only.

Verification: `pnpm typecheck`, `lint`, `test`; `cargo clippy --all-targets -- -D warnings`, `cargo test` (with `AMARK_PANDOC`). Real app (debug build, embedded frontend, isolated `HOME`, two local "sites" with a redirect, stub `claude` for the cards, under `a shared e2e lock file`): 68 checks for findings 1, 2, 7 and 9, all pass. The real `claude` 2.1.333 (haiku, throwaway files) with the settings AMark generated in that run: `Read` of the stored text, of a symlink to it and of `endpoint.json` denied, `Grep` from above finds nothing. Evidence: (local run, not kept in the repository) (`driver.py`, `results.txt`, `claude-deny.jsonl`, screenshots `01`-`04`).

Limits and open points:

- The agent can still read the user's other files anywhere on disk (`read_document`, `search_files`, Claude's `Read`), as before; only AMark's own data is closed.
- A re-check that cannot reach the page replaces an earlier "changed" result, and the citation reads `verified` (of the capture) again, with "the last re-check could not reach the page". Not changed here.
- `add_citation`'s answer shows a status still being looked up as `verified` (`citationHandlers.ts`, the other stream's file).
- "Shown" is what `innerText` says: transparent, off-screen or background-coloured text still counts.
- Not run in the real app: findings 5 and 6 (pure matcher), the `amark mcp` paths (unit tests).

## M7 U2 Layout and tabs (done)

- **Panel sizing** (`src/stores/panelFit.ts`, pure; `stores/layout.ts`). A panel is never narrower than its minimum. When the open panels' minimums do not fit the row (window or zoom), they are hidden in the order drawer → sidebar → browser → chat; this is computed from the row's width and never saved. Asking for a hidden panel (toggle, command, a feature opening it) shows it in place of another; it is hidden only if it cannot fit even alone. The editor keeps 360 px, and 480 px when the others can give it up (browser, then chat, drawer, sidebar), so on wide windows the browser gives way first (A1-32). A width is saved only when its divider is dragged or moved with the keyboard (and by the agent's explicit `set_panels` width). A drag also records what editor width the user left (`layout.editor`) and which panels give width first (`layout.shrink`), so the same window shows exactly what was let go of, also after a restart. `get_ui_state` / `set_panels` mark a panel that is open but not on screen with `hidden_for_room`.
- **`react-resizable-panels` is gone** (removed from `package.json`): its cached layouts and own constraint pass fought the policy, and hidden panels could not stay mounted. `src/features/layout/{PanelRow,Divider}.tsx` replace it (pointer drag, Escape cancels, arrows / Shift / Home / End, double click for the default width, `role="separator"`). A sidebar, drawer or chat hidden for room stays mounted (a half-written message survives); the browser is unmounted, which takes its native view off screen.
- **Toggles** (`features/layout/PanelToggle.tsx`): drawer, browser and chat at the right end of the document tab strip; the sidebar's in its own header, or beside the traffic lights when it is not on screen. `aria-pressed`, tooltip with the shortcut from `keymap.json`, dashed border when hidden for room, and a short notice in the editor column saying which panels are hidden. New command `toggle_drawer` (⌥⌘R, View > Toggle Versions & Review).
- **Badges for later streams** (`src/stores/panelBadges.ts`): `usePanelBadges.getState().set(panel, { count?, waiting?, label? })` (merges), `.clear(panel)`. Nothing fills it yet.
- **Tab rows** (`components/useTabStrip.ts`, used by documents, browser, sidebar and drawer): one tab stop, arrows / Home / End, Enter or Space, Delete closes; ⌘W closes the focused document or browser tab (pressing a tab with the mouse does not focus it). The active tab is kept in view, hidden edges fade, and an "all tabs" menu appears on overflow. Document tabs are at least 136 px (less only when the row is narrower), cut in the middle, full path in the tooltip. Browser tabs show the number the agent uses ("Tab 2") and have 24 px close buttons.
- **Narrow chrome**: save status always shown (icon; "Save failed" always in words); agent badge becomes an agent icon (plus the mode when it is not direct); formatting buttons that do not fit go to "⋯"; drawer tabs become icons with their counts; the browser's Capture and "Open in default browser" fold into "⋯" below 340 px so the address keeps its width. These are measured in JS (`useElementWidth`): in the real app the CSS container queries matched wrongly under webview zoom (an isolated test element did not reproduce it, so the cause is not pinned down).
- Dialogs are limited to the window's height and scroll (Settings, Export, Insert image, pasted front matter); the file tree's context menu is kept inside the window; the changed-files mode buttons no longer stretch; the agent mode menu no longer upper-cases the file name.

Verified: `pnpm typecheck`, `lint`, `test` (new: `panelFit.test.ts` including 3000 random drag sequences, `layout.test.ts`, `layoutUi.test.tsx`, `strip.test.ts`); `cargo clippy --all-targets -- -D warnings`, `cargo test`. Real app (debug build, embedded frontend, isolated `HOME`, under the e2e lock, window resized through a temporary `core:window:allow-set-size` capability that is not committed): all panels at 1700 / 1280 / 1100 / 900 / 760 px and back, zoom 150 and 200 % (also in the smallest window), 20 documents and 9 browser tabs; saved widths unchanged by any resize; the native browser view matches its slot and is invisible while hidden for room; a dragged layout is identical after a restart. Screenshots: (local run, not kept in the repository).

Not verified: real pointer dragging and real keystrokes (synthetic events), the native menu item ⌥⌘R as pressed, VoiceOver. Limits: in a row too narrow even for the editor and one panel (760 px window at 150 % or more) a requested panel stays hidden and the notice says so; the comment rail's CSS container query (`index.css`, `.doc-root`) was not checked under zoom.

## M7 U1 Visual system (done)

What changed:

- **Soft Neutral tokens** (`src/index.css`, light and dark, explained in the file's comment block): surfaces `app` / `bg` (document) / `surface` / `card`; `heading`; `line` and a new `control` border (inputs, selects, outline buttons, switch track, search and find fields); `doc-edge` (dividers) plus a soft shade on the editor page; `hover` / `selected` / `focus` from the accent; primary buttons with dark text in dark; `success` / `warning` / `danger` (+ `danger-solid` / `danger-fg`); `selection`, `find`, `find-current`; amber comments in both themes; syntax colours.
- **Review origins**: You teal blue, Agent violet, Outside AMark sage, You + agent plum, deletion terracotta. In the text each also has its own underline (solid, dashed, dotted, double; deletions struck, the strike in the origin's colour). Generic deletions (diffs) use the deletion colour. The change-bar chip uses `rv-badge`.
- **No raw colours** in components: `src/colorTokens.test.ts` fails on Tailwind palette / white / black classes, hex literals and colour functions in `src/**/*.tsx` and in stylesheets other than `index.css` (empty allowlist). `.ts` files are not covered (canvas fills for pictures that leave the app, and the placeholder SVG for blocked images).
- **Citation status has a shape**: ✓ verified, ✕ missing, ! in a triangle changed, ⊘ gone, ? in a circle unknown, … pending (CSS masks, one definition for both editors, the Sources tab and proposal cards); Source view underlines also differ in line style; accessible names on the marks.
- Pressed icon buttons are quiet (`bg-selected text-accent`); disabled icons use `--disabled` (about 3:1); Changed-files header uses `IconButton` with up / down / refresh icons ("Refresh git status", "Refresh file list"); git status letters use tokens; dark Delete buttons take dark text; version-row actions are no longer faded.
- **Reading settings** (Settings > Editor): text size 15-20 px (17), line height 1.5-1.8 (1.6), column width 60-90 ch (70); prefs `body_font_size`, `line_height`, `column_width` (the Rust prefs store is a free JSON object, nothing to add there); applied live as CSS variables (`src/app/reading.ts`). Headings and tables scale with the size; the front-matter panel and the version view share the column; Source and code blocks use size - 3 px and the same line height (code blocks 0.1 tighter).
- **Found and fixed on the way**: CodeMirror's base theme outranked the stylesheet, so the mono font and line height set for Source and code blocks never applied; they are now set in the editors' themes. Code blocks in the Formatted view used Crepe's `oneDark` colours on a light background too; both editors now share one token-based highlight style (`features/editor/highlight.ts`).
- `prefers-reduced-motion: reduce` turns off transitions and animations (spinners stand still) and scripted smooth scrolling.

How verified: `pnpm typecheck`, `lint`, `test` (846 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (613 passed, 3 ignored). Real app (debug build with embedded frontend, isolated `HOME`, local pages, stub `claude`, under the e2e lock, window 2200×1240): review changes of all five kinds, a comment thread, citations in all five settled states, a proposal with a missing citation, light and dark; reading settings measured live (Formatted 20 px / 36 px, Source 17 px / 31 px with gutter rows 31 px, back to 17 / 27). Screenshots and `driver.py`: (local run, not kept in the repository).

Limitations and open points:

- `faint` is close to `muted` in both themes: 4.5:1 on selected and hovered rows leaves no room for a clearly weaker tier. Hints are ranked by size.
- A few plan values are adjusted for contrast: light `muted` `#5c5c58` (plan `#626262`), light `warning` / `danger` / `success` text a step darker, dark `muted` / `danger` a step lighter. The plan's values are kept for app, document, surface, body, headings, dividers, accent and selection; error `#A34444` / `#D88C8C` is `danger-solid`.
- Not checked: `prefers-reduced-motion` and real colour-vision deficiency in the running app (simulation only); native `select` and checkbox drawing; Mermaid diagrams keep Mermaid's own themes.
- Seen in the real run, not fixed (review alignment, U4's area): in the Formatted view an insertion into a blockquote **after a table** is drawn on one letter inside the table (`Tea|m|`). Reproduces without the app: baseline with a table followed by `> Plain text outlives every editor.`, insert `and every format war` before the period; `reviewFormattedPlugin` marks `m` in the table. Without the table it is right.
- Origin words in badges are still `in-app` / `incoming` / `mixed` (U4).

### Contrast and colour-vision check

Computed from `src/index.css` by (local report, not kept in the repository) (copy beside the screenshots; WCAG 2 ratios with washes composited; Machado 2009 simulation, severity 1.0). "token@a@b" means a wash over a surface. The wash of a deletion and of You + agent are close in colour; strike-through against double underline and the words carry that difference.

#### Text (need 4.5:1): lowest ratio over every surface the token sits on

| use | token | surfaces | light min (on) | dark min (on) |
|---|---|---|---|---|
| text | `fg` | 22 | 10.43 (`selected@panel`) | 6.30 (`selection@bg`) |
| text | `heading` | 22 | 12.21 (`selected@panel`) | 7.41 (`selection@bg`) |
| text | `muted` | 20 | 4.81 (`selected@panel`) | 4.94 (`selected@card`) |
| text | `faint` | 21 | 4.53 (`selected@panel`) | 4.66 (`selected@card`) |
| accent text | `accent` | 20 | 4.78 (`selected@panel`) | 5.08 (`selected@card`) |
| danger text | `danger` | 10 | 4.98 (`selected@sidebar`) | 5.49 (`surface`) |
| success text | `success` | 10 | 4.92 (`selected@sidebar`) | 5.77 (`surface`) |
| warning text | `warning` | 10 | 4.93 (`selected@sidebar`) | 6.70 (`surface`) |
| danger wash | `danger` | 5 | 4.70 (`danger/15@panel`) | 5.18 (`danger/15@bg`) |
| danger wash | `fg` | 2 | 10.63 (`danger/10@panel`) | 9.26 (`danger/10@bg`) |
| button | `accent-fg` | 1 | 6.67 (`accent-solid`) | 8.05 (`accent-solid`) |
| button | `danger-fg` | 1 | 6.06 (`danger-solid`) | 7.10 (`danger-solid`) |
| button | `bg` | 1 | 13.56 (`fg`) | 10.99 (`fg`) |
| comment | `fg` | 2 | 11.23 (`comment-wash@bg`) | 6.28 (`comment-wash@card`) |
| comment | `fg` | 2 | 9.37 (`comment-wash-focus@bg`) | 4.76 (`comment-wash-focus@card`) |
| comment | `fg` | 2 | 9.90 (`comment-chip@bg`) | 4.57 (`comment-chip@card`) |
| origin app | `rv-app-fg` | 6 | 5.29 (`rv-app-bg@selected@panel`) | 5.91 (`rv-app-bg@selected@panel`) |
| origin app | `fg` | 2 | 10.38 (`rv-app-bg@panel`) | 7.65 (`rv-app-bg@bg`) |
| origin agent | `rv-agent-fg` | 6 | 5.31 (`rv-agent-bg@selected@panel`) | 5.52 (`rv-agent-bg@selected@panel`) |
| origin agent | `fg` | 2 | 10.45 (`rv-agent-bg@panel`) | 7.92 (`rv-agent-bg@bg`) |
| origin incoming | `rv-incoming-fg` | 6 | 5.19 (`rv-incoming-bg@selected@panel`) | 6.21 (`rv-incoming-bg@selected@panel`) |
| origin incoming | `fg` | 2 | 10.32 (`rv-incoming-bg@panel`) | 7.43 (`rv-incoming-bg@bg`) |
| origin mixed | `rv-mixed-fg` | 6 | 5.58 (`rv-mixed-bg@selected@panel`) | 5.44 (`rv-mixed-bg@selected@panel`) |
| origin mixed | `fg` | 2 | 10.22 (`rv-mixed-bg@panel`) | 8.04 (`rv-mixed-bg@bg`) |
| deletion | `rv-del-fg` | 5 | 5.14 (`rv-del-bg@selected@panel`) | 5.68 (`rv-del-bg@selected@panel`) |
| find | `fg` | 3 | 7.21 (`find-current`) | 5.07 (`find@bg`) |
| find | `heading` | 2 | 8.44 (`find-current`) | 5.97 (`find@bg`) |
| syntax | `syn-mark` | 4 | 4.77 (`selection@bg`) | 4.68 (`selection@bg`) |
| syntax | `syn-heading` | 4 | 6.81 (`selection@bg`) | 5.52 (`selection@bg`) |
| syntax | `syn-link` | 4 | 4.88 (`selection@bg`) | 5.23 (`selection@bg`) |
| syntax | `syn-code` | 4 | 5.27 (`selection@bg`) | 4.70 (`selection@bg`) |
| syntax | `syn-quote-text` | 4 | 5.31 (`selection@bg`) | 4.89 (`selection@bg`) |
| syntax | `syn-keyword` | 4 | 5.43 (`selection@bg`) | 4.59 (`selection@bg`) |
| syntax | `syn-string` | 4 | 5.13 (`selection@bg`) | 5.01 (`selection@bg`) |
| syntax | `syn-number` | 4 | 5.31 (`selection@bg`) | 4.67 (`selection@bg`) |
| syntax | `syn-name` | 4 | 5.16 (`selection@bg`) | 5.05 (`selection@bg`) |
| syntax | `syn-type` | 4 | 5.59 (`selection@bg`) | 5.16 (`selection@bg`) |

#### Non-text (need 3:1): lowest ratio over every surface the token sits on

| use | token | surfaces | light min (on) | dark min (on) |
|---|---|---|---|---|
| control border | `control-border` | 7 | 3.15 (`surface`) | 3.07 (`surface`) |
| switch knob (off) | `card` | 1 | 3.87 (`control-border`) | 3.39 (`control-border`) |
| switch knob (on) | `accent-fg` | 1 | 6.67 (`accent-solid`) | 8.05 (`accent-solid`) |
| disabled icon | `disabled` | 6 | 3.02 (`titlebar`) | 3.11 (`card`) |
| focus ring / tab edge | `focus` | 8 | 5.29 (`surface`) | 6.06 (`surface`) |
| find-current edge | `find-edge` | 2 | 5.54 (`panel`) | 10.33 (`bg`) |
| comment mark | `comment` | 3 | 4.06 (`panel`) | 6.06 (`card`) |
| origin mark app | `rv-app` | 3 | 4.93 (`panel`) | 6.93 (`card`) |
| origin mark agent | `rv-agent` | 3 | 3.61 (`panel`) | 5.08 (`card`) |
| origin mark incoming | `rv-incoming` | 3 | 3.35 (`panel`) | 9.43 (`card`) |
| origin mark mixed | `rv-mixed` | 3 | 6.73 (`panel`) | 4.27 (`card`) |
| origin mark del | `rv-del` | 3 | 5.00 (`panel`) | 5.59 (`card`) |
| citation glyph | `success` | 3 | 5.81 (`panel`) | 6.36 (`card`) |
| citation glyph | `danger` | 3 | 5.87 (`panel`) | 6.05 (`card`) |
| citation glyph | `warning` | 3 | 5.82 (`panel`) | 7.38 (`card`) |
| citation glyph | `faint` | 3 | 5.34 (`panel`) | 6.12 (`card`) |

#### Origin colours under simulated colour-vision deficiency (Machado 2009, severity 1.0): CIEDE2000 between marks, need >= 11

| pair | light normal / protan / deutan | dark normal / protan / deutan |
|---|---|---|
| You vs Agent | 23.4 / 13.3 / 12.6 | 22.8 / 16.1 / 12.3 |
| You vs Outside AMark | 28.3 / 29.4 / 30.1 | 24.8 / 26.3 / 27.4 |
| You vs You + agent | 42.7 / 12.5 / 12.7 | 41.3 / 16.9 / 12.6 |
| You vs Deletion | 46.3 / 32.0 / 37.8 | 37.2 / 28.1 / 32.6 |
| Agent vs Outside AMark | 41.0 / 40.0 / 36.1 | 43.4 / 42.6 / 39.6 |
| Agent vs You + agent | 24.8 / 22.4 / 23.6 | 20.1 / 14.1 / 18.0 |
| Agent vs Deletion | 38.5 / 45.7 / 46.9 | 36.1 / 40.7 / 43.8 |
| Outside AMark vs You + agent | 56.8 / 35.5 / 20.7 | 54.6 / 36.2 / 24.2 |
| Outside AMark vs Deletion | 46.2 / 17.4 / 12.5 | 39.1 / 16.4 / 12.4 |
| You + agent vs Deletion | 25.9 / 31.5 / 24.5 | 25.5 / 29.4 / 23.9 |

Smallest: light normal 23.4, light protan 12.5, light deutan 12.5, dark normal 20.1, dark protan 14.1, dark deutan 12.3

#### Other pairs that must not be mistaken for each other (CIEDE2000 normal / protan / deutan)

| pair | light | dark |
|---|---|---|
| comment vs accent | 42.8 / 44.8 / 47.7 | 38.0 / 39.7 / 41.5 |
| comment vs rv-agent | 48.4 / 50.2 / 48.9 | 47.2 / 48.1 / 48.4 |
| find vs selection | 10.3 / 10.5 / 10.2 | 10.0 / 10.4 / 9.0 |
| find-current vs selection | 21.3 / 17.6 / 15.8 | 14.0 / 9.3 / 11.2 |
| find vs You + agent wash | 26.4 / 24.0 / 22.3 | 32.2 / 27.8 / 24.0 |
| find vs comment wash | 14.1 / 14.2 / 13.3 | 15.2 / 14.9 / 13.2 |
| find-current vs comment focus | 15.2 / 13.8 / 12.2 | 11.4 / 9.8 / 10.1 |
| selection vs You + agent wash | 18.3 / 15.4 / 14.0 | 22.5 / 18.6 / 16.0 |
| deletion wash vs You + agent wash | 4.4 / 4.2 / 3.9 | 8.8 / 8.2 / 7.1 |

All checks pass.

## M7 U6 Browser (done)

Spec: `docs/PLAN.md` "M7 UI/UX", stream U6; ids from the A3 audit.

- **Load failures (A3-05).** A load that never delivers a page shows an app page in the slot: reason in plain words (`browser/failure.rs`), the address, **Try again** (Reload does the same) and **Back** when the view still holds a page. The address stays on the bar and the tab, is saved between sessions and comes back after a restart. The tab's own `url` / `title` stay what the native view holds (`Tab::failure` is separate), so nothing about the agent's read grant changed; the agent learns of it through an `events` entry. A load that breaks off after the page started to arrive keeps the page and adds a notice. Any new load clears the failure (`didStartProvisionalNavigation`).
- **The agent in a tab (A3-09).** The tab's icon becomes an agent mark while the agent reads or acts in it (and for 6 s after), and a filled warning mark while an approval card about it waits; words in the tooltip, the accessible name and the all-tabs menu (`browser/activity.rs`). The element the agent clicks, types into, selects in or hovers is outlined in the agent colour for 1.6 s (Web Animations in the isolated world; a click on a tab on screen waits 250 ms so it is seen before a navigation).
- **For other streams:** `focusBrowserTab(n): Promise<boolean>` in `src/features/browser/store.ts` shows the panel, activates tab `n`, moves the keyboard to it in the strip and rings it for 1.8 s; false when there is no such tab. `newBrowserTab()` and `closeBrowserTabByKey()` are there too.
- **⌘T / ⌘W (`browser_new_tab`, `browser_close_tab` in `keymap.json`).** In the panel's controls ⌘T is handled by the panel and ⌘W by the Close Tab menu command; in a page both are taken by the event monitor. After ⌘W the keyboard stays in the browser. In the editor ⌘W closes the document and ⌘T is typewriter mode, as before. With the source viewer up, ⌘W closes the viewer.
- **Notices (A3-27)** no longer expire (up to 8 per tab). They show as a count in the toolbar and a mark on their tab; the list opens on request.
- **Address bar (A3-28):** host in full strength and the rest muted when not editing (a long host loses its beginning), scheme and user name left out, "Not secure" for `http:` (mark only below 460 px). Below 340 px a Forward button that would do nothing gives its place to the field.
- **Capture (A3-25, A3-30):** bookmark icon, with the word from 520 px; the row says "Saved to Sources" (a link) and "Open captured copy", and stays until dismissed or the tab navigates. The Sources tab has a new **Captured pages** list (`sources/CapturedPages.tsx`), which the link opens with that capture highlighted: before, a capture without a citation was listed nowhere. The viewer is labelled "Captured copy" and no tab shows as selected under it.
- **Downloads (A3-31)** say "from host:port · started by the agent" (a tab the agent drove and the user has not touched since) or "· in your tab". **A3-34:** closing find gives the keyboard back to the page or control it came from; while a page has the keyboard it now wins over the element the app's document still calls focused (also for ⌘L and ⌘F). **A3-35:** "Sign in" is primary. **A3-37:** the drop hint is overlay-guarded.

Verified: `pnpm typecheck`, `lint`, `test` (new: `browser/panel.test.tsx`, `address.test.ts`, additions to `agent`, `store`, `keymap`, `captureStore`, `SourceViewer` and sources UI tests), `cargo clippy --all-targets -- -D warnings`, `cargo clippy --release --lib -- -D warnings`, `cargo test` (new: `browser::failure`, `browser::activity`, failure / notice tests in `browser::tests`, `tabs`, `downloads`, `window`). Real app (debug build with embedded frontend, isolated `HOME`, local pages on random ports, a self-signed TLS server, stub `claude`, MCP client, under the e2e lock), light and dark: closed port, unknown host, bad certificate, reserved port, Back, Try again against a server started meanwhile, restored unreachable tab; `browser_navigate` to a closed port and a read of that tab (card names the page in the view); marks for waiting, reading and acting in a background tab; flash on hover; `focusBrowserTab`; real clicks still `trusted`; notices still there after 12 s; sign-in; agent and user downloads; capture, Sources link, viewer; drop hint (emitted drag events) with the native view swapped out; 260 px with a long host; posted ⌘T / ⌘W with the keyboard in a page (not seen by the page, documents untouched) and in the editor; find closed back to the page. Screenshots (window captures, so the native page is in them) and drivers: (local run, not kept in the repository).

Limits and open points:

- Not tried by hand: physical keys and mouse (keys were posted into the app, clicks were DOM events), VoiceOver, a Finder drag, a "lost half way" load, a real `https:` site.
- ⌘W with nothing in the browser focused (after clicking a toolbar button or a tab with the mouse, which do not take focus) still means the document tab.
- The failed address of a form POST is retried as a GET. The agent's own `browser_reload` reloads the page the view holds, not the failed address.
- "In your tab" also covers a download a page started by itself in a tab the agent never touched.
- Seen while reading, **not reproduced and not changed**: while a navigation is pending, `tab_page` answers with the address being loaded although the view still shows the old document. `browser_snapshot` is saved by the check on the result's own `url`; `browser_screenshot` has none, so a screenshot taken during a slow load towards an allowed site might show the previous page. Worth a security look.
- Shared files touched: `lib/ipc.ts`, `app/App.tsx` (one hook), `app/commands.ts`, `app/keymap.json` (+ its collision test), `components/Icon.tsx`, `sources/SourcesTab.tsx` (wrapper for the new list), `src-tauri/src/lib.rs` (one command), `window.rs` (`browser_command`), `agent/manager.rs` (waiting mark around two `ask` calls), `sources/capture.rs` (reading mark).
## M7 U5 Workspace shell and keyboard (done)

What changed:

- **Welcome** (`features/workspace/Welcome.tsx`): name, one line on what AMark is, New draft / Open file / Open folder, recent folders and files, links to the browser, the agent chat and the shortcut list. The toolbar is gone when nothing is open (no second "No document open").
- **File tree** (`features/sidebar/{FileTree.tsx,tree.ts,treeStore.ts,fileActions.ts}`): one tab stop; Up / Down, Right / Left, Home / End, type-ahead; Return opens; F2 renames; ⌘⌫ moves to the Trash (still asks); ⇧F10 or right click opens the menu; a "⋯" button on the hovered or focused row; menu roles and arrow keys (the shared `PopupMenu`, which can now open at a point). "New file" in the folder header and in an empty folder. A new file is named in the tree first and opened when it has its name. Recent rows' remove buttons are reachable by keyboard and say what they remove; removing a draft asks first.
- **Dialogs**: `components/Dialog.tsx` (focus in, Tab kept inside, Escape, focus restored, `aria-modal`, visible "Close esc") for Settings, the shortcut overlay and the new link dialog.
- **Settings**: controls named by their labels, radio groups with one tab stop and arrow keys, one save model for text fields (on leaving or Return; Escape reverts; the Tools "Save" buttons are gone); "Show ignored files" moved to General and re-lists the tree; Editor grouped (Reading / Text / Images and pasting) with a fade while there is more below; long tool paths cut in the middle with the full path in the tooltip; About shows the version, "Copy diagnostics" and the bundled README (the repository has no public address to link to).
- **Shortcut overlay**: filter focused on open (Escape empties it first), two balanced columns, no duplicate rows.
- **Native menus** (`src-tauri/src/window.rs`, declared as data and tested): new **Format** menu (inline styles, headings, lists, quote, code block, Link…, Image…, Comment), **File > Open Recent** (rebuilt when the recent list changes, "Clear Menu"), the four panels as check items under **View** (kept in step also when a click could not be honoured), next / previous panel, **Keyboard Shortcuts** under Help; Window and Help registered with macOS under their ids.
- **Shortcuts** (one meaning per key): ⌘K insert or edit link, ⇧⌘I image, ⌥⌘⌫ reject change (⌥⌘X is strikethrough only, now in both views), ⌘D only "select next occurrence", focus mode only F8, typewriter only F9 (⌘T is left for the browser), F6 / ⇧F6 move the keyboard between panels. `keymap.test.ts` now fails on any shared binding.
- **Links** (`features/links/{LinkDialog.tsx,sourceLink.ts,formattedLink.ts}`): one dialog for both views; edits or removes the link at the caret; refuses script addresses, code blocks and selections across paragraphs.
- **Toolbar**: heading menu, link, image and comment buttons; Comment also in the Formatted view's selection toolbar. "Formatted" is disabled with the reason in its tooltip for documents over 512 KB. Menu and key commands that write into the document hold back while a field, a dialog or the browser's page has the keyboard.
- **Messages** (`features/notices/Notices.tsx`): live regions that are always there (polite / assertive), errors stay until dismissed (×), repeats count up, information stays by its length and not under the pointer. They are drawn in the editor column, so they no longer hide the browser's page.
- **Agent mode menu**: focus moves to the current mode, arrow keys, Escape / Tab back to the button; the badge says "Agent: Direct" like the menu.
- **Smaller**: a folder that cannot be opened leaves the current one open; search results keep the file name and say "N matches in M files"; the export hint names only the missing tool and links to Settings > Tools; git trust prompt says "Enable"; Source line numbers stand beside the text column; the Mermaid / LaTeX label sits in the block's top right corner.
- **Found and fixed on the way**: the document tab strip cut tabs off when their names were short, also in a wide window (the tabs' percentage minimum width counted as nothing in the row's own width). The browser's tab strip uses the same expression (U6's file, not changed).

How verified: `pnpm typecheck`, `lint`, `test` (905 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (617 passed, 3 ignored). Real app (debug build with embedded frontend, isolated `HOME`, stub `claude`, under the e2e lock, 1280×820, 760×520, 200 % zoom, light and dark): welcome, tree keyboard and menus, empty folder, new file, toolbar and menus, link insertion in both views, comment from the toolbar, large document, messages, shortcut overlay, Settings with About, export hint, F6; the View menu's check items accept `set_menu_checked` in the running app. Key chords as real `NSEvent`s (a temporary debug command, not committed): ⌘B, ⌘I, ⌘E, ⌥⌘X and ⌥⌘2 take effect exactly once in both views although the editor and the Format menu both bind them; ⌘K, ⇧⌘I, ⌥⌘M, ⌥⌘J, F6, F2 and ⌘/ do their job. Screenshots: (local run, not kept in the repository).

Limitations and open points:

- Native menus were not seen on screen or clicked with the pointer: their structure is checked by Rust tests, and the app starts with them (all accelerators parse). Open Recent was exercised through its command, not through the menu.
- ⌥⌘⌫ and ⌘⌫ were not sent as real events. F6 needs fn on laptop keyboards.
- VoiceOver was not run. The Trash confirmation (a native dialog) was only checked in tests.
- Messages have no actions yet: an "Undo" in a message would need an addition to `notify`.
- The browser panel does not yet bind ⌘T / ⌘W (U6). The review drawer still says "Trust this repository" (U4).
## M7 U3 Agent consent and chat (done)

What changed (audit A3 ids in brackets):

- **Approval cards** [01, 03, 04, 10-13]: a plain-words headline naming the target ("Click the link
  **Download report** in tab 2", "Open host in tab 2, replacing **Title**", "Replace the contents of
  **notes.md**" with a short diff, a command or script as code). The element behind a browser ref is
  asked of the page when the card is made (`agent.js::identify`). The server decides the facts, the
  risk tier and the scope in words (`agent/cards.rs`); `features/chat/approvalText.ts` words them.
  Elevated calls (shell, page JavaScript, writes outside the chat's folder, git commit, downloads)
  get warning style, no filled button and no "Always". Buttons: "Allow", "Always in this chat:
  <scope>", "Deny"; the agent's raw input behind "Details" (AMark adds no fields to it any more;
  older stored cards are still read). Navigation reasons are reworded; "chat" everywhere.
- **Permissions** [08, 32, 38]: "Allow" on a site read (and on a navigation) lasts until the agent
  finishes its turn. Standing permissions are listed in the chat header (shield button) and can be
  withdrawn there or on any row they let run ("Allowed by your earlier choice · Withdraw").
  Answered cards fold into their tool row; "Denied by you" is neutral; after a restart a row says
  that the permission has ended.
- **Keyboard and screen reader** [14, 26]: the card is a `role="alertdialog"`, announced in a live
  region outside the panels. ⌘↩ allow, ⇧⌘↩ always, Esc deny on the focused card (in
  `keymap.json`; keys within 500 ms of it taking the focus are ignored). It takes the focus only
  from an empty message box, and typing on it goes back there. Esc elsewhere in the chat stops the
  turn; showing the chat with ⌥⌘J focuses the message box.
- **Waiting for you** [02]: badge and count on the chat toggle (`usePanelBadges`), "Waiting for
  you" in the chat list (distinct from "Working") and above another chat; the window title is
  "AMark — Waiting for you" while any panel badge waits or the drawer has a count, and a macOS
  attention request is made when that grows while AMark is not frontmost
  (`features/chat/waiting.ts`; new capability `core:window:allow-request-user-attention`).
- **Chat** [09, 15-21, 23-25, 33, 36]: tool rows in words with file names and a status mark and
  word; "Show in document" and a before / after line on edit rows; errors as sentences with the raw
  text behind "Details"; sign-in / not-found card with copyable command, install link, spinner and
  "Still not signed in"; chat list closes on Esc and outside click with focus return, dates, 24 px
  actions shown on the current chat; "+" reuses an empty chat; Enter during a turn queues the
  message in sight (held after a stop or error: "Send now" / Edit / remove); attach-image button
  and paste / drop hint; the transcript stays at the bottom when the composer grows; the model
  picker names what "Default" resolved to and the usage line says "Last turn … · chat $…". Tab
  names in cards are buttons that show the tab.
- **Found and fixed on the way**: the rows of a stopped turn were shown as done.

Approval semantics (server, see `docs/SECURITY.md`): elevated calls can never be remembered or
covered by an earlier permission; every shell command asks (the read-only prefix rule is gone);
"Allow" on a navigation no longer gives the site read for the rest of the chat, only for the turn;
nothing is remembered about an element AMark could not name; permissions can be withdrawn.

How verified: `pnpm typecheck`, `lint`, `test` (918 passed, 4 skipped), `cargo clippy
--all-targets -- -D warnings`, `cargo test` (498 + 129 passed, 3 ignored). Real app (debug build
with embedded frontend, isolated `HOME`, local pages, scripted stub `claude` making real MCP calls,
under the e2e lock, window 1280×820, light and dark): site-read, click, type, navigate, command,
page-JavaScript, new-file, diff and outside-folder cards; answered and earlier-choice rows;
permissions list; ⌘↩ allow, ⇧⌘↩ always, Esc deny; turn-long "Allow" covering a second read;
withdraw followed by a new question; wording after a restart; waiting with the chat hidden (title,
badge, announcement) and in the chat list; Show in document; error; queued and held message;
stopped turn; not signed in and not found. Screenshots:
(local run, not kept in the repository).

Limitations and open points:

- Not outlined in the page: the element a card is about is named, not highlighted [01, part].
  Marking the agent's tab in the strip is U6's [09].
- A control's name comes from the page and can mislead; a link's target is not part of the ref's
  fingerprint and is not shown.
- Not checked in the real app (the screen was locked, input was DOM events): real keystrokes and
  focus rings, VoiceOver, the Dock bounce, the Copy button with a real click (a scripted click may
  not write the clipboard; the command is then selected), the image file dialog, a real CLI.
- The last two changes (no "Always" for a call whose element is missing entirely; selecting the
  command when copying fails; "Show in document" with repeated words) are covered by tests only.
## M7 U4 Review and decisions (done)

Audit A2 findings ((local report, not kept in the repository)).

**Accepted proposals (A2-01).** Accepting is the review, so the accepted change goes into the review baseline and is not listed again (listing it asked twice, and as typing). `review/service.ts::adoptAccepted` moves the open document and folds the proposal into the baseline with a three-way merge; pending changes elsewhere stay as they were; the watcher may report the write first (`expectAccepted`). Only where the proposal rewrites text that is itself still waiting for review does it stay listed, attributed to the agent with the reason "Accepted proposal from <author>: <reason>". For a file that is not open the stored review state moves along (`adoptAcceptedClosed`). Who proposed what stays in the decision log, and the text before is a version ("Before a proposal from <author>"). Chosen over "keep it listed as the agent's": the list holds undecided changes, and a lane under accepted text would later turn the user's own edits there into "You + agent".

**Broken policy file (A2-05).** The default protected set plus the approved policy (record, else git `HEAD`) plus the last version that could be read all apply; strictest wins (`policy/core.rs`; details and limits in SECURITY.md). Danger banner, not dismissible, naming the open file's mode, with "Open policy file" (opens as Source). Saving the policy file refreshes every file's mode.

**One outcome per label.** Drawer, change bar and the reject key all go through `review/decide.ts::reject`; audit files commit through `rejectAudit`, the change bar has the reason field, and the outcome is always said (A2-03). Reject all and Delete version ask first (Cancel focused); Accept all, "Compare with: This moment", Reject all, Resolve thread and Remove citation offer Undo in a bar above the editor (30 s; `review/undo.ts`), and an undone revert returns text with the attribution it had. Audit Accept all asks first (the reviewed mark cannot be moved back). "Set baseline to current" is now "This moment" under "Compare with…" (A2-27).

**Words.** You / Agent / Outside AMark and their combinations (`review/words.ts`); ids and kinds are in tooltips; a legend; removals shown without stray line breaks; cite comments and labels hidden in diffs, rows and the Sources tab (`sources/readable.ts`).

Also: drawer toggle badge with "Waiting for you" for proposals, unapproved files, conflicts and citations that do not hold (`panels/drawerBadge.ts`); conflict card with a word diff in context, "Use the version on disk" / "Keep my version", no primary; outside-write banner with the diff open, in the outside colour, no primary; conflicting proposal shows only the agent's own edit; "Show in document" outlines a proposal's passage; audit change bar shows commit and byline, "with <agent>" for agent co-authors; AMark's own rejection commits (recorded by hash) are not counted as new; Source view shows comments as numbered chips that open the card (cursor now skips only markers and chips, not the commented text); comment cards and review rows are keyboard-reachable; comment header truncates names and marks agents (by name); saved versions are drawn rendered in Formatted view, monospace in Source; "Git features are off · Trust" in Versions and Review; "Asked <time>" after asking the agent about a citation; missing and unknown citations get "Ask agent to fix" and "Remove citation"; Accept / Reject all only when there are changes.

Fixed from U1's report: in the Formatted view the break between two table cells consumed the row's line end, so the next cell's text could be found far below and highlights after a table landed elsewhere (`review/align.ts`, test in `formattedPlugin.test.ts`).

How verified: `pnpm typecheck`, `lint`, `test` (906 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test`. Real app (debug build with embedded frontend, isolated `HOME`, local pages, stub `claude`, a git repository with two authors, under the e2e lock, 1280x820, light and dark): screenshots, logs and `driver.py` in (local run, not kept in the repository).

Limitations: "agent" on a comment is a guess from the author name (markers carry nothing else). In audit mode an accepted proposal is still uncommitted, so it is listed again as "Outside AMark / not committed" once the reviewed mark moves past the commit before it. ⌘Z after a revert returns text as "You". The Agent mode menu's keyboard handling (part of A2-26) is not changed here.

## Review fixes (M7) F3 data safety

Astra review A4, A6–A9 and re-audit A2 ((local report, not kept in the repository)) N2-01–N2-05, N2-07, N2-09. Each was first shown by a failing test (16 new: 4 Rust, 12 TS).

- **A4 (confirmed)** Broken-policy recovery under a symlinked `.amark/policy.toml`: the last readable version, the approval record and the `HEAD` blob are keyed by the canonical project root + the logical `.amark/policy.toml`, not the link's target (`guard/store.rs::key_path`, `approved`; `policy/core.rs::load_policy_with`; `guard/check.rs` uses the same store lookup). App, hook and `amark check` agree (one test drives all three). SECURITY.md "A broken policy file".
- **A9 (confirmed)** A valid policy over 2 MiB was not remembered: no size limit on the remembered copy; a failed write is a note on the file's mode (`LoadedPolicy.memory_error` → `ModeInfo.note`).
- **A6 (confirmed)** Undo of Accept all / Reject all turned text written from outside in between into "You": `lanes.ts::carryLanes` keeps the earlier attribution for text that is unchanged and the current one for what was written since (`restoreBaseline`, `restoreReverted`).
- **A7 (confirmed)** ⌥⌘A / ⌥⌘⌫ acted behind a modal dialog and from the chat composer: `shortcuts.ts` ignores them while `dialogOpen()` or while focus is in an input, textarea, select or contenteditable outside the editors. Other review keys (next/previous, comments) are unchanged.
- **A8 (confirmed)** A failed "Before a proposal" version is no longer swallowed: the accept stops with "Could not accept: …" and the proposal stays pending (`proposals/service.ts`).
- **N2-01** "Mark everything committed as reviewed" keeps accepted-but-uncommitted text: the new baseline is the file at HEAD with what was accepted folded in (three-way merge against the old reviewed text, now kept as `AuditInfo.reviewedText`); if that does not merge, the baseline is HEAD as before (`auditService.ts::markReviewed`).
- **N2-02** Undo is a stack per document (newest shown, "· N earlier", Undo takes the newest first), with no timer: an offer stays until used, dismissed or the document closes (it used to vanish after 30 s, when another offer came, or when the editor pane unmounted). The bar says "until you close the document". At most 20 per document (`undo.ts`, `Banners.tsx`).
- **N2-03** A single Accept (row, change bar, ⌥⌘A) offers the same Undo (`decide.ts::accept`), except the audit accept that moves the reviewed mark (it cannot be moved back).
- **N2-04** When rejecting empties an audit file's list (committed or not) the mark moves to HEAD, as accepting the last change does (`rejectAudit` → `movePointerToHead`).
- **N2-05** `markReviewed` and `movePointerToHead` refresh the sidebar's audit summary.
- **N2-07** The shared reject reason is cleared after every rejection that rejected something, the "not committed" fallback included.
- **N2-09** Outside text that is not approved (the "Changed outside AMark — not approved" banner is up) is decided only in the banner: its review rows and change bar show "Approve or revert in the banner above" instead of Accept / Reject, Accept all / Reject all are replaced by a line saying why, and the keys and `decide.ts` refuse with the same words. "Approve this text" now also accepts that outside text in the review (`review/service.ts::acceptOutside`), so the list does not ask again; "Revert to approved" puts the approved text back, which takes it out of the list. The user's own and agent changes in the same file keep their buttons. The MCP `accept_change` / `accept_all` tools are not gated (bridge, not this stream).

How verified: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1012 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (lib 521 passed, 3 ignored; CLI 137). Real app (debug build with embedded frontend, isolated `HOME`, stub `claude`, a git repository with two authors, under the e2e lock): N2-01 (proposal accepted in an audit file, then "Mark everything committed as reviewed": list empty, header "No new commits"), A7 (⌥⌘⌫ behind the Export dialog and in the chat composer: no commit; in the editor: committed), N2-04 (after that last rejection the header says "No new commits"), N2-03, N2-02 (two offers, still there after 35 s, undone newest first) and A6 (outside line written between Accept all and its Undo stays "Outside AMark"). Driver, log and screenshots: (local run, not kept in the repository) (`f3.py`, `logs/f3.out`, `shots/`).

Limitations: keys in the real app were synthetic `keydown` events; native menu items for Accept / Reject (if any) do not pass through the shortcut guard. Undo of an older offer after many edits can fail to merge (it says so and the offer is gone). N2-09 in the real app was not driven (unit tests only). N2-06 and N2-08 are F2's (UI).

Files touched that others also touch: `features/panels/Drawer.tsx` (row and bulk Accept / Reject markup), `features/review/Banners.tsx` (Undo bar, change bar), `features/review/audit.ts`, `features/review/lanes.ts`.

## Review fixes (M7) F2 UI

Findings of the M7 re-audits ((local report, not kept in the repository){1,2,3}/report.md`).

**Shell and visual system.** A new file is named in a row of the tree and written only on Return, or on leaving the field with a typed name; Escape or leaving the suggested name creates nothing (N1-01). List numbers (and bullets) use `--muted` (N1-02). The chosen segment of the view switch, Settings choices and the changed-files modes has the active tab's mark: accent top edge and `line-strong` ring (N1-03). Shortcut groups follow the menu bar, areas without a menu after them, Help last (`keymap.ts`, N1-04). The panels share what the editor needs in proportion to what each has above its minimum; panels the user dragged give only after the others (`layout.held`, replaces `layout.shrink`). At 1600 px with everything open: sidebar 222, editor 480, drawer 252, browser 344, chat 302 (was 260 / 480 / 280 / 260 / 320). One word for turning git on: **Trust** (banner, Versions / Review line, audit box, the refusal text). `muted` is now a clear step stronger than `faint` (light `#474743` / `#60605c`, dark `#bebebe` / `#a6a6a6`; lowest ratios 6.69 / 4.53 and 5.96 / 4.55), a step further from the plan's secondary grey.

**Review and sources.** The drawer toggle's tooltip splits the proposals ("3 proposals (2 in this file, 1 in other files)") and the Review tab says what is elsewhere (N2-06). Diffs put an arrow between removed and added text (drawn by CSS, so not part of the text; N2-08). `notify` takes `keep`: a rejection that was reverted but not committed, a file removed under unsaved text and a rename's notes stay until dismissed (A2-14). "Ask agent to update / fix" shows the chat and writes the message into the message box, below anything already typed; nothing is sent until the user sends it, and the row says "Asked …" then. The box grows (up to 45 % of the window) while such a message is in it, so that it can be read first (A2-23). Deletion and You + agent washes are apart now: CIEDE2000 normal / protan / deutan 10.3 / 9.0 / 8.3 light (was 4.4 / 4.2 / 3.9), 11.7 / 12.5 / 11.8 dark (was 8.8 / 8.2 / 7.1), with U1's contrast and colour-vision checks all passing (A2-30). Mermaid uses its base theme with every colour read from the tokens (`features/diagrams/theme.ts`); light tokens can be asked for under `[data-theme="light"]`, so exports stay light in a dark window.

**Chat and browser.** While a card waits and the chat is not on screen, a "Waiting for you … Show" strip sits under the editor's toolbar; Show brings up the chat that waits and focuses the card (N3-06). A yes is one word on the tool row ("Allowed", "Allowed earlier"); the sentence and Withdraw are in the opened row (and in the header's permission list); what did not run keeps its reason in sight (N3-09). A finished download is one line (state mark, agent mark if the agent started it, origin in the tooltip), with "Clear all" from two; the state word and the composer's "Working…" go whole where they do not fit (N3-11). A browser tab that gets the agent's mark is scrolled into view (waiting before acting before reading) until the user picks a tab (A3-09).

Files of the other fix streams touched: `src/features/review/decide.ts` (one argument to `notify`, so the "not committed" outcome stays). Nothing in `ApprovalCard.tsx`, `approvalText.ts`, `Permissions.tsx`, `ChatPanel.tsx`, `src-tauri/src/{agent,browser,mcp,policy,guard}` or the review service.

Verified: `pnpm typecheck`, `lint`, `test` (1010 passed, 4 skipped; new or extended tests for the new-file flow, panel sharing and dragged panels, shortcut order, drawer wording, diagram tokens, the drafted message, the waiting strip, tool rows, download rows, the marked tab), `cargo clippy --all-targets -- -D warnings`, `cargo test` (517 + 133 passed, 3 ignored). Real app (debug build with embedded frontend, isolated `HOME`, local pages, a scripted stub `claude` making real MCP calls, a git repository with two authors, under the e2e lock, 1280×820, and zoom 80 % for 1600 CSS px, light and dark): screenshots, `driver.py` and logs in (local run, not kept in the repository). Checked there: nothing on disk while naming or after Escape, the file after Return; the audit fallback notice still there after 25 s; the message in the box with nothing sent until Send; a hidden chat's strip and Show; the marked tab fully inside a 196 px strip; panel widths at 1600.

Not verified: physical keys and pointer (DOM events), VoiceOver, a real `claude`, the native browser page in the screenshots (only the app's own webview is captured).

Limitations: the review-restart notice ("the commit you had reviewed up to is gone") still times out (it is sent from the review services). Saved layouts lose the old "who gives width first" order once. In the Formatted view's own review marks, removed and added words still touch (only the diff cards have the arrow).
## Review fixes (M7) F1 consent

Closes the consent and security findings left after M7: the Astra review's A1, A2, A3, A5, A10 and
the re-audit's N3-01 … N3-05, N3-07, N3-08, N3-10, N3-12, N3-13 ((local report, not kept in the repository)).
Rules: `docs/SECURITY.md` ("which pages the agent may read", "Binding rules", "Shell tier rules").
No server-side rule became looser except where the task asked for it (the two turn-long scopes,
and "Always" for an element by description instead of by ref).

| Finding | What was wrong | Fix |
| --- | --- | --- |
| **A1** | During a navigation that had not committed, the tab reported the address it was going to with the old page's title; `browser_screenshot` was authorised and re-checked against that address and gave the old (restricted) page's pixels. WebKit does this for every provisional load, not only AMark's own. | Each tab keeps the committed document apart from the address bar (`Tab::doc`, set on WebKit's "did commit" and whenever nothing loads; `browser/tabs.rs`, `mod.rs::apply_nav`). `tab_page` (read check, re-check, approval target, event / download site, private-page check) answers with the committed document. A title is reported only with an address of the same site. A screenshot waits for a load, is not taken right after a commit that is still loading, and is withheld when the view committed another document meanwhile (`automation.rs::capture_document`); captures (`page_png`) get the same. |
| **A2** | A new snapshot re-described an existing ref, so a click approved (or remembered) for "Show details" ran on the control after it was renamed. An existing test asserted that behaviour. | A ref's fingerprint never changes; a changed element gets a new ref and the old one is stale (`agent.js::refFor`). The fingerprint now includes a link's target and the kind of input. The approval carries document, ref and everything the card said (`approvals::Bound`), and `mcp::dispatch` asks the page again before the call runs. |
| **A3** | A key press was bound to tab and site only; the key went to whatever had the focus when it ran. | The card names the focused element (or says nothing has the focus), the approval is bound to it, `dispatch` re-checks it and `preparePress` / `press` check it again in the page. No card and no key when AMark cannot see the focus. The Return of `browser_type … submit` is held to the field. The agent cannot pass `focus`. |
| **A5** | `respond` recorded the permission, then sent the answer; a receiver that had gone left a standing permission. | The answer is sent first and the permission published only when that worked, under the permissions lock; an answer that was delivered but never read is taken back (`received` / `abandon`, used by `ask` and its drop guard, which now also closes such a card). |
| **A10** | `str::lines()` hid line endings: CRLF → LF or a removed final line break showed "No lines change". | `cards::diff` compares lines without their endings and counts lines that differ only there; the card says it in a sentence (`CardFile::endings`). |
| **N3-01** | "Always" for click / type / select stored the exact call (with the ref), so it ended with the next page load while the list still showed it, and a second "Always" added a duplicate line. | The rule is what the words say: action, role, kind, name, shown text, link host, tab, site (`cards::element_scope`); applied calls are bound and re-checked as in A2. The same words for the same time are one permission. |
| **N3-02** | Every shell command had the same elevated card. | `agent/shell.rs`: one simple command, parsed whole, from a short list with listed options, every path inside the chat's folder and outside AMark's data, git only in a trusted repository, is of normal risk and can be allowed "until the agent finishes" (never "Always"). Every other command stays elevated and its card lists what is risky in it and why it is not read-only. |
| **N3-03** | The card showed only the page's own name for a control and no link target. | The card adds the shown text when it differs and a link's host, says when a link leaves the site or carries a long query (then with the full address), and the element is outlined in the page while the card waits (`agent.js::mark`; no scrolling). |
| **N3-04** | "Always: write exactly this text …" on file and fetch cards. | No "Always" for one-exact-call scopes. In-folder writes that are not elevated get "Allow changes to files in <folder> until the agent finishes"; each later write is judged again. |
| **N3-05** | Esc outside a card stopped the whole turn. | With a card waiting, Esc anywhere in the chat denies the oldest card; Esc with none waiting stops the turn (`ChatPanel.tsx::escapeIn`, `keymap.json` notes). |
| **N3-07** | "Always in this chat" really lasts until AMark quits. | Said on the button (second line and tooltip) and in the permissions list. |
| **N3-08** | A navigation's "Allow" also gave a site read that the headline did not mention; "Always" joined one address with a standing read. | Headline "Open and read …", the site read named above the buttons; "Always" on a navigation is the site read only. |
| **N3-10** | Diff marks collided with Markdown bullets ("- - item"). | Marks in a gutter column of their own, a real minus sign, strike-through only on the text. |
| **N3-12** | Filled "Allow" on a card for an element AMark could not identify. | No filled button; the card says that Deny lets the agent look again. |
| **N3-13** | "Always: press Enter" covered any focus. | "Always" for a key press only when a named element has the focus, which is part of the words and the rule. |

Tests (each new test was seen failing before its fix, or cannot compile against the old code;
A5's race cannot be made to fail on purpose, see below): `browser/agent.test.ts` ("what an approval is bound to", identify, mark),
`browser::tests::a_pending_navigation_does_not_lend_its_address_to_the_page_in_the_view`,
`browser::automation::tests::a_screenshot_is_of_one_document_or_it_is_not_given`,
`agent::approvals::tests` (element binding, an answer never read, the race, one permission per
sentence, the turn-long scope), `agent::cards::tests` (line endings, read-only tier, element scope,
key press, shown text and link), `agent::shell::tests` (6), `chat/consent.test.tsx` (14),
`chat/escape.test.ts`.

Verified: `pnpm typecheck`, `lint`, `test` (1020 passed, 4 skipped), `cargo clippy --all-targets --
-D warnings`, `cargo test` (534 + 133 passed, 3 ignored). Real app (debug build with embedded
frontend, isolated `HOME`, local pages, stub `claude` making real MCP calls, under the e2e lock,
1280×820, light and dark): a button named "Show details" that shows "Delete my account" (card and
outline); an off-site link (host, full address, "leaves"); a button renamed after the snapshot
with a second snapshot while the card waited (new ref, the approved click declined, nothing
clicked); "Always" for a click still applying after a reload with one line in the list, and asking
again once the button is renamed; Enter bound to the search field declined after the page moved
the focus to "Delete my account" (nothing pressed), and sent when the focus stayed; a screenshot
during a navigation held open by a slow server (state without the old title; the card asks about
the page still in the view); risky, untrusted-git and read-only command cards; a line-endings-only
write; the diff gutter; the folder scope; a write outside the folder still asking; "Open and read";
an unidentified element; Esc from the message box with two cards waiting. Screenshots, pages and
drivers: (local run, not kept in the repository)
(`shots/`, `web/`, `run20.py`).

The re-audit's 20-call session (same script, the turn-long button used where offered, else
"Allow"): **11 cards before; 9 now in a folder that is not a git repository (as it was run then);
6 with the folder as a repository trusted in AMark** (2 site reads, 2 clicks, 1 read-only
commands, 1 file changes). The two clicks are the script's stale refs, as in the re-audit.

Limits and open points:

- A5: the old window between `is_closed()` and `send()` cannot be hit on purpose in a test; the
  tests cover the new invariant (an answer nobody read leaves no permission), including a
  300-round race.
- The 1.5 s "may still paint the previous page" window after a commit is a judgement, not a
  WebKit guarantee; a page that keeps loading for longer than the 10 s wait is captured as the
  committed document.
- The shell tier judges relative paths against the chat's folder; a shell moved by an approved
  `cd` is not seen. The risk list on an elevated command card is word matching, a pointer only.
- "Always" for an element covers every element of that description on that site in that tab. A
  page can still mislead in both name and text; a form's destination is not shown.
- The outline does not scroll the element into view (nothing was allowed yet).
- Not checked in the real app: real keystrokes and mouse (input was DOM events and the stub's MCP
  calls; the screen was not used by hand), VoiceOver, a real `claude` CLI, a real `https:` site,
  the screenshot path when a commit lands during the capture (unit-tested only).
- Shared files touched outside the owned list, additively: `browser/tabs.rs` (three fields and
  four small methods on `Tab`), `agent/mod.rs` (`pub mod shell`), `chat/types.ts` (card fields,
  `"turn"` choice), `app/keymap.json` (two notes), `ItemViews.test.tsx` (three expectations of the
  navigation card), `docs/PLAN.md` (one bullet). `ToolRow.tsx` is untouched; `outcome()` /
  `earlier()` keep their shape (an "allowed" card with a permission now reads "…, until the agent
  finishes" for the two new scopes as well).

## Review fixes (M7) F5 data safety

Four findings from the review of F3; each confirmed in the code and first shown by a failing test (9 new: 3 Rust, 6 TS).

- **1 (HIGH, confirmed)** A `.amark/policy.toml` symlink to a missing file read as NotFound and selected the plain defaults, skipping the last readable copy and the git `HEAD` policy, with no warning. Now a policy path that exists as a symlink but cannot be read is a broken policy (`policy/core.rs::load_policy_with`): strictest-of fallback plus the warning, for the app, `amark check` and `amark hook pre-tool` (one test drives all three). The in-app chat's Bash check (`agent/guard_check.rs`) used `exists()`, which follows the link, and stopped judging shell commands; it now uses `symlink_metadata`. SECURITY.md "A broken policy file".
- **2 (MEDIUM, confirmed)** Finishing an audit review moved the pointer to whatever HEAD the backend saw. `audit_mark_reviewed` now takes `expected_head` and moves the pointer only if HEAD still equals it (else "HEAD moved since this review was drawn", nothing moves; `audit::mark_reviewed`). `markReviewed` and `movePointerToHead` pass the HEAD the review was computed from; on that refusal the audit state is re-read and a notice that stays says a new commit arrived and the review was refreshed. `movePointerToHead` no longer pairs a new hash with stale `headText` (if the review was re-read meanwhile it re-reads again). "Mark reviewed" only says "marked" when it was.
- **3 (MEDIUM, confirmed)** Any move of the reviewed pointer (mark reviewed, last change decided, a pointer found elsewhere on refresh) drops that document's Undo offers (`service.ts::pointerMoved`), so the bar disappears; `restoreBaseline` / `restoreReverted` refuse with a message when the audit pointer differs from the one captured with the offer.
- **4 (MEDIUM, confirmed)** The bridge's `accept_change` / `accept_all` / `set_baseline` decided on the cached approval state. When the list has outside text they now await a fresh `approval_status` for the path (`decide.ts::needsApprovalFresh`, which also updates the cache) and refuse if it is unapproved or if the lookup fails (fail closed). The UI path is unchanged: there the click is the user's own decision, and Accept only moves the review baseline, never the approval.

How verified: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1051 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` (lib 541 passed, 3 ignored; CLI 138). Not run in the real app.

## Review fixes (M7) F4 security

Closes five findings of the review of the F1 round. All five were confirmed against the code
before they were changed. Rules: `docs/SECURITY.md` ("Binding rules" 3 and 4, "Protected names",
"Shell tier rules").

| Finding | Confirmed | Fix |
| --- | --- | --- |
| **1** read-only tier walks out of the folder | Yes: `ls -R`, `-L`, `-H`, `file -L`, `stat -L` were on the option lists and only the named arguments are checked. An argument that is itself a link out of the folder was already refused (now tested: link, link on the way, dangling). | Those options are off the lists and refused with their own reason, alone or in a cluster (`shell::reaches_further`). `grep`, `find`, `tree`, `du` were never in the tier; `wc` takes no long option. Such a command gets the ordinary elevated card. |
| **2** git from a folder inside a trusted repository | Yes: `manager::git_enabled` walked up to the nearest `.git`, so `git log -p` / `git show` in a subfolder gave the files beside it. | git is in the tier only when the chat's folder is the repository's top folder (`shell::repository_top`: a `.git` git would take for a repository, read without running git; a linked work tree's `.git` file counts). `git_enabled` asks about that folder only and not at all with `GIT_DIR` / `GIT_WORK_TREE` set. |
| **3** `.Claude` is `.claude` on APFS | Yes: `cards::warning` and the hook guard (`.git/hooks`, `.git/config`, `.claude/settings*.json`, managed settings, the data folder) compared by letter case. | One helper, `fsutil::folded_name` / `same_name` / `in_settings_folder` / `starts_with_folded` (decomposed, case folded, HFS+'s skipped characters dropped), used by both; `bridge/scope.ts` (already lower-cased) uses the same rule. |
| **4** key press while the focus is inside a cross-origin frame | Yes: `deepActive()` stopped at the frame, so the card named the frame and the focus could move inside it unseen. | `agent.js::focused` fails when the innermost visible focus is a frame, object or embed whose document cannot be read: no card (the existing "cannot see the focus" refusal, reworded), no key from `press` or `preparePress`, bound or not. |
| **5** a choice bound to words, not to an option | Yes: the option was looked up by the words when the call ran. | The option is resolved when the card is made (`identify` with `value`), shown on the card (label, and value when it differs), carried in the approval (`Bound::option`), re-checked by `dispatch`, and the page chooses exactly that value and label or nothing (`select` with `option`; stale otherwise). "Always" for a choice is the option, not the words. No option resolved: refused without a card. The agent cannot pass `option` (`mcp::bind_op`). |

Tests, each seen failing before its fix unless it needs the new types to compile (marked *):
`agent::shell::tests::nothing_that_walks_folders_or_follows_links`,
`git_only_in_the_repositorys_own_top_folder`;
`agent::cards::tests::settings_folders_are_known_under_any_spelling_the_disk_takes_for_them`,
the select part of `a_remembered_action_is_the_element_as_the_card_names_it_not_its_ref` *;
`guard::hook::tests::guarded_names_are_known_in_any_letter_case`;
`fsutil::tests::protected_names_are_compared_as_a_disk_that_ignores_case_does` *;
`agent::approvals::tests` (the option part of the element test) *;
`mcp::tests::only_amark_binds_a_key_press_or_a_choice` *;
`browser/agent.test.ts` ("a focus AMark cannot see", "a choice is the option the card showed");
`chat/consent.test.tsx` ("a choice in a menu"); `bridge/scope.test.ts` (three spellings).

Verified: `pnpm typecheck`, `lint`, `test` (1054 passed, 4 skipped), `cargo clippy --all-targets --
-D warnings`, `cargo test` (544 + 139 passed, 3 ignored).

Limits and open points:

- **Not run in the real app.** Findings 4 and 5 are tested in jsdom with a frame whose document
  is closed (null, and throwing); that WKWebView reports a cross-origin frame the same way in
  the isolated world, and the select card in the chat panel, were not looked at on screen.
- **The edit policy's patterns are still matched by letter case** (`policy/core.rs`, not touched:
  another stream is in it). A protected file that exists is found under its real spelling; one
  that does not exist yet can be created under another case (`claude.md` for `CLAUDE.md`).
- `repository_top` reads the folder; it does not run git. `core.worktree`, alternates and a
  repository found through `GIT_CEILING_DIRECTORIES` quirks are not looked at.
- A focus inside a frame of the same site is still followed into the frame, as before.
- A `browser_select` whose ref is stale or whose words match no option is now refused without a
  card (before: a card saying the element could not be identified).
- Shared files touched outside the agent / browser code: `fsutil.rs` (new helpers and one
  test), `guard/hook.rs` (three comparisons, one test), `bridge/scope.ts` (`foldedName`),
  `chat/types.ts` (`element.option`), `chat/approvalText.ts` (the select headline),
  `docs/SECURITY.md`. Not touched: `src/features/review/*`, `bridge/reviewHandlers.ts`,
  `policy/core.rs`, `audit/mod.rs`.

Follow-up (orchestrator): policy keys now match a path the way the default macOS disk compares names (`policy/core.rs`: case folding, NFD, ignored invisible characters via `fsutil::folded_name`; globs case-insensitive). A rule for `CLAUDE.md` covers `claude.md` before that file exists; two keys naming one file under different spellings give the stricter mode; the policy file under any spelling is never looser than `propose`. Test: `policy::core::tests::a_key_covers_every_spelling_a_case_insensitive_disk_takes_for_it` (seen failing without the fix).

## Own marker format

AMark's comment and change markers have their own prefix:

    <!--amark: {"author":..,"time":..}@@body-->anchored<!--amark-end-->     <!--amark: anonymous body-->
    <!--amark-reply: {..}@@reply-->
    <!--amark-ins-->…<!--amark-end-ins-->     <!--amark-del-->…<!--amark-end-del-->     <!--amark-ins: {json}-->

It is the only marker format AMark reads or writes; any other HTML comment is plain content.

- **One grammar per language**: `src/features/comments/markerGrammar.ts` and `src-tauri/src/marker_grammar/`; the Lua filter carries its own `PREFIX` (a Rust test pins it to the Rust constant). Shared cases: `src-tauri/src/marker_grammar/fixtures/markers.json`, run from both sides.
- **`amark-cite`**: a citation comment is never a marker, also without the space after `<!--` (the citation parser accepts that spelling): every pattern names what may follow the prefix. In the fixtures and in `citations.json`.
- Agent-facing text: `read_document` describes `<!--amark:...-->`. The chat briefing, `amark readme` and the `amark init` block name no marker syntax.
- **Replies inside marked text**: in the Formatted view a reply to a thread inside bold (or other marked) text was written outside the mark, so the saved file no longer read it as a reply. The reply now takes the marks of the marker it follows.

Verified: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1103 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc 3.14 (554 library tests, 3 ignored; 144 `amark-cli` tests).

Not verified: the real app was not launched (the Formatted and Source editors run in jsdom); PDF export (no typst here).

Known, unchanged: a marker put between a thread's opening marker and its replies (possible by selecting in the Source view with markers shown) orphans those replies; a marker at the start of a line can split an inline code span that ran over several lines.

## M8 P1 Foundation

The seams for Codex (P2) and ACP / Gemini (P3). Claude is still the only agent offered.

**What works**
- **Provider** (`src-tauri/src/agent/provider/`): `Provider` (descriptor, consent path, models, locate, status, spawn, shutdown), `Connection` (encode, send, interrupt, close), `SessionLink` (events, own-tool approval, lost conversation) and `child` (process group, environment, owner-only MCP config, pipes, exit). The guarantees are written at the top of `provider/mod.rs`. Claude moved behind it: `process.rs` became `provider/claude.rs`, the briefing `briefing.rs`; `parser.rs` stays and defines the shared `Parsed` events.
- **Host** (`agent/host.rs`): the session manager and the MCP server reach the app through the `AppHost` trait (implemented by Tauri's `AppHandle`), so tests run the real approval and dispatch code.
- **Sessions**: migration 5 adds `agent_sessions.provider` and `consent_path`; existing chats are `claude` / `permission_hook`. The resume id keeps the column `claude_session_id`. A chat whose agent a build does not know is not run as Claude.
- **Server-side consent**: `docs/SECURITY.md`, "Consent paths (M8)".
- **Parity suite** (`agent/parity/`, unit-test module because it needs crate-private parts): 10 scenarios with golden transcripts (plain answer, thinking, AMark tool card with allow / deny / turn / always, site read until the turn ends, read-only and elevated shell, direct and `propose` writes, element-bound click, interrupt, follow-up during a turn, resume after restart) and 7 consent tests. The stub `claude` is a Python process that speaks stream-json and calls the real MCP server over HTTP. A new agent is one line in `parity::stubs`.
- **UI**: agent picker on "+" when there is more than one entry, so a release with only Claude behaves as before; development builds (`pnpm tauri dev`) also list Codex and Gemini as "coming". Per-agent models, program status and wording (banner, placeholder, errors); a chat of another agent is named in the chat list. Comments by another agent are signed with its name unless the user set one. Settings > Tools has a section per agent (Claude's path moved into it).

**Found and fixed**
- Two chats starting their first process at the same moment could both try to create the marker file of the MCP config folder, and one failed with "File exists" (seen in the parallel tests).
- The approval flow applied the "allowed without a card" rules for navigation and local images to any tool of that name. Claude has no such tool of its own; another agent's could have had. They now apply only to `mcp__amark__` names (test `an_agents_own_tool_is_not_taken_for_amarks_by_its_name`).

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1113 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc 3.14 (575 library tests, 3 ignored; 144 `amark-cli` tests). The tests that existed before are unchanged apart from moving with their code and one path in `private_data::tests`. Real app (debug build with embedded frontend, isolated `HOME`, stub `claude`, local page, under the e2e lock): thinking, document tools, a shell card, a navigation card, an element-bound real click, capture and source tools, a comment signed "Claude", Settings > Tools, "+" without a picker, resume after a restart, database at v5, no frontend errors.

**Not verified / limits**
- No real `claude` session was run.
- The server-side path has only run against an in-process stand-in; no agent uses it yet.
- The picker was exercised in jsdom only (a built app never shows it with one agent).
- The parity suite needs `python3`; the CI workflow was not run.
- On the server-side path a call refused by the editor's accept gate raises no card (on Claude's path the card comes first).
- The chat's error sentences are matched against Claude's error texts; P2 / P3 add their own where they differ. `crate::tools::KNOWN` still has no `codex` or `gemini`.


## M8 P2 Codex

The chat can run the user's own Codex (`codex app-server`, tested with **0.172.0**; another minor version is refused with a sentence).

**What works**
- `agent/provider/codex/`: `mod.rs` (process, handshake, turns, stop, approval tasks, status and `model/list`), `setup.rs` (version, permission profile and `config` override, the check of Codex's answer), `events.rs` (notifications and items -> `Parsed`), `requests.rs` (server requests -> AMark's approval flow).
- Session: `initialize` / `initialized`, `account/read`, `config/read` (the user's MCP servers are switched off), `thread/start` or `thread/resume` (resume id = thread id) with the shared briefing as `developerInstructions`, AMark's MCP server with the bearer header (`required`, long tool timeout, no approval of Codex's own), `turn/start` (text, images as data URLs, attached text), `turn/interrupt`. No `sandbox` field: Codex does not take it together with a permission profile; the profile extends `:read-only`.
- Mapping: `agentMessage` -> text, `reasoning` -> thinking, `commandExecution` -> `Bash {command}`, `fileChange` -> `Write` / `Edit` / `MultiEdit` (delete and move as the `rm` / `mv` command), `mcpToolCall` -> `mcp__amark__<tool>`, `webSearch` -> `WebSearch` / `WebFetch`, `imageView` -> `Read`; `thread/tokenUsage/updated` -> usage (no price, none shown); `turn/completed` (completed, failed, interrupted) -> one result.
- Consent, read boundary and what is switched off: `docs/SECURITY.md`, "Codex (M8 P2)".
- Parity: stub `codex app-server` (`agent/parity/stub_codex.py`, one line in `stubs()`); all ten scenarios give the unchanged golden transcripts. Five Codex-only tests (reason reaches the model, requests without a card, version and login sentences, status and models, a lost conversation).
- UI: Codex in the picker ("Log in with `codex login` in Terminal."), its program in Settings > Tools, its models after the first status check.

**Shared lines touched**: `Providers::standard` and its test (`provider/mod.rs`), `tools::KNOWN`, parity `mod` list and `stubs()`, `message::attachment_block` made `pub`, `ToolsSettings.tsx` (a label), `AgentPicker.tsx` (the login sentence), `chat/store.ts` (the provider list is read again after another agent's status check), `agents.test.tsx`. `agents.ts` and the golden files are unchanged.

**Real Codex** (debug build with embedded frontend, isolated `HOME`, a `CODEX_HOME` in the scratch folder whose `auth.json` is a link to the user's own, which Codex only read: size and time unchanged; under the e2e lock). Nine short turns in a temp folder (more than planned: one was cut off by a mistake in the driver, and Codex twice declined to try what it knew would be refused):
- status, login and the model list; a plain answer after a real call of `get_ui_state`; `ls` in the sandbox (no card);
- `apply_patch` on an ordinary file: `Edit` card with the diff (screenshots light and dark), Allow, applied; resume after an app restart;
- `apply_patch` on a `propose` file: blocked with Claude's message, file unchanged, the reason accepted by `turn/steer`;
- reads of a file in AMark's data and one in Codex's folder through links in the chat's folder: "Operation not permitted" for `cat`, `head`, `view_image`, and for `cat` again after an allowed card to run it outside the sandbox. Asked with the real paths, Codex did not even try: it tells the model what the profile denies;
- a command allowed outside the sandbox ran and reported its output.

**Found and fixed in that run**: an allowed command that the sandbox still stopped got no `item/completed`, so its row read as done with no output. Calls without a reported end now end as an error that says so (`events::Translator::finish`).

**Differences that remain** (the protocol's, not the chat's): read-only commands run without a card in the real Codex (the parity stub asks, as Codex does for what needs approval); Codex's web search does not ask; an applied change has no output ("Applied."); a declined request cannot carry words, so the reason follows as a note in the turn; Codex reports no price.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc 3.14.

**Not verified / limits**
- With the real Codex: no card for one of AMark's own tools (server-side path; covered with the stub), no Stop, no images or attachments, no web search, no `permissions` request or elicitation, no multi-file change, delete or move (the unified diff of an update was seen).
- Whether an `allow` rule in the user's `rules/*.rules` keeps the read denials (the one attempt did not reach the rule).
- A user's `mcp_servers.amark` entry with a `command` would make Codex refuse the conversation.
- The next minor release of Codex is refused until it is tested and `setup::TESTED` raised.
## M8 P3 ACP / Gemini

Gemini CLI as a second agent, experimental, through a generic Agent Client Protocol (v1) client.

**What works**
- `agent/provider/acp`: `initialize`, `session/new` (cwd, the AMark MCP server as `type: "http"` with the bearer header), `session/load` for resume (replayed history ignored; a conversation the agent lost starts anew with the usual notice), optional `authenticate` (not used for Gemini), `session/prompt` (briefing as a leading text block on the first message of a conversation only), `session/update`, `session/request_permission`, `session/cancel` (open requests answered `cancelled`), `fs/read_text_file`, `fs/write_text_file`. No terminal capability. What one agent does differently is a `Dialect`.
- `agent/provider/gemini.rs`: finds `gemini`, reads the ACP flag and the other options from `--help` (`--acp`, else `--experimental-acp`), the dialect, the folder-trust gate, the signed-in guess. Models: default, `gemini-2.5-pro`, `gemini-3.8-flash`, `gemini-3.5-flash-lite` (ACP names them only after a conversation is open).
- The window: Gemini in the agent picker and Settings > Tools, marked experimental, "Run `gemini` once in Terminal to sign in, or set GEMINI_API_KEY" (an app started from the Dock sees the variable only if it is in its environment or in a `.env` Gemini loads).

**Mapping**
| ACP | chat |
| --- | --- |
| `agent_message_chunk` / `agent_thought_chunk` | text / thinking; a block ends at another kind, another `messageId`, a tool call, `usage_update` or the end of the turn |
| `tool_call` `read` / `edit` / `search` / `execute` / `fetch` | `Read` / `Write` or `Edit` / `Grep`, `Glob`, `WebSearch` / `Bash` (only from a stated command) / `WebFetch` |
| `delete`, `move`, others | own names (`Delete`, `Move`, the tool's): Allow / Deny for the one call |
| calls of the `amark` server | `mcp__amark__<tool>` with the arguments and the result the MCP server saw |
| `plan` | a `TodoWrite` row |
| `stopReason` | one result per message; `end_turn` is success, the others are errors unless the user stopped |
| usage | the tokens in the `session/prompt` answer and a cost from `usage_update`, when reported; nothing estimated |

**The real program (Gemini CLI 0.72.0, installed in a scratch folder with an isolated `HOME`)**
- Flag `--acp` (`--experimental-acp` is listed as deprecated). `initialize`: protocol 1, agent `gemini-cli` 0.72.0, `loadSession: true`, prompt capabilities image, audio, embeddedContext, MCP over http and sse. `authMethods`: `oauth-personal`, `gemini-api-key`, `vertex-ai`, `gateway`.
- Signed out, `session/new` fails with `-32000` "Gemini API key is missing or not configured.". `session/load` of an unknown id: `-32603` with `data.details` "Invalid session identifier …". With only `GEMINI_API_KEY` set and no sign-in recorded, `session/load` is read from its source to answer "authentication required" (not run).
- Found by running it against a scripted model, and handled: `tool_call` carries no `rawInput`; MCP servers connect only in a trusted folder (`--skip-trust`, gated); `read_file` reads the disk without `fs/*` (hence the sandbox); any error to its read before a write, "not found" included, is fatal (a missing file reads as empty); it runs commands it considers harmless without asking; permission options are `proceed_always` (`allow_always`), `proceed_once`, `cancel`.

**Verification**
- Parity: all ten scenarios (plain answer, thinking, AMark tool card, site read, shell tiers, file writes, bound click, interrupt, follow-up, resume) give the golden transcripts for the stub `claude` and the stub `gemini` (`parity/stub_gemini.py`, shaped as the real program sends). No golden file changed.
- `parity/gemini.rs`: briefing once, lost conversation, sign-in message, writes nobody asked about, the private boundary over `fs`, deletes and sleights against protected files, a call at the MCP server before its report, Stop during a permission request.
- Opt-in `real_gemini_with_a_scripted_model` (`AMARK_REAL_GEMINI=<gemini> cargo test real_gemini -- --ignored`): the real CLI, the real provider and MCP server, `parity/fake_gemini_api.py` as the model. Passed: text and thinking, AMark tool with card and row, new and changed file writes, a refused `propose` write, a denied replace, a shell card, Stop, both its read tool and `cat` stopped by the sandbox, resume after a restart.

**Differences from a Claude chat**
- Row results are what Gemini reports: nothing for a read, a write or a search.
- A declined call of the agent's own tool: the row shows AMark's words, but the protocol has no room for them, so the model hears "canceled by the user".
- Gemini gives up on an MCP call after 10 minutes (its default; `session/new` has no timeout field), so an AMark card left longer is cancelled; its HTTP client may give up sooner (not measured). Claude waits 12 hours.
- Some commands run without AMark being asked, and the user's own Gemini allow rules apply.
- A folder with its own `.gemini` or `.env` needs to be trusted in Gemini first.
- Shell commands cannot reach AMark's data, so an `amark` command that needs it (approval store, endpoint) is expected to fail in a Gemini chat, a pre-commit `amark check` included (not run); a program that sandboxes itself cannot start inside the sandbox.

**Not verified**
- A real Gemini account or model (so: how a model copes with the briefing's `mcp__amark__` names, which Gemini calls `mcp_amark_`), OAuth sign-in, images.
- The app window with Gemini (picker and banner are covered by component tests only).
- Older Gemini versions, `--experimental-acp` builds, any other ACP agent.


## M8 Security

Consent made the same for the three agents, and the ways round it that the agents' own
configuration offered closed. The rules, the findings table (S1 to S8) and what is not covered
are in `docs/SECURITY.md` ("Consent paths", "Codex", "ACP agents: Gemini", "Protected names",
"Shell tier rules", "Findings of the M8 security round").

**What changed**
- **One rule for commands** (decided by the orchestrator): a command in AMark's read-only tier
  (`agent/shell.rs`, unchanged) runs without a card for Claude, Codex and Gemini; every other
  command has its elevated card each time. The "Allow read-only commands until the agent
  finishes" card and its permission are gone (`manager::request_approval`, `cards.rs`, the
  chat's `approvalText.ts`). The row shows the command.
- **The agents ask AMark about every command.** Codex: `approvalPolicy: untrusted` instead of
  `on-request` (0.172 then asks also for `ls`; before, it ran anything in its sandbox unasked).
  Gemini: AMark's rules in the policy engine's admin tier (`--admin-policy`), above the user's
  allow rules, `tools.allowed` and `yolo`; not started without them or where system-wide
  policies would make Gemini ignore them.
- **Web search** without a card for all (a query only; `WebFetch` and the browser tools keep
  theirs). For Claude the `approve` tool answers; `WebSearch` is not pre-allowed on the command
  line, so nothing about `WebFetch` can widen with it.
- **Codex's permission profile has a new name per conversation**, and the answer must report it.
- **`amark check` works inside both sandboxes**: three folders of the approval store are
  readable there (`guard::store::read_by_check`), nothing is writable.
- **`.codex` is a protected name; a write to `.env` is elevated.**
- **A user's own `mcp_servers.amark`** in Codex is said in a sentence; in Gemini the session's
  server replaces it.
- The note added to a Codex turn after a refusal is one bounded line.
- `acp::start` takes a cleanup (the rules folder goes with the process); `acp::sandbox::Limits`.

**Per item**
1. Read-only commands, one rule: done as above. Parity golden `shell_tiers.json` rewritten (three
   stubs, same transcript: `ls`, `ls -a` no card; `cat notes.md`, `rm -rf build`, `touch made`
   a card each); new `web_search.json`.
2. The agents' own auto-approval:
   - *Codex 0.172, real program.* `on-request`: `cat <file outside the folder>` ran without a
     request. `untrusted`: `ls`, `cat a.md`, `python3 -c …`, `wc -l a.md` each came as
     `item/commandExecution/requestApproval`, and an accepted command still ran sandboxed
     (python could not write its cache). A user rule `prefix_rule(pattern=["cat"],
     decision="allow")`: the command runs without a request but inside the sandbox: `cat` through
     a link into a denied folder and `touch` gave "Operation not permitted", also with
     `require_escalated` (twice). So user rules do not lift the read denials or the read-only
     limit; they do skip AMark's card (left open, as Claude Code's own allow rules do).
     A user `config.toml` with `[permissions.amark.filesystem] "<denied>/s.txt" = "read"`:
     `codex sandbox` printed the denied file; with another profile name, "Operation not
     permitted". Fixed with the random name.
   - *Gemini CLI 0.72.0, real program, scripted model.* Default: `cat a.md` and `grep -r hello .`
     ran without a request; `cat a.md; echo hi && id`, `cat ../outside.txt`, `touch x`,
     `web_fetch`, `write_file` asked; `google_web_search` did not. With `~/.gemini/policies`
     allowing the tools, or `tools.allowed` plus `defaultApprovalMode: yolo`: `touch x` ran
     without a request (and `web_fetch` with the policy); a write still reached AMark's
     `fs/write_text_file`. A folder's `.gemini` settings and policies had no such effect in that
     run (and AMark does not start Gemini in such a folder unless the user trusted it). With
     AMark's admin policy on top of both homes: every command, write and fetch asked; reads,
     the web search and `update_topic` did not.
3. Web search: done; parity scenario for the three stubs; real Gemini and real Codex do not ask.
   Not run: a real `claude` web search (it would write into `~/.claude`).
4. `amark check` in the sandboxes: with the real `amark` CLI, a repository with a `propose` file
   and an approval record. `codex sandbox` with the data folder denied: the check refuses the
   approved change; with the three folders readable: it passes; a capture, `endpoint.json` and a
   proposal: "Operation not permitted"; a write into `policy/approvals`: refused. The same four
   results under `sandbox-exec` with the profile AMark writes for Gemini.
5. A user's own `amark` server: Codex refused with "url is not supported for stdio" (real
   program); now AMark's sentence comes first. Gemini: read from its source
   (`newSessionConfig`), the session's entry replaces the settings' entry of that name.
6. Audit: see the findings table and "Looked at and left as it is" in `docs/SECURITY.md`. New
   test over HTTP for a card whose MCP client gave up (withdrawn on `notifications/cancelled`,
   a later answer finds nothing; a request that is only dropped leaves the card until the turn
   ends). The `sandbox-exec` profile holds for another letter case, `/System/Volumes/Data`, a
   link, and refuses making a hard link to a private file.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1118 passed, 4 skipped), `cargo
clippy --all-targets -- -D warnings`, `cargo test` with pandoc (library and `amark-cli` tests
pass: 631 library tests, 5 ignored; 144 `amark-cli` tests). Opt-in, both passed:
`AMARK_REAL_GEMINI=… cargo test real_gemini -- --ignored` (home folder with allow-everything
policies and `yolo`: cards for `touch`, `rm`, `cat`; none for `ls -a` and the web search; both
reads of AMark's file stopped by the sandbox) and `AMARK_REAL_CODEX_HOME=… cargo test real_codex
-- --ignored` (the real provider and MCP server, one turn: `ls` without a card, `cat notes.md`
with one). The user's `~/.codex/auth.json` was only read (size and time unchanged); `~/.claude`,
`~/.codex` and `~/.gemini` were not written.

**Not verified / left open**
- No run in the app window in this round (the provider, MCP server and approval code ran in the
  test harness with the real programs); no screenshots.
- A real `claude` session (web search, a tier command through `approve`): covered by the stub.
- Codex: the user's allow rules and hooks still apply (inside the sandbox for commands). A
  project's `.codex/config.toml` in a folder the user trusted in Codex was not run; what it can
  set beyond the profile (features, hooks, `notify`) is the user's trust decision in Codex.
  Commands the sandbox stops are not always reported as items (no row).
- Gemini: a real account or model; `--experimental-acp` builds (they need `--admin-policy` too,
  else AMark refuses); system settings of an administrator; the 10-minute MCP limit.
- A card left open by a client that drops its request without cancelling.
- A link swapped between a write's card and the write (`fs/write_text_file`).
## M8 Hardening

Parity and robustness of the three agents (Claude Code, Codex, Gemini CLI), on top of P1–P3. The parity suite now has 15 golden scenarios (was 10); all give the same transcript for stub `claude`, `codex` and `gemini`.

**1. Row texts.** A finished call of an agent's own file or web tool reads in AMark's words for every agent (`items::result_line`): "Read <path>.", "Wrote <path>.", "Edited <path>.", "Searched files for “…”.", "Looked for files matching …", "Searched the web for “…”.", "Fetched <url>.". Claude Code's own text for these varies (a sentence, the file's numbered lines, search results), Codex reports nothing for an applied change ("Applied." is gone), Gemini nothing for a read, write or search. Only the row changes; the model hears what its agent tells it. Commands keep their output, AMark's tools their result, errors their reason. Also: a Codex command that Codex itself describes as nothing but a read of one file or a search (`commandActions`) is a `Read` / `Grep` row, as Claude's tools make (any approval request about it is still about the command; seen with the real Codex: its `sed`/`cat` reads now read "Read notes.md"); an ACP `delete` / `move` with known files is the `rm -- …` / `mv -- …` command, as Claude and Codex show them (card and edit policy judge the command; without files the old `Delete` / `Move` names stay), and its row prints nothing, as that command. New scenarios: a read, a change of several files (one card covers both with "until the agent finishes"; Codex's one `apply_patch` gives the same rows and cards as two calls), a delete and a move (and a denied delete), a web search, the agent dying mid-turn. The transcript now orders a card right after its row, as the chat folds it in (Codex announces all rows of a patch before the first card). **Web search** (TODO for the merge with the security stream): Claude Code asks about its web search today, Codex and Gemini do not; the scenario answers a card where one comes and leaves it out (`IfAsked`), so it holds before and after that stream makes web search card-free.

**2. The deny reason reaches the model.** ACP's permission answer has no room for words, and a second `session/prompt` during a turn would abort the running one in Gemini CLI (`zedIntegration`). So AMark's reasons for calls it declined through a permission request (user's Deny, edit policy, private data, a command elsewhere) are the first block of the next message, marked "AMark (a note of the app, not typed by the user) …", once each, at most five, AMark's own sentences only (`acp::unheard_note`). Claude's model gets them in the tool result, Codex's through `turn/steer` in the same turn; Gemini's model one message later. A write AMark refuses through `fs/write_text_file` already carried the reason in the error.

**3. Waiting cards.** Gemini CLI's MCP timeout cannot be raised by AMark: the servers of ACP's `session/new` have no timeout field and replace a settings entry of the same name with its timeout (read in 0.72.0's `newSessionConfig`; `MCP_DEFAULT_TIMEOUT_MSEC` = 10 min), and AMark does not write Gemini's settings. So `Provider::card_wait` lets an agent shorten AMark's wait: a Gemini card ends after 9 minutes, a minute before Gemini would give up, Claude and Codex keep 12 hours. Every card says when it ends, in the same words: "If nobody answers by 14:32, this request ends and the agent is told." (`expiresAt` on the item). The expired message no longer names a duration. Tested: a Gemini card (own command and AMark tool) expires, the rows say so, an answer after the end returns false and changes nothing (no click, no permission).

**4. Protocol drift.** One rule for Codex and Gemini (`provider::version`): the tested minor version runs (Codex 0.172, Gemini CLI 0.72); a newer one runs after a real check of what AMark uses of its protocol and the chat says once "Codex 0.180.2 has not been tested with AMark (tested with 0.172.0). It passed AMark's check of the protocol, so chats run; if something does not work, install Codex 0.172.0 or update AMark."; an older one, an unreadable one, or a newer one that fails the check is refused with what to do. The checks: Codex: `codex app-server generate-json-schema` into a temporary folder, then the methods AMark sends, the notifications it reads, the requests it answers, the decisions it gives and the parameters it sets must all be there (`setup::missing_in_schema`; 40 ms; passes against the real 0.172.0, `real_codex_schema_has_what_amark_uses`); Gemini: an `initialize` in the chat sandbox before the first chat (protocol version 1, MCP over HTTP; `acp::missing`). `CliStatus` carries `tested` / `note` / `refused`; the agent picker shows the note under the agent and disables a refused one, the chat's banner shows either (same component, same words). Claude Code has no version gate (stream-json, unchanged since M2).

**6. Robustness** (`parity/robust.rs`, `parity/drift.rs`, golden `crash`): the process dying mid-turn gives one error "The agent process ended unexpectedly (exit code 3)." and the next message continues the conversation, identical for all three. The sign-in running out mid-session gives one error the window words as "<product> could not sign in. Run `<login>` in a terminal[, or set GEMINI_API_KEY], then try again." (Gemini's "not signed in" was not recognised before), and the next message works. A chat resumed after its program went away says "<product> was not found. Install it (<url>), then sign in with `<login>` in a terminal." (one `Descriptor::not_found` for all; a program given by path that is gone now reads as not found) and continues the conversation once the program is back. Another program chosen in Settings > Tools while a chat's process runs used to be ignored until the app restarted: the process is now restarted (resuming) at the next message when `locate` names another program, for every agent; a program that is gone keeps the running process.

**5. Real Codex 0.172.0** (debug build with embedded frontend, isolated `HOME`, `CODEX_HOME` in the scratch folder whose `auth.json` links to the user's own: size and time unchanged after the runs (4394 bytes, Nov 30); under the e2e lock; the window driven through its DOM by `AMARK_EVAL`, screenshots with `screencapture -l` of the AMark window). Passed: `browser_navigate` card (server-side path) allowed, then for another site denied ("AMark denied navigation …", row "Denied by you"); `apply_patch` Edit card allowed; one `apply_patch` adding `a.md`, deleting `b.md`, moving `c.md` to `d.md`: three cards (Write, `rm --`, `mv --`), files right; a pasted image ("Red"); Stop during `sleep 60` ("Stopped."); a follow-up queued during a turn sent after it. Found: Codex declines to try a patch it believes the read-only sandbox forbids unless told approval will be asked (a prompt matter, the profile and approval policy are unchanged). The same two cards under Claude stub, real Codex and Gemini stub: `docs/media/m8-hardening/edit-card-side-by-side.png`, `nav-card-side-by-side.png` (identical but for the time each card ends and the conversation above).

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1122 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc (641 library tests, 5 ignored; 144 `amark-cli`), `AMARK_REAL_CODEX=… cargo test real_codex_schema -- --ignored`.

**Not verified / limits**
- No real Gemini account: the deny note in the next message, the 9-minute card and the untested-version check ran against the stub only; whether Gemini's HTTP client gives up before 10 minutes is still not measured.
- Real Codex: no newer minor version was available, so the drift path ran against the stub's schema only (the real 0.172 schema passes the check); no sign-in expiry, no crash, no `permissions` request or elicitation.
- Gemini's model hears a decline one message later than Claude's and Codex's; if the user sends nothing more, it never does.
- A Codex read row hides the exact command (`sed -n …`) behind "Read <file>"; the command is still on a card if one comes.
- Shared files touched: `items.rs` (result line, `expires_at`), `manager.rs` (card wait, `notice_once`, restart on another program), `approvals.rs` (one sentence of the expired message), `provider/mod.rs` (`card_wait`, `Descriptor::not_found`, `CliStatus.compat`), `ApprovalCard.tsx`, `approvalText.ts`, `AgentPicker.tsx`, `CliBanner.tsx`, `errors.ts`, `types.ts`, parity stubs and goldens (`file_writes.json` changed: "written" → "Wrote $WS/notes.md.").

## Review fixes (M8) robustness

Three findings of an independent review, each confirmed with a test that failed first.

**1. Output without a line end grew without bound (MEDIUM).** Every reader of an agent's output (`child.rs` stdout and stderr, used by all three providers including Claude's stream-json; Codex's short-lived `ask`; ACP's `probe`) used tokio's `lines()`, which keeps a line until its end. A program that writes without one filled AMark's memory, and the turn never ended (red: the new golden `too_large` hung for 30 s with the old reader). Now `child::Frames` reads lines of at most `child::MAX_FRAME` = 64 MiB: a longer one is reported as soon as the limit is passed, without waiting for an end that may never come, and its rest is skipped without being kept. Why 64 MiB: the longest line in a month of Claude Code transcripts on this machine is 3.0 MB (a screenshot read back), the whole largest Codex conversation file 1.4 MB (what `thread/resume` answers with), and a request to the models carries at most 32 MB (a PDF), about 43 MB as base64. A stdout line over it ends the process (`SIGKILL` to its group: the protocol cannot go on without that message, which may be an answer or the end of the turn); the turn ends once, through the exit, with "The agent sent a message too large for AMark to read (over 64 MB), so AMark ended it. Send your message again to continue the conversation." (`child::TOO_LARGE`, same for all), and the next message continues the conversation. A stderr line is cut at 8 KiB (it only explains errors). Also: bytes that are not UTF-8 no longer end the reading (`lines()` stopped at the first one and the turn hung).

**2. A lost conversation (MEDIUM).** The three did three things when the conversation to continue was gone: Claude Code (2.1.333, checked with the real CLI: stderr "No conversation found with session ID: …", then at once, before reading any message, an error `result` with `num_turns: 0` naming it in `errors`, exit 1) showed a notice and "The agent stopped unexpectedly", the message lost; Codex a notice and "Send the message again"; Gemini a notice and the message sent into a new conversation that never saw the earlier one. Now one rule (`provider` notes, "Conversations the agent lost"): `SessionLink::conversation_lost` drops the stored id and marks the turn as ended early (`manager::Ended`); whichever comes first of the agent's error result, the exit, or the failed start then shows "The agent could not continue the earlier conversation, so this message was not sent. Send it again to start a new conversation." (`provider::CONVERSATION_LOST`) once, instead of its own words; Gemini no longer opens a new session in its place; a process that ended a turn that way is not given the next message (Claude Code is exiting: the next message raced into the dying process, "exit code 1"); the next message (or Retry) starts a new conversation with the briefing. Claude's loss is read from the result on stdout (in order with the turn), stderr still counts. The stubs can forget their conversations (`forget` next to them; a new conversation then gets a new id), and the golden `conversation_lost` holds for all three.

**3. The transcript folded refused cards (LOW).** The parity normaliser moved every card with a row into that row, but the chat (`renderItems`) leaves a `blocked` card (refused by the edit policy) where it came, so a golden could hide a difference in where a refusal shows. `parity::scenarios::folded` is now the chat's rule, documented on both sides (change them together), with a unit test on each side (a refusal reported before its row stays before it). No golden changed. New test `a_change_of_several_files_with_one_refused_by_the_policy`: Codex announces both rows of its patch before any card, Claude Code one call at a time, and for all three the refusal shows right after the refused row. It is not a golden on purpose: Codex's `apply_patch` is one call, applied whole or not at all, so when the policy refuses one file the other is not written either (its row: "Not applied: another part of the same change was not allowed."), while Claude Code and Gemini write it. The model is told why and can write that file alone; AMark cannot accept part of a Codex patch.

**How verified**: red first on the old code (production files reverted, constants only): `conversation_lost` (Claude: notice + "exit code 1", Codex and Gemini differing), `too_large` (turn never ended), `a_refusal_stays_where_it_came_as_the_chat_shows_it` ([2, 1, 3]). Then `pnpm typecheck`, `pnpm lint`, `pnpm test` (1123 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc (654 library tests, 6 ignored; 144 `amark-cli`).

**Not verified / limits**
- Real Codex and Gemini were not run for a lost conversation or an oversized message (stubs only). The Codex words ("no rollout found", "thread not found") and Gemini's (`Invalid session identifier`) are the ones matched before.
- A real Codex patch refused in part by the policy: seen only with the stub (the outcome is AMark's own decision, the same code path as the real run of M8 Hardening).
- An oversized message while no turn runs ends the process silently; the next message resumes.
- Shared files touched: `manager.rs` (`Ended`, `take_ended`, `end_turn_early`, the notice of a lost conversation removed), `turn.rs` (`Machine::turn`), `provider/mod.rs`, `child.rs`, `claude.rs`, `codex/mod.rs` (handshake error, `ask`), `acp/mod.rs` (handshake after a failed `session/load`, `probe`; not near the write-approval binding), parity stubs, `ItemViews.tsx` (comment) and its test.
## Review fixes (M8) security

Six findings of an independent review of the M8 code, each confirmed with a failing test before its fix, all fixed. The rules are in `docs/SECURITY.md` ("Findings of the M8 review (security)", R1 to R6, and the sections it points to). Every boundary added holds for Claude Code, Codex and Gemini alike where the agent has such a boundary at all.

**Per finding**
1. **R1, the shell wrapper of a Codex command** (`codex/events.rs`). Confirmed: `unwrap_shell("sh -c 'ls -a'")` gave `ls -a`, which is in the read-only tier, so a project file named `sh` would have been started without a card. Fix: the wrapper is taken off only when the first word is exactly `/bin/sh`, `/bin/bash` or `/bin/zsh` (there is no `/usr/bin` form of them on a Mac); any other line is judged whole and shown whole. Real Codex 0.172, one conversation through the provider: `ls` (sent as `/bin/zsh -lc ls`) ran without a card, `cat notes.md` had its card.
2. **R2, the agents' own folders** (`private_data.rs`: `agent_homes`, `closed_to`, `Boundary::for_agents`, `folder_open_to`). Confirmed: nothing closed `~/.codex` to Gemini's sandbox or `~/.gemini` to Codex's, Claude's deny rules named only AMark's data, and AMark's own reading tools and `fs/*` took any of them. Fix: one list of the places of the three programs (with `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME`, gcloud's application default credentials and `GOOGLE_APPLICATION_CREDENTIALS`); the manager hands every agent "AMark's data + the other agents' places + its own sign-in files" as `SpawnRequest::private`, which becomes Claude's deny rules, Codex's `deny` entries and the ACP sandbox profile; AMark's own tools (bridge, list and search walks, browser pages, `fs/*`, Codex file changes, cards, the tier) use `Boundary::for_agents`, which closes all three to every agent. A chat whose folder lies inside another agent's folder is not started with that agent, with a sentence. Real programs: under `sandbox-exec` and under `codex sandbox` 0.172, `cat` of `.claude/.credentials.json`, `.claude.json`, `.codex/auth.json` and `.gemini/oauth_creds.json` (stand-ins in a scratch home) gave "Operation not permitted", except Gemini's own under Gemini's sandbox; the real Gemini CLI 0.72.0 with a scripted model: its own `read_file` (no card) of a stand-in Codex `auth.json` failed with `EPERM`, and so did an allowed `cat`. The Keychain is not a file: a command that reads an item (`security`) has an elevated card.
3. **R3, the approval store in the sandboxes** (`guard/store.rs`: `VIEW_ENV`, `Store::open_view`, `for_check`, `view_roots`). Confirmed: both sandboxes left `policy/approvals`, `removals` and `last-valid` of the shared store readable. Fix: the shared store is closed; per chat AMark keeps `policy/views/<hash of the chat>` with copies of the records of files inside the chat's folder and its project, updated at start, before each message and on every record the app writes; the agent's process gets `AMARK_CHECK_STORE` (Codex also through `shell_environment_policy.set`), its sandbox may read that folder only, and `amark check` and the mode lookup read it when it is a real folder directly in AMark's `policy/views` with a hex name (a made-up folder is ignored). Nothing is recorded through a copy. The app itself ignores the variable. `read_by_check` is gone. Real programs (`real_check_runs_on_a_chats_view_in_both_sandboxes`, the real `amark` tool, `sandbox-exec` and `codex sandbox` 0.172, 15 and 15 cases): the approved change of the chat's project passes (exit 0); without the variable, in another project and with a made-up copy the check refuses (exit 1); both records of the shared store, a captured page and another file in `policy` are unreadable; the copy is readable, cannot be written, and the folder of copies cannot be listed.
4. **R4, a link swapped while a write's card waits** (`cards::WriteBinding`, `manager::request_approval`, `acp/files.rs::write`, `acp/mod.rs`). Confirmed with the Gemini stub: `link.md` led to `notes.md` when the card came, to a file outside the folder when it was answered, and the approved text was written there. Fix: the approval carries the resolved file and what the card said of it; the answer counts only while both still hold (every agent; Claude Code and Codex write by themselves after it), and AMark's own write for an ACP agent resolves again, requires the same file and the same verdict (folder, settings folders, `.env`, AMark's data), asks the edit policy for path and file, and writes to the resolved file without following a link that appeared since. Otherwise: "… Nothing was written. Ask again …".
5. **R5, a chat opened inside a settings folder** (`cards::warning`). Confirmed: with the chat's folder `<project>/.codex`, a write of `config.toml` had no warning. Fix: the protected names are looked for in the whole resolved destination.
6. **R6, Gemini's isolation flags** (`gemini.rs::REQUIRED`, `offers`). Confirmed: without `--extensions` in `--help` the arguments came back without it. Fix: `--admin-policy`, `--allowed-mcp-server-names` and `--extensions` are required at the check of a newer version and at every start; a flag is one of exactly that name. Real `gemini --help` 0.72.0 lists all three.

**Also touched**: the refusal sentences now name the agents' folders beside AMark's data (`acp/files.rs::PRIVATE`, `mcp/mod.rs`, `bridge/scope.ts`, `codex/requests.rs::CLOSED`, the card warning); `codex::setup` is visible inside the crate (for the real-sandbox test); the opt-in `real_codex_asks_amark_about_every_command` expected a `Bash` row for `cat notes.md`, which has been a `Read` row since M8 Hardening (the assertion was stale; the card is still about the command).

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1122 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc (658 library tests, 7 ignored; 146 `amark-cli`). Opt-in, all passed: `AMARK_REAL_CLI=… AMARK_REAL_CODEX=… cargo test real_check -- --ignored`, `AMARK_REAL_GEMINI=… cargo test real_gemini -- --ignored` (scratch-installed 0.72.0, scripted model, a home folder of its own), `AMARK_REAL_CODEX_HOME=… cargo test real_codex_asks -- --ignored` (two runs, one turn each on the account). `~/.codex/auth.json` was only read by Codex through a link in a scratch `CODEX_HOME` (4394 bytes, same modification time before and after); `~/.claude`, `~/.codex` and `~/.gemini` (which does not exist here) were not written; no test writes into AMark's real data folder (the copies of a test run lie in its temporary folder).

**Not verified / left open**
- No run in the app window in this round, no screenshots: the manager, providers, MCP server and approval flow ran in the test harness, with the real programs where named above.
- Claude Code's part of R2 and R3 (deny rules for the other agents' folders, the variable in its environment) ran against the stub; a real `claude` would write into `~/.claude`. Its commands have no sandbox, so a command the user allows can still read anything.
- Real Gemini: no account; an `amark check` started by Gemini's own shell tool was not run (the same profile was run with `sandbox-exec` directly). Whether Gemini CLI hands `AMARK_CHECK_STORE` on to its shell commands under every setting is not measured; without it the check refuses (fails closed).
- Costs: a chat opened inside a settings folder, or a worktree below one (`.claude/worktrees`), asks for every write (R5); with a login shell that is not one of the three system shells, every Codex command has a card (R1); AMark's own document tools no longer open files in any agent's folder, also for that agent (R2: `~/.claude/CLAUDE.md` in a tab is closed to the document tools; the agent's own `Edit` asks with a card); a check in another project than the chat's refuses, as does one about a protected link's target outside the project (R3).
- Not closed: Keychain items and keys in environment variables; Gemini CLI's own tools reading its own folder; a folder on a write's way replaced by a link in the instant between AMark's last look and the write.
- Files shared with the parallel robustness stream were touched away from its places: `codex/mod.rs` (the `setup` module's visibility, the spawn command, the `closed_places` call), `acp/mod.rs` (permission, write and grant code; not the handshake), `parity/gemini.rs`, `parity/codex.rs` (one assertion), new `parity/closed.rs`. `provider/child.rs` and `parity/scenarios.rs` were not touched.
## Review fixes (M8) parity races

Two parity scenarios failed now and then on GitHub's `macos-latest` and passed on the same commit in another run: `reading_a_site_until_the_agent_finishes` (the turn's permission on row 1 instead of row 2) and `a_change_of_several_files_with_one_refused_by_the_policy` (the refusal before the refused call's row). Both were real: what the chat showed (live and as stored) depended on timing, for every agent.

**Root cause**: a chat item hears about a call on two channels with no order between them: the agent's stream (rows, results), read by the provider's reader task, and AMark's side (the `approve` permission prompt, the MCP server's page-read check, an agent's approval request), which changes the items at once. The stub, like Claude Code, writes the `tool_use` line and then calls AMark; when the reader is behind (a slow runner), AMark's side comes first.
1. `site_read`: call 2 reads the page on the permission the card of call 1 gave. The MCP request does not say which call it is, so `mark_allowed` took "the newest running row of this tool and input". With row 2 not read yet and the result of call 1 not read either, that was row 1. **Fix**: the reducer keys everything AMark's side says by its call (`items::Call`): `Use(tool_use_id)` when the agent named it (it waits for that row and nothing else), `Request(n)` for one MCP request, which claims the *first* running row of that tool and input no other request has claimed, or waits and claims the first such row to arrive (requests and rows come in the order of the calls; a call's request comes before its result, and a call whose own approval was refused never reaches the server). All notes of one request (a card and permissions of several captured sites) go to one row. The golden file was right (the permission belongs on the row it let run; the card's own answer is shown folded into row 1) and is unchanged.
2. Refused by the policy: `add_blocked` pushed the refusal when the approval came; with the row not read yet, the refusal got the lower id and stood above its row (a `blocked` card is never folded: `renderItems`). The test's `items[3]` was then the row (`error`). **Fix**: the refusal is a note of its call like the others: added at once when the row is there, else as soon as the row arrives (a refusal whose row never comes is added when the turn ends; nothing waits on it, it has no buttons). The order the test and `ItemViews.tsx` expect (row, then the refusal right after it) now holds whichever channel is first. A first attempt made the missing row early instead; the load loop showed why that is wrong: with the stream two calls behind, the early row got an id before the row of the call before it (`file_writes`, 1 of 32 runs).

**Changed**: `agent/items.rs` (`Call`, pending notes keyed by call, `claimed`, `Note::Blocked`), `manager.rs` and `mcp/mod.rs` pass the call along (`request_approval`, `note_read`, `request_site_access`, `request_capture_access`; `authorize` makes one `Call::request()` per MCP request). New unit tests: `identical_calls_keep_their_own_card_and_permission_in_every_order` (every possible merge of the two channels), `a_refusal_follows_its_row_in_either_order`.

**How verified**: reproduced first with the old test binary under load (one busy loop per core, tests under `taskpolicy -b`): `site_read` failed 2 of 20 runs with exactly the CI diff. The refusal order did not show in 20 runs here; it follows from the code (`add_blocked` pushed only the card) and the new unit test covers both orders. After the fix, the whole parity suite (`agent::parity`, 52 tests), one busy loop per core: 32 runs, 0 failures. Under `taskpolicy -b` as well, the failing runs (6 of 32 with the first attempt, 2 of 2 of the scenarios while `pnpm test` ran beside them) were the harness starving: many unrelated tests at once, runs of 165 to 320 s, "the turn did not end" (`host.rs`, 30 s), version probes that timed out ("no ACP mode", "Codex did not answer") and what follows from those; the one ordering failure among them was the first attempt's (above). The old binary passed 12 of 12 runs with the busy loops alone: the race needs the throttled setting to show here. `pnpm typecheck`, `pnpm lint`, `pnpm test` (1123 passed, 4 skipped), `cargo clippy --all-targets -- -D warnings`, `cargo test` with pandoc (667 library tests, 7 ignored; 146 `amark-cli`).

**Not verified / limits**: no run in the app window. Two identical calls of an AMark tool made in parallel by the agent are told apart by order only (the MCP request carries no call id); that matches the order of the agent's calls, which is what it sends. Under heavy throttling (`taskpolicy -b`) a run can exceed the harness's 30 s per turn; `AMARK_PARITY_TURN_SECS` now raises it (`host.rs::turn_timeout`, default unchanged) for a slow CI runner.
## M9 phase 1: shell

The window of `docs/design/m9/SPEC.md`, phase 1. Review, requests and sources are phases 2 and 3; where they will go, this phase keeps the existing UI working in the new place.

**What moved where**
- **Title bar** (44 px, macOS overlay): document tabs, each with its save state (`saved`, `saving`, `draft`, `conflict`, `deleted`, `save failed`); the "Waiting for you" chip; `[Sidebar] [Margin N] [Web] [Chat]`; `Formatted | Source`; Export. `features/shell/TitleBar.tsx`, `features/workspace/TabStrip.tsx`.
- **Rail and side panel**: Files, Search, Outline, Versions. Files shows each file's agent mode as a tag (D/A/P/C, `broken` for a policy file that cannot be used), the count of open items and the legend; tags of closed files are asked for a few at a time (`features/policy/treeModes.ts`). The drawer's Versions tab, git section and history are the Versions view (`features/versions/VersionsPanel.tsx`).
- **The drawer is gone.** Its review list is `features/review/ReviewList.tsx`, shown in the margin until phase 2; Sources is a tenant of the pane.
- **Margin**: a lane (300 px; 264 under 1360) or a 56 px strip. Comment cards moved into it; their alignment code is now a card slot of its own (`features/margin/AlignedCards.tsx`, `place.ts`). The comment popover stays for the strip and the Source view.
- **Pane**: `Chat | Web | Sources`, one at a time, only the one shown mounted (`features/pane/Pane.tsx`).
- **Agent line** (`features/agentline/AgentLine.tsx`): idle one line; working with steps, last message, latest reply, queue, Stop and collapse; "Chat is open in the side pane". It is a view of the chat store; the message box is one hook (`chat/composerField.ts`) with its draft in the composer store, so a half-written message moves with the conversation.
- **Bars above the document**, at most three: one notice (conflict, broken policy, not approved, deleted file) with "+N notice"; the change bar while a change is on screen, else the formatting bar (Heading, B, I, S, `<>`, Link, Image, Comment, Cite, More, agent mode menu with the four modes and why one applies); find.
- Front matter is a collapsed line in the document. A remote image has "Allow host" where it stands (`features/images/pmAllowHost.ts`); the banner is gone. Toasts (with the review's Undo and the narrow-window notice) are bottom right of the document column, above the agent line. Export, Insert image and Paste front matter use the shared `Dialog`.
- **Status bar**: path, mode and why, one context item (tokens; in the Sources pane the citation statuses; `Ln, Col` in Source; HEAD and the reviewed commit in audit; the number of notices; the date of a version being read), agent state.
- **Menu and keys**: `toggle_drawer` is `toggle_margin` (⌥⌘R), View > Sources is new (no key), F6 / ⇧F6 go round rail, side panel, document, margin, pane, agent line. A lane or pane that goes away with the keyboard in it hands the keyboard on.
- **Agent tools**: `set_panels` and `get_ui_state` speak of sidebar, margin, browser, chat and sources (`drawer` and `drawer_tab` are removed from the schema); the briefing and tool texts say "review margin".

**Fit rules** (`stores/layoutFit.ts`, replaces `panelFit.ts`). Widths per the spec's table. Under 1100 px the tree is closed and the margin a strip. When room runs out a chat in the pane goes back to its line, then the tree closes, then the margin becomes a strip, then a web or sources pane narrows (to 296 px at least) and is hidden only when the document would get under 360 px. What was just asked for gives way last. Opening the pane closes the tree and makes the margin a strip; both can be asked back beside it, and the user's choices return when it closes.

**Decisions**
- The reading column is 640 px at the default settings, and scales with "Column width" and "Text size" (`app/reading.ts::readingWidth`); it was `70ch`. The fit rules need it as a number.
- The layout saved before M9 is migrated (`stores/layout.ts::migrateLayout`): one pane out of browser, chat and drawer sources (the browser first), the drawer's Versions tab into the side panel, its Review tab to the lane. Anything unreadable falls back to the defaults.
- The margin is `auto` until the user says otherwise: a lane while the document has changes by the agent or from outside, comments, proposals or a conflict, a strip otherwise. The user's own typing does not open it (the page would move under the caret). "Margin N" is filled only while the lane is on screen.
- A request that waits while the pane does not show the chat is answered in the agent line, with the same `ApprovalCard`. So the web page it may be about stays on screen, as it did when browser and chat stood side by side. Phase 3 places requests (page, margin).
- Colours are the boards'; control borders are darker than the boards' `line` (3:1), and light `warning` is a step darker than `wait-line` (4.5:1 on hovered chrome). `src/colorTokens.test.ts` now measures every text and boundary pair in both themes.
- Traffic lights are centred with AppKit (`window.rs::place_traffic_lights`): Tauri's `traffic_light_position` did nothing for a window with child webviews, and AppKit lays the title bar out again when a browser tab is added.

**Differences from the boards, with the reason**
- System font and the app's reading typography (17 px) instead of Inter 14 px: Inter is not bundled, and the Reading settings apply.
- The rail has four views (the spec); the Main board draws a fifth (Sources).
- The tree is a folder tree, not flat paths; changed files and recent files stay below it.
- Margin: a `Changes | Comments` switch and the old review list; no tags in the text, no change cards (phase 2).
- The review bar is the old change bar, open only while a change is focused (phase 2).
- The pane has its switcher on all three tenants (the spec); the Web board draws the browser tabs in that row. The chat's header, permission list and composer are the old ones (phase 3).
- Cite is a disabled button that says why (phase 3).
- The Versions view is 264 px (the board) and keeps the existing git section (stage, commit, blame) and history instead of "Commit file…", "Blame" and "Full history".
- The agent line has an "Open chat in pane" button; choosing another agent there starts a new chat.
- Narrow title bars: the chip says "Waiting" under 1180 px, the view switch "Fmt | Src" under 900 px, Export is left to the File menu under 880 px. Every tab carries its save state (the spec; the boards show it on the active one).
- No countdown on the chip or the card (phase 3).

**Seams for phase 2**
- Lane cards: `LaneCard { id, anchor(): number | null, selected?, node }` into `<AlignedCards host cards>`; the host of a document's editors is `useDocHosts` (`features/editor/hosts.ts`); `placeCards` keeps the selected card at its text and moves the others. Comments come from `useCommentCards(doc, mode)`. Change, proposal and conflict cards join the same array; then `ReviewList` and the switch (`margin/store.ts`) go.
- Review bar: the middle slot of `shell/DocBars.tsx` (`useReviewOpen`, `ChangeBar` in `review/Banners.tsx`). Audit and propose bars: a `NoticeId` in `shell/notices.ts`, or a bar in `DocBars`.
- "To review", next undecided file: `sidebar/openCounts.ts` (`useOpenFiles`, `openCount`), `margin/items.ts` (`openItems`).

**Seams for phase 3**
- Request slot: `<Margin waiting={…} waitingMarker={…}>` in `shell/Shell.tsx` (top of the lane; the strip's marker). Remove `WaitingCards` from `AgentLine.tsx` when requests have their places.
- Chip: `chat/WaitingChip.tsx` (`showWaiting` focuses the first pending card on screen).
- Pane: `features/pane/Pane.tsx`; tenants through `useLayout().setVisible("browser" | "chat" | "sources")`.
- Cite: `CITE_LATER` in `workspace/FormattingBar.tsx`. Focus mode (board A26) is still the old dimming mode.

**Left for phase 4**: the accessibility list of the spec (announcements, ⌥Enter on links, keyboard into the page, tab moves with ⌥⇧ arrows, menu items for mouse-only commands, 12 px for the older panels' small text), the narrow fits end to end, README media.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1155 passed, 4 skipped), `cargo test` (667 library tests, 7 ignored; 146 `amark-cli`), `cargo clippy --all-targets -- -D warnings`. New tests: fit rules (`stores/layoutFit.test.ts`), saved layout and migration (`stores/layout.test.ts`), shell, pane switching, slots, dividers, hand-on of the keyboard (`layout/layoutUi.test.tsx`), lane placement (`margin/lane.test.tsx`), agent line (`agentline/agentLine.test.tsx`), dialogs' focus (`components/dialogs.test.tsx`), "Allow host" (`images/allowHost.test.ts`), contrast (`colorTokens.test.ts`). Real app: debug build with embedded frontend, a profile of its own (`HOME`, `CFFIXED_USER_HOME`), the parity suite's stub agents, a made-up project and a local test page, driven through `AMARK_EVAL`; window-only captures at 1440×900, 1280×800 and 760×600 beside the boards in `docs/media/m9/p1/`. Measured: 48 / 200 / 300 / 600 at 1440, 48 / 180 / 264 / 508 at 1280, document 668 px beside the pane; the native page view covers its slot exactly (also after zooming the window); a pre-M9 layout migrated at start; double click on the title bar zooms and restores (synthetic events through Tauri's drag script).

**Not verified**: dragging the window and double clicking with a real mouse; real keyboard chords; VoiceOver; traffic lights in full screen and the title bar at zoom other than 100 %; real agents (stubs only); the audit, propose and conflict bars in the running app (component tests only).

## M9 phase 2: review in the margin

The margin, the review bar and the many-files views of `docs/design/m9/SPEC.md`. Requests, browser, sources and focus mode are phase 3.

**When a review is open** (`review/openRule.ts`). A file has something to decide when it has at least one undecided item against its baseline: a pending change, an open proposal, or a conflict with the file on disk. Comments are not decisions. The review opens by itself when any of that is somebody else's (an agent's or outside change, a proposal, a conflict). Changes the user typed alone do not open it, because the bar and tags would appear under the caret at the first keystroke; going to one (⌥⌘→, a click on the change, its card) opens it, and "Back to writing" closes it. Once open it stays open while anything is undecided.

**The model**
- `review/ledger.ts`: numbering and decisions, per file. Changes share one sequence (the letter says who), comments and proposals have one each. A tag keeps its number through accepts, typing inside the change, Undo and a restart; when everything is decided the next item starts at 1. Stored in the new column `working_baselines.ledger`. In audit files the letter follows the commits (an agent as author or co-author is `A`).
- `review/items.ts` and `session.ts`: the one list of a file (changes, proposals, conflict, comments) that tags, cards, the bar, "To review", outline counts and search tags are made from.
- `review/pending.ts` and `toReview.ts`: closed files answer from their stored review (`review_pending`: only files AMark keeps a baseline of, below the open folder, at most 2 MB each).

**What is where**
- Review bar and Review options: `review/ReviewBar.tsx`, `ReviewOptions.tsx`; narrow form ("Accept all", "More") under 800 px of bar. Audit and propose bars: `ModeBars.tsx`.
- Tags, proposal text, conflict frame, block bar: `review/decor.ts`, drawn by both editor plugins. Comment markers in Source are a tag and a muted `<!--amark: …-->`.
- Cards: `margin/ReviewMargin.tsx`, `ChangeCards.tsx`, `ConflictCard.tsx`, `proposals/ProposalCard.tsx`, comment cards in `comments/CommentGutter.tsx`; which share a card: `margin/groups.ts`; placement: `place.ts`. In the strip the selected item is a popover (`ItemPopover.tsx`). `ReviewList.tsx` and the `Changes | Comments` switch are gone.
- "Ask about A3" and "Also ask the agent": `review/ask.ts` sends an ordinary message through `chat/store.send` with the change (tag, file, line, old and new text, reason) attached; the card reads its thread back from the chat's messages by a key line in the attachment (`agent_sessions_mentioning` finds the chats). No second chat.
- Related items: the MCP server adds `_turn` (chat and user message) to `edit_document`, `insert_text`, `propose_edit` and `add_citation`, after the schema check (schemas are closed, so a client cannot send it). Stored as `agent_reasons.turn` and `Proposal.turn`.
- Old version: `versions/VersionPane.tsx`, `VersionBar.tsx`, `VersionPaused.tsx`, `marked.ts` (block-paired word diff drawn by a small rehype plugin).
- ⌥⌘] / ⌥⌘[ are next / previous undecided file (they were the changed git files; the arrows in "Changed files" remain).
- Database migration 6 adds the two columns.

**Rules chosen here**
- "A card never moves more than one block from its text": measured for cards as they stand unopened. Where full cards would crowd, they take their one-line form first, and what still would be pushed further is folded into its neighbour. An open card pushes the ones after it down while it is open (as in boards A3 and A12), and moves up if it would hang below the lane.
- Three or more changes of a block are a stack; a stack that takes in only a thread keeps the block's title and "Accept block".
- "Accept remaining N" and "Accept all in file (N)" accept pending changes. Proposals and the conflict are decided on their cards; "x of N decided" counts them too.
- Rejecting a single change now offers Undo.

**Differences from the boards, with the reason**
- System font and the app's reading typography, as in phase 1; the bar's last action wraps to a second row at 1440, with a dismiss button.
- "Not approved · outside AMark, 08:12": AMark cannot know which program wrote, so no "git pull"; the time is when it first saw the text.
- "First opened" can be chosen once the review has compared with something else (that baseline is then kept as the version "First opened"). Files whose baseline had moved before this version have none.
- "Resolved" in Review options lists what the review has decided; a resolved comment thread is removed from the file, so it cannot be shown.
- A conflict: the "not approved" notice waits for it and no longer shows its diff meanwhile; with no such notice a short one points to the card. "Keep my version" is filled, as drawn (M7 had no weight on either).
- A propose file with text changes of its own has the review bar, and the propose bar counts as the least pressing notice (behind "+1 notice" when another waits); with only proposals the propose bar takes the review bar's place.
- "To review" lists files by path.

**Limits**
- A card's thread is keyed by the change's old and new text: if that text changes afterwards (further typing in it), or the file is renamed, the thread stays in the chat but leaves the card.
- Related items exist only for edits and proposals through AMark's tools from its own chats; an agent's own file edits and outside MCP clients carry no turn.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1203 passed, 4 skipped), `cargo test` (671 library tests, 7 ignored; 146 `amark-cli`), `cargo clippy --all-targets -- -D warnings`. New tests: review-open rule, numbering (also across close and reopen through the service), stacking and the one-block rule, ask message shape and thread, related items, to-review order and next file, old-version focus and Esc, Source-view tags, lines and anchoring, announcements, bars, outline counts and search tags. Real app: debug build with embedded frontend, a profile of its own, the stub `claude` making real MCP calls, a made-up git project, driven by `AMARK_EVAL` through `scripts/verify-run.sh` (background, never active), window-only captures at 1440×900 and 1280×800 in `docs/media/m9/p2/`; numbering checked across a restart there. The runs found and led to fixes for: tags without a frame under Milkdown's styles, cards overlapping an answer that arrived, a tag landing on the next block, audit letters, a numbering lost at reopen, and a garbled old-version diff. The earliest captures, before `verify-run.sh` existed, resized the window through System Events.

**Not verified**: real keystrokes and mouse (⌥⌘ chords, Tab to tags in the editors), VoiceOver, real agents (stubs only), the new-comment card with "Also ask the agent" in the running app (jsdom only), performance with 200 changes (phase 4).

## M9 phase 3: agent, browser and sources

Phase 3 of `docs/design/m9/SPEC.md`: requests by what they are about, the Web pane's rows, the
Sources list and the captured copy, Cite, the selection menu, the chat in the pane, focus mode.

**What is where**
- **Requests**: `features/chat/placement.ts` (the rule and the countdown, pure), `requests.ts` (the
  waiting cards of every chat, `showRequest`), `RequestCards.tsx` (margin, web, strip popover, focus
  popover, the transcript's stub). `WaitingCards` is gone from the agent line. The card has `kbd`s,
  `aria-keyshortcuts`, "Keys work in a moment." and, when the request ends within 15 minutes, `8:12`
  and a meter; the chip shows the same.
- **In the page**: `agent.js` draws a label beside the outline; both hold still with Reduce motion,
  and so does the flash before an action.
- **Web pane**: tabs say `waiting` / `reading` / `acting` / `failed` / `sign in`; rows in order
  notices, "Captured as source", sign-in, download question, find; sign-in and download questions
  are announced from outside the panels; "Focus page" and F6 (`browser/pageFocus.ts`,
  `browser/events.rs`).
- **Sources**: one card per citation (`SourcesTab.tsx`), captured pages not cited with View and
  Delete; the captured copy with number, status, `1 / 2`, `Captured copy | Live page`, footer, All
  sources and Re-check all; Enter on a citation mark in both views.
- **Cite**: `sources/cite.ts` and `CiteDialog.tsx`; `insertCitation` takes `{ at }` (the cursor),
  `retargetCitation` rewrites a footnote; the editors give the cursor's place in the Markdown
  (`cursorOffset`; the Formatted view serialises a copy of the document with a mark at the caret).
- **Selection menu**: B, I, S, `<>`, Link, Comment, Cite, Ask agent, as words.
- **Chat**: agent line as board A2; the pane as A21 (header, "This chat works in …", transcript, the
  sign-in error with Copy command and Retry, composer with words and tokens · cost). Chats, New chat
  with and Permissions close on focus-out.
- **Focus mode**: only the document, a title line (file, save state, chip, open items, Leave focus)
  and a status line. A layout flag, so the fit rules, menu checks and F6 follow; the editors stay
  mounted.

**Decisions**
- The margin on "auto" opens its lane for a waiting request, as for the agent's changes.
- A request of another chat is placed too, with the chat's name; Escape in the shown chat is only
  about that chat.
- The meter's whole is the time left when the request was first seen.
- "Ask agent to find a source" keeps today's behaviour: the message is put in the box, not sent.
- "Capture again" loads the page again (a re-check, which captures it) and opens the picker on the
  new capture, so that the citation can be moved to it.
- Asking for a panel (menu, key, a citation, a tab link, Ask agent) ends focus mode.

**Differences from the boards, with the reason**
- The pane keeps its `Chat | Web | Sources` switcher above the captured copy (phase 1's rule), and
  the browser tabs stay in view with "Live page", so that the other tabs are in reach.
- Verified cards show no quote; changed and gone cards have, besides the spec's two actions, "Ask
  agent to update" and "Remove citation" as links (they were there before).
- "Captured as source" shows `[n]` only when the document cites that capture; otherwise the title.
  It keeps a second link, "In Sources".
- The captured page's screenshot is folded until asked for.
- "Always in this chat" keeps the line that says how long it lasts (M7), so the card is taller than
  A7's; with the countdown on screen the end-time sentence is for screen readers only.
- The selection menu has no "Inline math" (the spec's list); `$…$` and the "/" menu still make it.
- Attachments of a selection in the Formatted view read "retrieval.md, selection", not a line number.
- Focus mode dims the other paragraphs to 0.68 (was 0.3), for contrast.
- The model picker is in the chat header as a native list ("Gemini · default model"); there is no
  "Thought for 12 s", the agents do not report it.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1192 passed, 4 skipped), `cargo test`
(667 library tests, 7 ignored; 146 `amark-cli`; the parity suite 52 passed, 3 opt-in ignored),
`cargo clippy --all-targets -- -D warnings`. New tests: placement, countdown, one place at a time,
keys only to a card on screen, focus mode (`chat/placement.test.tsx`), the label and Reduce motion
(`browser/agent.test.ts`), the way into the page and the questions (`browser/pageFocus.test.ts`),
Cite in both editors and retargeting (`sources/cite.test.ts`), the four statuses
(`sources/statusCards.test.tsx`), Enter on citation marks (`sources/marks.test.ts`). Real app: debug
build, a profile of its own, the Gemini stub (with element refs looked up in its copy), a made-up
project and a local test page, driven by `AMARK_EVAL`; window-only captures in `docs/media/m9/p3/`.
Measured at 1280: 48 / 668 / 56 / 508. "Focus page", Enter in the address bar and F6 were checked
against the window's first responder with the debug script's steps (`user_keycode`, new).
The runs were switched to `scripts/verify-run.sh` (background) when it arrived on `main`; the first
ones before it brought the window forward, and one picked up the user's own typing.

**Not verified**: a physical keyboard in the page and F6 from it (a background window is never
key); real mouse clicks; VoiceOver; Reduce motion in the real app (tests only); real agents (stubs
only); in the real app, Enter on a mark in the Source view and writing a citation from the Cite
picker (both are tests only; the picker itself is captured).

**Left for phase 4**: ⌥Enter on links, tab moves with ⌥⇧ arrows, menu items for mouse-only commands
(also "Focus page", "Cite" and "Ask agent"), keyboard into Crepe's selection menu, 12 px in the older
panels, `get_ui_state` saying that focus mode is on.

**Merged with phase 2** (`main` at 870ab8a, into this branch): the lane opens for phase 2's reasons
and for a waiting request; the old-version view leaves a request card's Escape ("Deny") to the card;
the card of a change whose text stands beside the request is placed below the request instead of
above the card slot, where it was clipped (`margin/AlignedCards.tsx`, found in the running app);
`.am-kbd` and `.am-meter`, added by both, are one. On the merged tree: `pnpm typecheck`,
`pnpm lint`, `pnpm test` (1241 passed, 4 skipped), `cargo test` (671 library tests, 7 ignored; 146
`amark-cli`; parity 52 passed), clippy; `a2-request-light` and `a7-browser-light` in
`docs/media/m9/p3/` are of the merged app, the other captures of the branch before the merge.


## M9 phase 4: hardening

The accessibility list of `docs/design/m9/SPEC.md`, the items phases 2 and 3 left, feature parity
with the app before M9, the four widths in both themes, and the races found on the way.

**Keyboard and menus**
- **Menus for what had only a key.** A new **Review** menu: Next / Previous Change, Accept / Reject
  Change, Next / Previous Undecided File, Next / Previous Comment, Undo Last Review Action, Review
  Options…, Agent Mode ▸ (Direct, Audit, Propose, Comment), Next / Previous Changed File (Git), Show
  Change Cards, Show or Hide Comment Cards / Markers. Format: Follow Link ⌥↩, Cite…, Selection Menu
  ⌥F10, Ask Agent About Selection. Edit: Select Next / All Occurrences. View: Focus Web Page ⌥⌘↓,
  Files, Outline, Versions. File: New Agent Chat. The review keys still run from the capture-phase
  listener (`review/shortcuts.ts`, now `runReviewCommand`), which the menu items call too; a key the
  listener takes is not passed on to the menu, so nothing runs twice.
- **⌥Enter follows the link at the cursor** in both views (`links/keyFollow.ts`): headings and
  documents as ⌘-click does (with the outside-file confirmation), a web address in the browser pane.
  Without a link the key is left to the editor; WebKit then hands it to the menu item, which stays
  quiet for 400 ms after an editor let ⌥Enter through, so typing ⌥Enter in text says nothing.
- **Tabs move with ⌥⇧← / ⌥⇧→** on the focused document tab (`useTabStrip`'s `move`); the tab keeps
  the keyboard. Browser tabs cannot be reordered (no reordering in the browser host), as before.
- **The selection menu from the keyboard**: ⌥F10 (or Format > Selection Menu) with text selected puts
  the keyboard on Crepe's bar, now a `role="toolbar"` named "Selection" with one tab stop; arrows,
  Home and End move, Enter and Space press (Crepe runs items on `pointerdown`, so the key dispatches
  one), Escape goes back to the text (`editor/selectionToolbar.ts`).
- **Tab works everywhere** (`components/tabOrder.ts`). WebKit's own Tab order skips buttons unless
  macOS "Keyboard navigation" is on, which `Dialog` already worked around; now the app moves Tab in
  document order everywhere outside the editors (Tab indents there), menus and modal dialogs. A
  popover (`role="dialog"` or `data-tab-scope`: Review options, the request popover, chats, the agent
  picker, the strip's item popover) keeps Tab inside until Escape.
- **Focus mode**: F6 goes round the title line (waiting chip, open items, Leave focus) and the
  document; before, only the document.
- Review options close when the keyboard leaves them (found in the running app).

**Screen readers**
- Announcements said in the same moment are joined (a conflict arriving and the selection moving to
  it); before, the last one silenced the others (`review/announce.tsx`).
- The find bar says its counter when it settles ("3 of 12 matches", "No results") and its replace
  message; the folder search says its summary ("4 matches in 2 files.", "No results in the folder.",
  the error). Both through the one polite region.
- Live regions that were `display: none` while empty (`empty:hidden`: working status, key guard,
  last action, toasts, window-too-narrow, the agent line's status) stay in the page (`empty:sr-only`),
  so what appears in them is read out.
- Search toggles are named "Match case", "Whole word", "Regular expression" in both find bars.
- Labels for the commit message and the "branch, tag or hash" field; `aria-expanded` on folder-search
  file groups, the glob switch, Show blame and an enlarged chat image.
- `get_ui_state` reports `focus_mode` and `typewriter_mode`, and its note tells the agent that
  showing a panel ends focus mode.

**Phase 2 leftovers**
- **Bars**: the audit and propose bars are no longer notices. They stand on top of the review (or
  formatting) bar as one group, the second of the three bars, so "+1 notice" can never hide them. A
  propose file with only proposals has the propose bar alone there.
- **Files**: a closed folder shows how many items are open in the files below it (sum of the files'
  counts). Agent modes stay per file: they show when the folder is opened, and Files > To review
  lists every waiting file with its mode and counts without opening anything. That is the decision.
- **"– / N"** read as a broken number: with nothing chosen the bar says "10 items" (screen readers:
  "10 items to review, none selected"; the title says which key goes to the first).
- **200 changes in one file**: `review/perf200.test.tsx`, run with every `pnpm test` (budgets ten
  times what was measured; `AMARK_PERF=1` prints). Measured in jsdom on this machine:

  | Work | Time |
  |---|---|
  | computeChanges (200 word changes) | 3.6 ms |
  | syncSession (items, numbering) | 1.1 ms |
  | groupItems (cards, stacks) | 0.7 ms |
  | mergeCrowded (folding, crowded worst case) | 0.8 ms |
  | placeCards | < 0.1 ms |
  | margin, first render | 55 ms |
  | margin, re-render on selecting an item | 25 ms |
  | Formatted view keystroke with 200 tags (median / worst of 20) | 0.5 / 3.2 ms |
  | Formatted view flush (serialise, debounced) | 60 ms |
  | Source view keystroke (median / worst of 20) | 0.5 / 2.6 ms |

  Nothing needed fixing. Layout cost in WebKit (the anchors of 200 cards) is not in these numbers.

**Text size**: everything that was 10.5, 11 or 11.5 px in the older panels (git, search, chat rows,
settings, versions, welcome, export, outline, citation numbers, HTML comments in the text) is 12 px.
Only tags stay 10.5 px. `src/textSize.test.ts` fails on any class or stylesheet size under 12 px
except rules named for tags.

**Feature parity.** Restored in the new layout: Undo of a review action (the toast now holds it
whenever no review bar shows the last action: no review, a bar under 800 px, only proposals, an old
version, focus mode; and Review > Undo Last Review Action); the agent mode while a review or an old
version is open (Review > Agent Mode); compare-with while nothing is pending (Review > Review
Options… opens the same popover under whatever bar is there); Versions, Outline and Files by menu
(the drawer's ⌥⌘R route went with the drawer); stepping through git's changed files (Review menu,
since ⌥⌘] / ⌥⌘[ now step through undecided files).

| Feature (before M9) | Route now |
|---|---|
| Bold, italic, strike, code, headings, lists, quote, code block | Format menu and keys; formatting bar; selection menu (⌥F10) |
| "/" menu, tables, math, mermaid (edit source) | Crepe in the document, unchanged |
| Undo / redo | Edit menu, ⌘Z / ⇧⌘Z |
| Formatted / Source | View menu, ⌘R, title-bar switch |
| Select next / all occurrences | ⌘D / ⇧⌘L, Edit menu (Source view) |
| Line numbers, reading settings, zoom | Settings > Editor; View > Zoom |
| Save state | each tab, focus title line |
| Focus / typewriter | View menu, F8 / F9, Leave focus |
| Links: insert, edit, remove / follow / outside-file confirmation | ⌘K / ⌥↩, ⌘-click, Format > Follow Link / dialog |
| Images: insert, paste, drop, allow remote host | ⇧⌘I, Format menu; paste and drop; "Allow host" at the image |
| Front matter panel, paste dialog | collapsed line in the document; dialog on paste |
| Find / replace, folder search | Edit menu, ⌘F ⌥⌘F ⌘G, ⇧⌘F; rail |
| Outline | rail, View > Outline |
| Comments: add, reply, resolve, undo, next / previous, hide cards, markers, authors | ⌥⌘M, card buttons, toast or bar Undo, Review menu and ⌃⌘←/→, ⇧⌘C, ⇧⌘M; Settings > Review |
| Review: provenance, step, accept / reject one and all, confirm, undo, reasons | tags and cards; ⌥⌘←/→, ⌥⌘A, ⌥⌘⌫, Review menu; bar's Accept remaining / Reject all (confirm); Undo in bar, toast or menu |
| Baseline choices, granularity | review bar > Review options; Review > Review Options…; Settings > Review |
| Outside merge, conflict, deleted file "Save again", rename follow, trash keeps draft | notice bar and conflict card; automatic |
| Versions: save named, view, restore, rename, delete, compare | ⌘S, Versions view (rail, View > Versions), version bar |
| Git: trust, changed files, since base, stage / unstage / commit, blame, history | Files and Versions views; Review > Next / Previous Changed File |
| Policy modes, broken policy, front matter override | formatting bar's mode menu, Review > Agent Mode; notice; explained in the menu |
| Proposals: accept, accept anyway, reject with reason, dismiss, other files | card; ⌥⌘A / ⌥⌘⌫; Related … Open, Next file ⌥⌘], To review |
| Audit mode | audit bar (with the review bar), cards, commits list |
| Export, shortcuts overlay, copy diagnostics | File > Export…, title bar; Help menu, ⌘/ |
| Chats: new with agent picker, list, rename, delete, resume, new in folder, banners | pane "+", agent line agent button, File > New Agent Chat; pane title list |
| Composer: model, attachments, paste / drop image, queue, stop, retry, thinking, tool rows, show in document | pane composer and header; both composers; Esc stops |
| Approval cards, permissions and withdraw, refused-by-mode, browser autonomy | margin / web / strip / focus popover, chip; ⌘↩ ⇧⌘↩ Esc; pane header; Settings > Agent |
| Browser: address, back / forward / reload / stop, tabs and overflow, find, not secure, sign-in, downloads, notices, failed page, suggestions, open externally | Web pane; ⌘L ⌘T ⌘W ⌘F; Focus Web Page ⌥⌘↓ |
| Sources: capture, list, statuses, jump, captured copy, re-check, remove, captured pages, ask agent | Web pane capture; Sources pane (View > Sources); Enter on a citation |
| Welcome, recent, drafts; Finder / drag / CLI; session restore; quit with unsaved text | welcome; File > Open Recent; Files; unchanged |
| File tree: new, rename, trash, reveal, ⇧F10 menu | Files view, F2, ⌘⌫, ⇧F10, "⋯" |
| Settings sections, README | ⌘, |

Kept as they are, mouse or Tab only, as before M9: back / forward / reload, capture, the cards' own
buttons, resolve (all reachable by Tab now). The audit "Reject all" dialog has no reason field (added in M9 review fixes; the
selected card has one). The browser screenshot attachment while the chat is in the pane (the page is
not on screen then) was not checked in the running app.

**Accessibility checklist** (SPEC "Accessibility work folded into M9")

| Item | Done | How verified |
|---|---|---|
| New controls reachable, visible focus ring | yes | Tab order (`tabOrder.test.ts`), F6 regions (`a11y.test.tsx`, `shell.test.tsx`), focus ring rule in `index.css` (contrast in `colorTokens.test.ts`) |
| Tags, markers, strip buttons, cards are named buttons | yes (phase 2/3) | `decisions.ui.test.tsx`, `sourceMargin.test.tsx`, `lane.test.tsx` |
| Citation marks open with Enter (and Space on the Source dot) | yes | `sources/marks.test.ts`; Space added here |
| ⌥Enter follows a link in both views, listed in shortcuts | yes | `links/keyFollow.test.ts`; listed through the registry (`keymap.json`) |
| Divider reset by Enter | yes (phase 1) | `layoutUi.test.tsx` |
| Keyboard into the web page, F6 out | yes (phase 3) | `pageFocus.test.ts`, `panel.test.tsx`; menu item added, run in the app |
| Tabs move with ⌥⇧← / ⌥⇧→ | yes, document tabs | `a11y.test.tsx` |
| Menu items for shortcut-only commands | yes | `window.rs` test `shortcut_only_commands_have_menu_items`, `keymap.test.ts`; menu commands run in the app |
| Transcript `role="log"`, "Working…" polite | yes; regions stay mounted | `agentLine.test.tsx`; source read |
| Review position, conflicts, not approved, proposals announced | yes; no longer overwrite each other | `announce.test.tsx`, `a11y.test.tsx`; in the app ("Change 1 of 2, Outside AMark, replaced rule") |
| Find counter, folder-search summary announced | yes (new) | `a11y.test.tsx` |
| Download and sign-in questions announced | yes (phase 3) | `pageFocus.test.ts` |
| Request card `aria-keyshortcuts`, `kbd`, key-guard words | yes (phase 3) | `placement.test.tsx` |
| Search toggles named | yes (new) | `a11y.test.tsx` |
| Inputs labelled | yes; two fixed | source read of every `placeholder=` |
| `aria-pressed` / `aria-expanded` | yes; four added | source read |
| No state by colour alone (badges, tab states, selected row bar, git letter + word, higher risk) | yes; selected bar added to changed files, chats, outline, settings | source read, captures |
| Palette: text 4.5:1, borders 3:1, both themes | yes; no new tokens | `colorTokens.test.ts` |
| UI text ≥ 12 px (tags 10.5 px) | yes | `textSize.test.ts` |
| Window-too-narrow notice pauses on hover and focus | yes | `a11y.test.tsx` |
| Landmarks: main; labelled margin, pane, rail, side panel, status bar | yes | `a11y.test.tsx` |
| Tab order, WebKit skipping buttons | yes, app-wide | `tabOrder.test.ts` |

**Races and edges**
- **Deciding while the agent writes.** A change's id carries its place, so an agent edit above a
  change renumbered it and Accept / Reject on its card failed with the message meant for agents
  ("List the changes again and use the fresh ids"). The user's controls now follow the change they
  saw: same kind, old and new text at the same place of the baseline (`currentChangeId`); when the
  change itself was edited meanwhile, nothing is decided and the user is told so in their words.
  Double clicks decide once. `review/races.test.ts`.
  *Correction (M9 review fixes):* the code did not do only that. When nothing matched at the same
  place of the baseline it also took a sole change with the same text anywhere in the file, so a
  stale card could decide another paragraph; and the keyboard path re-selected the first look-alike
  within 400 characters. Both are fixed below (findings 1 and 2).
- Focus mode with a popover open: the popover goes with its bar; one asked for from the menu is not
  opened again by itself afterwards. Pane switching while a request waits and an old version entered
  with requests waiting were covered in phase 3 (`placement.test.tsx`); layout across a relaunch
  with a pane tenant open is now tested (`layout.test.ts`: the tree comes back when the pane closes,
  focus mode is not kept).

**Fits and themes** (window-only captures in `docs/media/m9/p4/`, `doc-*` and `pane-*` with the
Sources pane, light and dark, a made-up project with outside changes and a comment, background run):

| Window | Rail / tree / document / margin / pane |
|---|---|
| 1440×900 | 48 / 200 / 892 / 300 / –; with the pane 48 / – / 736 / 56 / 600 |
| 1280×800 | 48 / 180 / 788 / 264 / –; with the pane 48 / – / 668 / 56 / 508 |
| 1100×800 | 48 / – / 788 / 264 / – (tree closed first, "too narrow" notice); with the pane 48 / – / 668 / 56 / 328 |
| 760×600 | 48 / – / 656 / 56 (strip) / –; with the pane 48 / – / 360 / 56 / 296 |

At 1100 a card below the last text can stand under the lane's foot until the page is scrolled.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1276 passed, 4 skipped), `cargo test`
(672 library tests, 7 ignored, among them the parity suite: 52 passed, 3 opt-in ignored; 146
`amark-cli`), `cargo clippy --all-targets -- -D warnings`. New tests: `tabOrder.test.ts`,
`textSize.test.ts`, `layout/a11y.test.tsx`, `links/keyFollow.test.ts`, `app/parity.test.tsx`,
`review/races.test.ts`, `review/perf200.test.tsx`, and additions to `docBars.test.tsx`,
`shell.test.tsx` (folder counts), `handlers.test.ts` (focus mode), `layout.test.ts`, `window.rs`.
Real app: debug build with embedded frontend, `scripts/verify-run.sh` (background, own profile, never
active), driven by `AMARK_BROWSER_SCRIPT` steps (`command`, `main_js`, `save_main_png`); window size
and theme set in the profile's database between runs. The menu commands (Review Options…, Next
Change, Show Versions, Follow Link, Undo Last Review Action, comment cards, Next Undecided File) were
run through the same event the menu sends.

**For phase 5's security review**: ⌥↩ on a web address in a document opens it in the browser pane
(the user's key on a link the document chose, as a click on a link in a page would); the agent can
then read that page like any other the user opened.

**Not verified**: physical keys (⌥↩, ⌥⇧←/→, ⌥F10, Tab, F6 in focus mode) and clicks on the native
menu itself; whether WebKit passes an unhandled ⌥↩ to the menu (the quiet window is there for it);
VoiceOver (live regions that stay mounted, joined announcements, the selection toolbar's role);
real agents (stubs only); WebKit layout cost with 200 cards; the browser screenshot attachment
while the chat is in the pane.

## M9 review fixes

The findings of the independent review of M9 (phase 5), each with a test that failed before its fix.
Security findings (approval cards, requests, links, the source viewer) were fixed in parallel elsewhere.

| # | Finding | Fix | Test |
|---|---|---|---|
| 1 | ⌥⌘A / ⌥⌘⌫ decided the first of two identical edits when the second was selected: `recompute` moved the selection to the first look-alike within 400 characters even though the selected id still existed. | The selection keeps its exact id; when an edit elsewhere renumbered it, it moves only to the one change with the same kind and text at the same baseline range (`resolveIn`, `service.ts`), else nothing is selected. | `races.test.ts` "1. the keyboard decides the selected one…", "1. a recompute keeps the selection…" |
| 2 | A stale card could decide a different paragraph: after the baseline-place check failed, `currentChangeId` took a sole surviving text match anywhere. | The text-only fallback is gone. A change whose place cannot be confirmed is refused: "… changed while you were deciding, or AMark can no longer confirm where it is in the file. Nothing was decided. Look at it again, then decide." Phase 4's entry is corrected. | `races.test.ts` "2. a stale card never decides…" |
| 3 | Accept block failed after an unrelated edit above the stack: resolving the first id recomputed and replaced the list the next id needed. | `currentChangeIds` takes the shown list once, refreshes once and resolves every member against that snapshot; the block is accepted as one batch with one Undo. "Accept remaining" / "Accept all in file" and "Reject all" did not fail this way (they took the fresh list), but they decided changes that had arrived after the bar was drawn: now they decide what was shown (outside audit; audit's Accept all still marks everything committed as reviewed), and say how many could not be confirmed. | `races.test.ts` "3. Accept block after an unrelated edit ABOVE…", "3. Accept remaining…", "3. Reject all…" |
| 4 | With an old version open the live editor stayed reachable: Tab stops included editables behind the overlay, and review keys acted on the live text. | The editors and their popovers are wrapped in an `inert` subtree while a version is viewed (`DocEditor.tsx`; `tabStops` already skips `[inert]`). `viewingVersion()` (`versions/store.ts`) gates Accept / Reject / New comment in `runReviewCommand` and every command that writes into the document (`onDocument` in `commands.ts`), with "You are reading an old version, which is read only. Go back to the document (Esc) first." | `docEditorVersion.test.tsx` "4. makes the live editor inert…", `races.test.ts` "review keys that change the document do nothing…" |
| 5 | Escape in one document closed a background tab's version view (each mounted `VersionPane` listened on `window`). | The view registers its Escape listener and takes focus only while its document is active (`VersionPane active`); leaving restores the editor's focus only for the active document. | `docEditorVersion.test.tsx` "5. Escape in another document…", "5. the active document's view still leaves…" |
| 6 | Two identical replacements shared one Ask thread (the key was path + old + new text). | Ledger entries have a `uid` (kind, number, first-seen time), stored with the ledger (older stored ledgers get one on reading); the thread key and the attachment's key line use it. Threads asked before this change keyed by text no longer show on the card (they stay in the chat). | `ask.test.ts` "6. two changes with the same text have threads of their own", `ledger.test.ts` "6. two items with the same text get identities…" |
| 7 | Reopening a large review renumbered open changes: the stored ledger kept only the last 600 entries. | `prune` drops only decided and gone entries, oldest first, never an open one; dropped decisions are counted in `history` (stored as `h`) so "x of N decided", the author totals and the position count do not move. | `ledger.test.ts` "7. a large review keeps every open item's number…", "7. dropping old decided history keeps the decision totals" |
| 8 | In focus mode the selected card (with Accept / Reject) could stand over the document: focus mode reports `lane: false`, read as "strip". | `stripShown` (`stores/layout.ts`): the strip is on screen only outside focus mode; `ItemPopover` opens only then. | `margin/itemPopover.test.tsx` |
| 9 | Pick a captured page could rewrite another citation when the footnote changed while the picker was open. | `beginRetarget` keeps the footnote's text; `writeCite` checks it again after the asynchronous quote check, right before writing, and refuses with `CITATION_CHANGED` when it differs. | `cite.test.ts` "9. … writes nothing when the footnote changed…" (and "writes when the footnote is as it was") |
| 10 | Author-count buttons in the review bar stayed when no open item of that author remained (the tally counts decided ones). | The buttons count open items of their author and go away with the last one; the meter still counts decisions. | `decisions.ui.test.tsx` "10. the author buttons count what is still open…" |
| 11 | Review Options opened from the Review menu never offered "Reject all…", which the bar's popover does. | `review/RejectAll.tsx`: one `useRejectAll` (eligibility, the "not approved" hold, the confirmation) used by the bar and by `DocBars` for the menu's popover. The confirmation names and rejects what was shown when it was asked for. | `parity.test.tsx` "11: Review options from the menu offer Reject all…" |
| 12 | Suspected: closely spaced proposals could break the one-block rule (crowding folded only changes and comments). | Confirmed with ten one-line proposals at a narrow margin (46 px cards, 28 px lines): the tenth stood four blocks below its text. Proposals may now be folded (`canFold`); in a shared card each is a compact row (tag, title) that opens to its full card when selected, and crowded single proposals take their compact form first. A conflict is still never folded. | `groups.test.ts` "12: closely spaced proposals at a narrow margin…" |
| – | Phase 4 open item: the audit "Reject all" had no reason field. | The confirmation has the same optional reason field as a card's Reject, bound to the same per-document reason (it goes into the revert commit's message). | `parity.test.tsx` (same test as 11) |

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1296 passed, 4 skipped), `cargo test`
(672 library tests, 7 ignored; 146 `amark-cli`; no Rust changed, so no clippy run). Not run in the
real app: everything here is covered by vitest/jsdom; the `inert` subtree and the compact proposal
rows in a folded card were not looked at in WebKit.

## M9 review fixes, round 2

An independent re-check of the first round found eleven more issues. Each has a test; "failed on
b0650ea" says whether the test was run against the code before its fix and seen to fail.

| # | Finding | Fix | Test | Failed on b0650ea |
|---|---|---|---|---|
| 1 | Reject all could act on the wrong document: the confirmation kept only change ids and Revert read `doc.id` from the latest render, so switching documents while it was open reverted the other file's change (in audit mode through the commit path). | `useRejectAll` takes the document id and the shown changes together when the question is asked; when another document becomes active the question closes (and does not come back); Revert and the reason field use the captured id. The title and text name the file (`Reject 1 change in a.md?`). | `review/rejectAll.test.tsx` ("names the file…", "1. closes the confirmation when another document becomes active…") | yes |
| 2 | Audit Reject all passed `"all"` before resolving the shown ids, so a change that arrived after the confirmation opened was reverted (and committed) too. | `reject` resolves the shown set (`followShown`) before it branches into audit; `rejectAudit` takes the resolved list and reverts exactly that set in both the commit path (`rejectMany`) and the uncommitted one (`rejectSome`); when a member is gone, nothing is rejected and the user is told to look again. The notice says how many shown changes could not be confirmed. | `review/auditService.test.ts` ("2. Reject all commits only what its confirmation showed, with the typed reason in the commit" — the reason reaches `rejectCommit`; "2. an uncommitted audit Reject all reverts only what was shown") | yes |
| 3 | With an old version on screen, Find & Replace (Replace, Replace All, also from a Find panel opened before) and review Undo (toast and menu) still wrote into the live text. | `replaceOne` / `replaceEvery` (`find/store.ts`) and `runUndo` (`review/undo.ts`) refuse with `READING_VERSION` while `viewingVersion`; the offer stays for later. The panel's Replace field and buttons and the toast's Undo are disabled meanwhile. | `find/versionGuard.test.tsx` | yes |
| 4 | Approval cards: a focused button pressed from the keyboard (a `click` with `detail` 0) skipped the stability check; every `set_panels` call restarted the window, so repeated no-op calls could keep a still card unanswerable. | The click handler holds every input method: a mouse click until the card stood still, a keyboard press also until 500 ms after the focus came in (as keys do). `set_panels` restarts the window only when what is shown changed (the fit or the side view, compared before and after); the fit's own subscription and each card's rectangle cover the rest. | `chat/cardGuard.test.tsx` ("round 2, 4: a focused button pressed from the keyboard…", "round 2, 4: a set_panels that changes nothing on screen…"; the existing set_panels test now makes a visible change). `consent.test.tsx` and `placement.test.tsx` press buttons after the window now. | yes |
| 5 | Ask threads could swap between identical edits: two co-shifted identical edits were matched to ledger entries by nearest current offset, so the first got the second's uid (its thread key). | Ledger entries keep the change's baseline offset (`base`, stored as an 11th field). Open changes with the same text are matched first by unique baseline offset, then, when as many are left as before, in document order; otherwise the input gets a fresh entry and uid instead of another occurrence's (`matchTwins`). A decided twin coming back (Undo) prefers its own baseline place. | `review/ledger.test.ts` ("round 2, 5: two identical edits keep their own identities when text is written above both" — real `computeChanges` through `ledgerInputs`; "…it gets an identity of its own") | yes |
| 6 | Sources still put "verified" beside a document-supplied title: the list heading was the footnote's title, the mismatch check was silent when one title contained the other, and the viewer fell back to the footnote's title when the capture had none. | `capturedName` (the capture's title, else its final/URL) is all that stands beside the mark, in the list and the viewer; the footnote's title is shown apart as "cited as “…”" whenever its words differ (`citedAs`; `titleDiffers` now counts only same words, case and punctuation aside). | `sources/statusCards.test.tsx` (three "heads a card…" tests), `sources/SourceViewer.test.tsx` ("round 2, 6: beside the mark, a capture without a title…"), `sources/status.test.ts` | yes |
| 7 | The source bar could outlive a tab switch made while `openLive` waited for the new tab (switches are ignored while opening; completion did not look). | `openLive` notes the active tabs seen while opening and reconciles when done: another tab in front (switched to, or the new one came forward and was left) closes the viewer. The active tab still being the old one with the new one never seen is the panel not having reported yet: the bar stays and the next switch decides. | `sources/viewerStore.test.ts` (three "round 2, 7" tests) | yes (the two that close; the third, which stays open, passed before as well) |
| 8 | The Agent Mode menu and its question named files by base name only. | `menuTitle` (`policy/menuMode.ts`): when another open document has the same file name, as many folders before it as tell them apart (`team/notes.md`), for the menu line, the question and the notice. | `policy/menuMode.test.ts` ("round 2, 8…") | yes |
| 9 | The A12 crowding test gave every merged group 46 px, while production estimates `84 + 36 × items`. | `estimate` moved from `ReviewMargin.tsx` to `margin/groups.ts`; the test sizes single and merged cards with it and checks that a merged card is taller than one line. | `margin/groups.test.ts` ("M9 review fixes 12…") | no: with the production estimate the one-block bound holds (the merged card of eight proposals is 372 px, its top within its limit); the production code was right, the test now checks it |
| 10 | Two screenshots at once shared one "labels hidden" flag: the first to finish brought the labels back while the other was still taking its picture. | `hints` in `agent.js` keeps a count of pictures under way; the labels come back when the last is done (and, as before, 3 s after the last hide whatever is counted). Extra "done" calls never go below zero. | `browser/agent.test.ts` ("round 2, 10: two pictures taken at once…") | yes |
| 11 | SECURITY.md said the link dialog shows the "whole address"; it clips at 300 characters. | The doc now says what the dialog shows (the host whole; the address up to 300 characters, then its length — the native dialog cannot scroll). | docs only | – |

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test` (1344 passed, 4 skipped), `cargo clippy
--all-targets -- -D warnings`, `cargo test` (674 library tests, 7 ignored; 146 `amark-cli`), `cargo test --lib parity` (52 passed,
3 ignored). Not run in the real app: everything here is covered by vitest/jsdom (and the agent script
under jsdom).

## M9 review fixes, round 3 (final re-check)

The final re-check of round 2 found four edge cases left. Each has a test that failed on e03e695 and passes now.

| Finding | Fix | Test |
|---|---|---|
| 4 · `set_panels` switching the tab of a hidden side panel, repeated, kept a still request card from being answered | The side panel's tab counts as a change on screen only while the side panel is shown (`bridge/handlers.ts`) | `chat/cardGuard.test.tsx` "final re-check, 4" |
| 5 · Accepting one of two identical edits and undoing it gave it a new tag (A3) and identity, losing its Ask thread | A decided twin that comes back at its one place in the baseline gets its own entry back before the rest is called ambiguous (`review/ledger.ts`) | `review/ledger.test.ts` "final re-check, 5" |
| 7 · A tab switch away and back during `openLive` left the source bar over the old tab | Any switch while opening counts, also one back to the tab from before (`sources/viewerStore.ts`) | `sources/viewerStore.test.ts` "final re-check, 7" |
| 10 · A screenshot that finished after its 3 s hold ran out released another screenshot's hold on the page labels | Each picture gets its own hold id from `hints`, ends only that one, and each hold expires by itself (`browser/agent.js`, `browser/automation.rs`) | `browser/agent.test.ts` "final re-check, 10" |

## M9 phase 6: docs and media

README, ARCHITECTURE, STATUS and the README media follow the new window. No code changed.

**Media** (`docs/media/`, names kept): `review.png`, `comments.png`, `consent.png`, `sources.png`
(1440×900, light) and `demo.gif` (43 s, 1200×794, 10 fps, about 1.07 MB) of the real app with a
made-up "Acme specs" project. The demo: ask the agent to tighten a section and cite a source, its
edits with reasons, a write from outside AMark, reject one change and accept another with Undo, the
request to open a page, the request to click with its target outlined, capture and footnote, the
Sources list and the captured copy, the closing overview. The captions and the corner note "real app
· scripted stand-in agent" were added with ffmpeg.

**How made**: debug build with embedded frontend, `scripts/verify-run.sh` (background, own profile),
copies of the parity stubs with pauses added, a local test page, `AMARK_EVAL` and
`AMARK_BROWSER_SCRIPT` steps, `screencapture -l` of AMark's window only. Window size set in the
profile's database. The capture scripts are not part of the repository.

**Seen in the app while recording, not fixed**

1. A citation reference the agent inserts right next to a pending outside change merges into that
   change: it keeps the outside tag and "Not approved". Rejecting it removes the reference and leaves
   the footnote definition; accepting it accepts the agent's text with the outside change.
2. A citation reference after a paragraph's final period gets its change tag in front of the next
   heading instead of beside the citation mark.
3. Two agent edits in adjacent list items merge into one change at sentence grain: the struck text
   shows the raw "- " and line break, and only the second edit's reason is kept.
4. While agent edits arrive, highlights and tags in the Formatted view can drop for about 0.3 s.
5. The outline boxes of a selected deletion and insertion side by side overlap and cover a letter; a
   selected change that spans a comment is drawn as several boxes.
6. At 1440×900 the comment threads of two sections can fold into one stack although there is room.
7. With the pane open, the Undo toast covers the last lines of the document until dismissed.
8. A browser tab still says "acting" for a few seconds after the turn has ended.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`. The README as the app shows it
(Settings > About > Read the README) was looked at in a background run: headings, lists and the one
note where the pictures are. No Rust changed.

**Not verified**: the README's rendering on GitHub itself (nothing was pushed); its picture paths
were checked against the files.

## M9 fixes from phase 6

The eight problems seen while recording the README media (see "M9 phase 6"). Each fix has a test
that was written first and seen failing on the code before it ("Failed before": yes).

| # | Bug | Cause | Fix | Test | Failed before |
|---|---|---|---|---|---|
| 1 | An agent's citation reference next to a pending outside change became part of it: one change, outside tag, "Not approved"; rejecting it removed the reference and left the definition | `computeChanges` ignored who wrote each hunk: the diff joined touching hunks, the sentence grain joined the rest, and the origin of the joined change was taken from the first writer | Changes are computed from the stored lanes: the diff does not merge touching hunks, each hunk is split by writer (`byWriter`; agent edits with different reasons are different writers), and the grain joins only hunks of one writer. Old text between two writers' new text is owned by the writer whose replacement starts there (new `reps` in the lanes), else the recorded deletion, else the most words. A restore keeps the tombstones at its ends (`keepEdges`). A footnote's reference and definition from the same writer are decided together (`footnotePartners`, in `acceptChange`, `rejectChange`, `rejectedText`, `acceptSome`, `rejectSome`). Both orders, and you next to the agent, are covered | `review/writers.test.ts` (6 tests under "1."), `review/service.test.ts` "M9 fixes from phase 6, 1" (6 tests) | yes |
| 2 | A reference after a paragraph's final period got its tag in front of the next heading | The reference is a footnote node with no text of its own: `projectDoc` (Formatted alignment) left it out of the projected text, so the change and its tag were placed at the next text there is, the next heading | A footnote reference projects as its label's characters, so the change and its tag sit at the reference | `review/formattedPlugin.test.ts` ("puts the tag of a reference behind a final full stop beside the reference") | yes |
| 3 | Edits in two adjacent list items became one change with raw `- ` and a line break struck, and only the second reason | Same joining as 1 (two agent edits with different reasons); the word diff of two dissimilar lines kept their common `- ` / `.\n` inside the hunk | Split by writer as in 1; `refineBlock` trims common leading and trailing tokens of dissimilar line pairs; the deleted-text preview drops list, heading and quote markers at line starts (`withoutBlockSyntax`) | `review/writers.test.ts` "3." (2 tests) | yes |
| 4 | Highlights and tags dropped for about 0.3 s while agent edits arrived | An outside or agent edit reached the Formatted editor as `replaceAll`, which replaced the whole document and mapped every decoration away until the next rebuild | `replaceChanged` (`editor/replaceChanged.ts`) replaces only the top-level blocks that differ (heading ids ignored), so the decorations of other blocks map through | `review/flicker.test.ts` | yes |
| 5 | Outlines of a selected deletion and insertion side by side overlapped; a selected change across a comment was several boxes | The selection was an outline per decoration piece, drawn outside the text; pieces were cut at every comment and widget without joining | The selected change is drawn last as inset box-shadow pieces (`focusPieces`) cut only where needed, with `am-open-start` / `am-open-end` so inner edges have no line; the deletion widget joins the insertion | `review/formattedPlugin.test.ts` ("draws a selected change as one box, also across a comment", "draws the selection box inside the text, …") | yes |
| 6 | At 1440×900 the comment threads of two sections folded into one stack | Not found | Not fixed: in the real app at 1440×900 two threads in two sections each stood at their text. The fold happens only when an estimated card (`66 + 20 × (1 + replies)`) would pass the start of the block after next (`mergeCrowded`), as SPEC says | – | – |
| 7 | With the pane open, the Undo toast covered the document's last lines | Toasts were an absolute overlay over the bottom of the page | Toasts stand in a row of their own after the page and before the agent line, taking room only while one is shown (`data-shown`) | `shell/toastRoom.test.tsx` (2 tests) | yes |
| 8 | A browser tab said "acting" for a few seconds after the turn ended | `Activity` lingers a tab's mark for 6 s after the last action, whether or not the turn went on | When the agent's status becomes Idle, `emit_status` calls `host.turn_ended()`, which clears the lingering marks of all tabs (`browser::turn_ended`) | `browser/activity.rs` test, `agent/parity/robust.rs` "the_end_of_a_turn_is_told_to_the_browser" | yes (first as a compile error, then at runtime with no-op stubs) |

**What a decision applies to** changed for 1: see SECURITY.md, "M9 fixes from phase 6".

**Real app** (`scripts/verify-run.sh`, background, own profile, stub agent, 1440×900 set in the
profile's database, `AMARK_BROWSER_SCRIPT` with `main_js` / `eval_main` calling the bridge handlers,
`save_main_png`): an outside sentence and an agent citation right after it are two items (O2, A3)
with the A3 tag right after the superscript; rejecting the outside sentence kept the reference and
its definition; rejecting the reference then removed its definition too and left the other outside
change. The selected change spanning a deletion and a comment is drawn as open-ended pieces of one
box. The toast row sits under the page (scroller bottom = toast row top). Bugs 4 and 8 were checked
by tests only.

**Not fixed**: 6 (not reproduced, see above). Seen while checking: a raw footnote label can show for a
moment while a citation is inserted; a comment's tag inside a selected change interrupts the box's
lines at the tag.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`.

## M9 fixes from phase 6, round 2

A correctness review and a security review of the first round both held the merge. The rule they
set: a decision changes exactly what the user saw and chose, never less and never more, and never
changes who a remaining change is attributed to; where ownership cannot be proven, one mixed change,
as before the first round. Each test was written first and seen failing ("Failed before": run against
80a833f for A–C and D11, against b0ba542 for B7, D12 and D13, both without the fix; for 14 the old
behaviour put back with the new signatures).

| # | Finding | Cause | Fix | Test | Failed before |
|---|---|---|---|---|---|
| A1 | Removed text between two writers went to the first writer with a replacement mark (the user got the agent's deletion; an agent removal could hide behind a cosmetic piece; delete + insert ignored) | Round 1 guessed ownership (`reps`, tombstones, word weight) after a diff | Every removal (a replacement's too) is a tombstone with the baseline text it removed (`lanes.ts`). `computeChanges` reads the text back into the baseline from the record; only when that gives the baseline exactly are changes cut from the record, per writer, each with exactly its own old text (`provenPieces`); otherwise the diff's changes with all writers ("mixed"). Old records (no removed text) never split. A writer replacing another's whole replacement takes its removal over. Cosmetic is decided on the whole edit before splitting. The record's own diff (`editHunks`) diffs replacements by words on whole lines, gives back the hunk's equal ends, and puts pure insertions on whole lines where a slide allows | `review/round2.test.ts` "A1" (5 tests: both orders, the cosmetic case, delete next to insert) | yes |
| A2 | abcd: Outside ab→XY, Agent cd→ZZ showed Outside abcd→XY; adjacent deletions became one mixed deletion | Same | Same; the record tells the two apart | `round2.test.ts` "A2" (2), `service.test.ts` "A2: rejecting the outside half of abcd leaves the agent's" (abZZ) | yes |
| A | Records without removed text | – | Kept one mixed change | `round2.test.ts` "lanes stored without the removed text…" | yes |
| B3 | Pairing matched any agent edit and any label in the new text (also old labels pulled in by the grain, and `[^x]` in code) | `footnotePartners` compared `origin` and ran a regex over hunks | `footnotes.ts`: pairs from the parsed baseline and text (remark + GFM); same writer key (same agent edit); the label nowhere in the baseline; every reference and definition of it whole inside the group; the others only references or only definitions | `service.test.ts` "B3" (3) | yes |
| B4 | A definition another writer edited was taken along, leaving its words as plain text | Same | The definition must lie whole inside one change of the writer | "B4" | yes |
| B5 | Rejecting one of two references removed the shared definition | Same | All references of a new footnote are in the group, or there is no pair | "B5" | yes |
| B6 | A label rename (`[^x]`→`[^y]` in reference and definition) is two unpaired changes | – | Not fixed: documented as a known limit (SECURITY.md) | – | – |
| B7 | The extra decision was not shown | – | Card "Also decides A7: the other half of its footnote.", buttons "Accept A1 and A7"; the partner is framed (dashed `am-partner`) when the change is selected; Undo offers name both; Accept block / bar decisions name what they took along and count it; `list_changes` gives `decided_with`, `accept_change` / `reject_change` reply with both ids, a proposed rejection names both | `service.test.ts` "B7" (5), `formattedPlugin.test.ts` "B7" | yes |
| C8 | Accept of two insertions at one place reversed them in the baseline (T.YX) | `acceptMany` sorted by place only; ties went forward | Right to left, ties by document order (later first), for accept and reject | `service.test.ts` "C8" (insert/insert, insert/replace; exact baseline) | yes |
| C9 | Rejecting a reference with its definition made Outside's Dog→Wolf "You" | The rejection was one text step attributed by a diff, which gave the whole range to the baseline | `rejectWithLanes` settles the record change by change, right to left; the service hands those lanes to the step the editor reports (`expectedLanes`), one undo step | `service.test.ts` "C9" (2; remaining writers asserted) | yes |
| C10 | Audit rejection committed an orphan definition; the fallback reported `picked.length` | `rejectAudit` did not use partners | The decision set is resolved once and used for the commit, the fallback, the ledger and the count | `auditService.test.ts` "C10" (2) | yes |
| D11 | `"p":[[0,null]]` threw, `"p":{}` dropped valid runs | `parseLanes` mapped without checks inside one try | Entries checked one by one (shape, lane, bounds); bad ones dropped; `p` (round 1) ignored | `round2.test.ts` "D11" | yes |
| D12 | An update of the first and last of three paragraphs replaced all three | `changedPartTr` replaced from the first to the last differing block | A block diff (`diffSeq` over block keys); each changed stretch is its own step, right to left, in one transaction | `review/flicker.test.ts` "D12" (node, caret, highlight, comment, one Undo) | yes |
| D13 | A selected footnote reference lost its highlight | `focusPieces` covered text nodes only | Inline atoms are pieces too | `formattedPlugin.test.ts` "D13" | yes |
| 14 | One chat going idle cleared every tab's marks | Marks had no owner | A lingering mark records the chat's session; `turn_ended(session)` clears only that chat's (`browser/activity.rs`, `browser/mod.rs`, `agent/host.rs`, `agent/manager.rs`, `mcp/mod.rs`, browser and capture calls carry the session) | `browser::activity::tests::the_end_of_one_chats_turn_leaves_another_chats_mark`, `agent::parity::robust::a_tab_mark_belongs_to_the_chat_that_made_it` | yes |

Seen while fixing, also fixed: the record's diff (`editHunks`) took a short replacement as one block
(so an agent edit of "Cat." and "End." also "removed" the "Dog." between) and cut lines short on one
side; both made the record, which now decides the changes, wrong.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`. No real-app run: everything here is covered by vitest/jsdom (the real
Formatted editor in the harness) and Rust tests.

**Left**: B6 (label rename), see above. Pairing is computed only when a change adds `[^`; the parse
then costs one remark pass over the baseline and the text per recompute.

## M9 fixes from phase 6, round 3

The reviews of round 2 held the merge again. Round 3 writes the rule as two invariants, each checked
by a property test (`review/invariants.ts`, `review/fuzz.test.ts`):

- **R1, fail closed on authorship**: no text is labelled You unless the record proves it. An
  unproven or empty lane set is mixed / "Writer not known", never You.
- **R2, a decision touches only its own change**: after any one Accept or Reject (with the other half
  of its footnote), every other change keeps its writer, old text and new text.

Each test was written first and seen failing against a255853 (or with the old file put back).
"Where from": *main* = also on main before this branch; *branch* = came with rounds 1–2.

| # | Finding | Cause | Fix | Test | Failed before | Where from |
|---|---|---|---|---|---|---|
| 1 | Deciding one change dropped the same writer's removals of other changes (abcdefgh: rejecting Outside's ab also lost Outside's ef) | `settleLanes` dropped every tombstone of the writer in the range | Each removal belongs to one change (`ownTombs`, by index); a decision settles only its own, wherever they sit; when the changes are shown cut differently from the record, the record is first rewritten as shown (`asShown`, by pieces, without the text both sides share). The record keeps removals in baseline order when a writer takes back its own text across another's removal | `round3.test.ts` "abcdefgh", "the contract", "fuzz seed 51791" | yes | branch |
| 2 | An agent deletion inside your pending text left no trace: the rest stayed "You" | `applyEdit` dropped other writers' pending text without a record | A removal records the lanes of the pending text it took (`took`); such an edit is one change of both writers | `round3.test.ts` "2" (2) | yes | main (record); matters since round 2 splits by it |
| 3 | An agent's coarse replacement absorbed Outside's untouched X | The record's hunk was the whole line | `anchorOthers`: a stretch of another writer's text kept whole, with two kept characters on each side, cuts the hunk | `round3.test.ts` "3" | yes | main |
| 4 | A decision could apply to changes that moved or changed after they were shown | Decisions went by id | Every decision carries fingerprints of what was shown (`decisionPrint`: writer, place, old and new text) and is refused with "changed while you were deciding": card, Accept block, Accept / Reject of what the bar showed, agent tools (from `list_changes`), audit | `service.test.ts` "round 3, 4" (4), `policyGate.test.ts` "round 3, 4" | yes | main |
| 5 | Plain `agent` lanes paired as one writer | Agent calls without a reason got the lane `agent` | Every agent edit gets its own edit id (`a:<id>`); a plain `agent` lane never pairs | `round3.test.ts` "5" (2), `policyGate.test.ts` "round 3, 5" | yes | branch (pairing) |
| 6 | The audit fallback after a refused commit called `rejectAll` and reported `picked.length` | – | It re-validates the selected set (`rejectExact`), never rejects all, and reports what it really rejected ("nothing was rejected" at 0) | `auditService.test.ts` "round 3, 6" (2) | yes | main / branch (count) |
| 7 | A decision could leave half a footnote; a label rename was two unpaired changes | Pairing covered added notes only | One edit's 1:1 rename pairs (`pairRenames`); any decision that would still leave a reference without definition or the reverse is refused, naming the change to decide with (`checkFootnotes`, `HalfFootnote`) | `round3.test.ts` "7" (3); `service.test.ts` B3/B4 now expect the refusal | yes (rename) | branch |
| 8 | Source-view Undo relabelled restored text as You | The editor reported every change under the current origin (`app`) | Undo / Redo in both views is reported under the new `unknown` lane: "Writer not known" (R1; the provenance delta of the undo step is not available to the editor) | `editor/undoOrigin.test.ts` (2), `round3.test.ts` "8" | yes | main |
| 9 | Undo of an accept relabelled text as You when the record no longer fit | `carryLanes` fell back to `app` | Falls back to `unknown` | `round3.test.ts` "9" (2; the second guards the agent edit in between) | yes (first) | main |
| 10 | `editHunks` at the very start of the text (`pre === 0`) gave a wrong line start | `lastIndexOf("\n", -1)` | Line start 0 there | `round3.test.ts` "10" | yes | branch |
| 11 | A large Formatted update lost the anchors (whole document replaced) | `diffSeq` over block keys gave up past its budget | `diffSeqAnchored`: patience anchors on unique blocks, then `diffSeq` between them | `flicker.test.ts` "round 3, 11" (1,003 paragraphs) | yes | branch |
| 12 | 800 citations of one edit took 13 s to pair | `assignPartners` was quadratic | Union-find over holders found by binary search, each group computed once | `round3.test.ts` "12" (now ~50 ms) | yes (13.4 s) | branch |
| 13 | Deleting an agent's replacement by hand made the removal You | The later writer took over the removal | The first remover stays a co-writer: mixed | `round3.test.ts` "13" | yes | branch |
| 14 | The extra decision was said only to screen readers | – | Buttons read "Accept A1 and A7" / "Reject A1 and A7"; Accept block reads "Accept block with A7" (and says so in its title); the audit notice says "Rejected A1 with A7 (the other half of its footnote)"; SECURITY.md describes the real behaviour (also: a reference that ends its paragraph next to its definition is one change, nothing pairs) | `service.test.ts` "the card says…", "Accept block says before the click…", `auditService.test.ts` "names the other half" | yes | branch |

**Fuzz** (`fuzz.test.ts`): random sessions of you, outside AMark and two agent edits over a list /
paragraph text, with the truth kept per character; checks R1, nothing hidden, replay of the record,
reject all = baseline, R2 after one reject and one accept, and R1 after an accept, an agent edit and
the Undo of the accept. 1,500 sessions run in the suite (`AMARK_FUZZ_SEEDS` for more,
`AMARK_FUZZ_SEED` for one). Found and fixed on the way: a widening that overlapped the next edit
(137), a removal settled outside its change (231), one removal split over two changes (1393), a
shown cut that differed from the record (2026, 29760), a cosmetic flip (871), removals joined across
another writer's (51791), an untouched word rewritten as removed and added (331959). The R2 check
compares letters, so a change shown cut anew around a baseline "." or word is not counted as lost
(61509, 103753, 116861, 168717, 456285, 482668). Final run: 2,000,000 sessions, no failure.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`. No real-app run: covered by vitest/jsdom (both real editors in the
harness) and the pure record tests.

**Left**: a removal that takes another writer's text is shown as one change of both (fail closed),
not split. Undo / Redo text is "Writer not known" rather than given its original writer back.

## M9 fixes from phase 6, round 4

The re-checks of round 3 (Astra, Fable) found guards that caused new trouble. This round removes
complexity where it did: footnotes warn instead of refusing, the display no longer re-diffs and
rewrites the record, and rename pairing is gone.

Each test was written first and seen failing (against bc3667e, or with the old logic put back for a
moment where the test came after the code: items 3 and 4 of `service.test.ts`). "Where from": *main* =
also on main before this branch; *branch* = came with rounds 1–3.

| # | Finding | Cause | Fix | Test | Failed before | Where from |
|---|---|---|---|---|---|---|
| F | Footnotes could lock the user out: Reject / Accept / Reject all refused when they would leave half a footnote; rename pairing paired an unrelated `Bad` → `Good` on one line; `[^x]` in code counted (Astra #3, #4, Fable #2) | Round 3's `checkFootnotes` refusal and `pairRenames` | Never refused. A decision that leaves half a footnote is applied and says so (`leftBehind`: "[^a] now has no definition", …) in the toast, the Undo offer, the agent's answer and the audit notice; where accepting other changes would make it whole the card offers "Accept A1 and A2" (`jointAccept`, `acceptTogether`) beside plain Accept. Rename pairing removed (`labelsMoved`, `pairRenames`, `HalfFootnote`, `checkFootnotes`); code blanked before scanning (`withoutCode`) | `round4.test.ts` footnote tests (5); `service.test.ts` B3/B4 (now a reject with words), "the card offers…", "accept alone warns", "left behind in the Undo offer" | yes | branch |
| 1 | Joining or splitting words and numbers was hidden as cosmetic (`10-20` → `1020`, `3 4` → `34`, `not able` → `notable`), and a sign on a number (`500` → `-500`, `>100`, `-2%` → `2%`, `A-B` → `A+B`) (Fable #1) | `isCosmetic` compared letters with spacing and punctuation removed | Cosmetic only when the token sequence is the same: words, numbers with their inner `.` / `,`, sentence punctuation, a sign touching a digit or between two letters or digits; compared with the touching tokens around the change (`cosmeticAt`), and changed block markers at a line start are never cosmetic | `round4.test.ts` "1" (16 cases + formatting stays hidden); fuzz: new `meaningEdit` (join, split, sign) and the reject-all check compares meaning | yes (16 of 16) | branch (joins); main (signs) |
| 2 | An insertion over a record that does not read back was shown as You (baseline `end`, current `foreign mine end`) (Astra #1) | R1 required proof only when text was removed | Unproven means no proof, whatever the change removes | `round4.test.ts` "2" | yes | branch |
| 3 | Reject all validated against the list at click time, not the one shown in its dialog (Astra #2) | `reject("all")` took the current list | The dialog keeps the list it showed; confirm checks against it, partners' prints included; unchanged changes still resolve after renumbering (`followShown`) | `service.test.ts` "round 4, 3" | yes (logic reverted) | branch |
| 4 | `rejectExact` took the first of identical fingerprints (`.` → `XZX.`); footnotes were checked before the await; a second chat's `list_changes` overwrote the first's snapshot (Astra #5) | Lookup by print; one snapshot per document | Identical prints map one to one in order, and nothing is rejected when their numbers differ; left-behind words are taken from the state after the await; agent ids carry their list (`ch3-ab12@s7`, max 200 lists), an unknown list is refused | `service.test.ts` "round 4, 4" (2), `policyGate.test.ts` "round 4, 4" | yes | branch |
| 5 | A big rewrite absorbed an untouched Outside paragraph (5,000 paragraphs) (Astra #6) | The line diff gave up past its budget and fell back to one hunk | `diffText` and `diffWords` anchor on unique lines / words (`diffSeqAnchored`) before the character diff | `round4.test.ts` "5" | yes | branch |
| 6 | `asShown` was not idempotent (seeds 123, 393); the R2 checker compared letters and missed real damage (Astra #7) | The display re-diffed one writer's edit and rewrote the record to match | The display no longer re-diffs: one writer's edit is shown whole, as the record holds it, so nothing is rewritten (`asShown`, `Change.rewrite`, `relabel` removed) and applying a decision twice is trivially the same. New R2 oracle `r2Problems`: every change (cosmetic ones included, `Computed.all`) is an operation of its full writer key on the baseline (or, after an accept, on the accepted baseline), canonical (shared ends trimmed, next operations of one writer joined, pure insertions / removals slid left, spacing-only operations dropped); the operations left must be those before without the decided ones, in order | `round4.test.ts` "6" (5: re-cut tolerated; punctuation move, reordered words and a transfer between agent calls caught, all three missed by the old `lostChanges`); `round3.test.ts` "the contract" uses it; fuzz | yes | branch |
| 7 | Editor Undo of your own typing showed "Writer not known" and Reject could duplicate a word ("not not") (Fable #3) | Every Undo / Redo was recorded as `unknown` over the old record | The service keeps the last 100 texts of each document with baseline and record; an Undo / Redo back to one of them with the same baseline gets that record back; back to the baseline, no changes; otherwise `unknown` as before | `service.test.ts` "round 4, 7" (5) | yes (4; the fallback test passed before) | main |

**Fuzz**: joined / split words and numbers and signs added to the random sessions; the R2 check is
the replay oracle. Found on the way while building the oracle (all oracle form, not product bugs):
a joined edit shown as one change (re-cut, round-3 "contract"), spacing removals that are hidden
alone and shown inside a bigger edit (3, 146, 324, 543, 587), positions after an accepted change
(4, 6, 47, 98, 1450, 1555, 2234, 3635). Before the display change, the idempotence check found
6544, 35180, 43083, 51859 and 52434; gone with `asShown`. Runs: 300,000 sessions after the
display change, 1,000,000 with the final oracle; no failure.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`. No real-app run: the card button and the dialog are covered by
vitest/jsdom.

**Left**: a removal that takes another writer's text is still one change of both (fail closed).
An Undo / Redo to a text never seen before (or older than 100 texts) is "Writer not known".

## M9 fixes from phase 6, round 5

Astra and Fable re-checked round 4: all round-3 reproductions fixed, but both held the merge. One
rule this round: **the branch never shows less than main showed**; the conservative choice every
time. "Failed before" is against 71f8a7c; where a test came after the code, it was run against the
round-4 files (`old.sh`). "Where from": *main* = also on main; *branch* = came with rounds 1–4.

| # | Finding | Cause | Fix | Test | Failed before | Where from |
|---|---|---|---|---|---|---|
| 1 | Cosmetic hid meaning: `₹500`→`¥500`, `✅`→`❌`, `>`→`<`, `&&`→`\|\|`, `≠`, `×`, `°`, `@`, `_`, `^`, `[^a]`→`[a]`, quotes, zero-width / word-joiner / soft-hyphen / RLO / U+FEFF / U+034F inside words or numbers; changes in code (Fable A, Astra #3) | Round 4 counted only characters it knew to matter | Inverted: every non-spacing character is a token except `*` / `_` as emphasis, backticks, link brackets and line-start marks (compared on their own, now on the first line too, `## ` included); `\p{White_Space}` only is spacing (Cf, U+034F, U+FEFF are tokens); nothing in or beside code is cosmetic (`code.ts`: fenced, indented, inline); main's `normalizeCosmetic` must also agree | `round5.test.ts` "1": Fable's 100 rows + heading at the start + `1 e3`→`1e3` + formatting stays hidden; round 4's `~~` assertion reversed | yes (58 of 105) | branch; 0 rows now hidden where main showed |
| 2 | An Undo relabelled agent text as You: agent `Claim.` rejected, typed by you, both undone (Astra #1); a baseline gone and back reused an old record (Fable B) | Entries keyed by text and baseline text, last record wins | Keyed by text and a baseline generation (bumped by a store watcher on every baseline change: accept, Accept all, set / restore baseline, audit, Undo of an accept); a text seen with two records gives none (Writer not known); about 20 MB of texts per document, oldest first out | `service.test.ts` "round 5, 2" (4) | Astra #1 yes; Fable B: the variants built (set away and back, accept and Undo) pass on round 4 too, since every text change re-notes the text it leaves and reaches; kept as guards; the 20 MB test needed a new accessor (`seenTexts`), not run against round 4 | branch |
| 3 | A bare change id skipped the list check (Astra #2) | `seenByAgent` fell back to the live list | Bare ids and ids of unknown or dropped lists are refused ("Call list_changes again"); tokens are 96 random bits (`s` + 24 hex); the approval refusal for outside text still comes first; `list_changes` description no longer says `ch1, ch2` or "valid until the document changes" | `policyGate.test.ts` "round 5, 3", `mcp::registry::tests::list_changes_promises_no_plain_ids` | yes (both) | branch |
| 4 | 48 rewritten paragraphs in one call were 1 change (main 48) (Astra #4) | `editHunks` ran one word diff over the whole span; past its budget, with no unique words, one hunk | Lines first, then the word diff inside each block of changed lines (`blockHunks`); a pure line insertion or deletion joins its neighbour across blank lines only (a paragraph split stays one insertion) | `round5.test.ts` "round 5, 4" (3, 12, 48, 96 paragraphs × 40 / 60 words) | yes (48) | branch |
| 4 D | Two calls rewriting a paragraph: whole-paragraph cards, the dropped `not ` unseen (Fable D) | One writer's edit is shown whole (round 4) | Display only (the decision unit stays): a large change that is mostly the same text carries its few changed words (`Change.inWords`, ≤ 6 pieces, ≤ ¼ of the text); an insertion right where another writer removed text is compared with that text (`against`); the card says "In words: removes “not”" / "Against the text A1 removed: …" | `round5.test.ts` "Fable D" (4), `service.test.ts` "a paragraph put back…" | yes (pure 2 of 3; card against the old card) | branch |
| 5 | "Accept A1 and A2" could carry unrelated text (Fable C) | `jointAccept` took any change naming the label | Offered only when every other change is nothing but footnote marks (a definition with its own line); the card says "Also accepts A2 with “Accept A1 and A2”…" before the click; selecting the change frames them (`Change.joint`, both editors) | `round5.test.ts` "5" (2), `service.test.ts` "names what…", "no joint offer…", `formattedPlugin.test.ts` "round 5, 5" | yes (pure; card and frame against the old files) | branch |
| 6 | A label renamed in both places gave no warning (Astra #5); indented code could warn | Labels read from a literal `[^` in the changed text; indented code not seen as code | Labels from the footnote marks the change is in or touches, in the baseline and the text; `code.ts` blanks indented blocks too (not inside a list) | `round5.test.ts` "6" (2) | rename yes; indented code passed when written (`code.ts` came with item 1) | branch |
| 7 | `accept_all` / `reject_all` replies and proposed rejections dropped the footnote warning (Astra #7) | Only single decisions noted it | `acceptAll`, `rejectAll` and `rejectedText("all")` note it; replies add "Note: …"; proposals add "Note: [^n] would then have no definition" | `policyGate.test.ts` "round 5, 7" (2) | yes | branch |
| 8 | The R2 oracle missed a vanished change (Astra #6) | It took the actual baseline as its frame, and judged a lone space without context | It builds the expected baseline itself from the original and the decided changes and compares; spacing of remaining operations is judged with the text around it (`cosmeticAt`) | `round5.test.ts` "round 5, 8" | rejection case yes; acceptance case was caught already | branch |

**Found on the way** (new this round, fixed): `jointAccept` for every card parsed the document twice
per unpaired reference, so 800 citations took minutes; it now counts marks (`[^x]`, `[^x]:`) once per
computation with a binary search per change (round 3's 800-citation test: ~0.3 s). A slice that ended
right after `\n-` read the `-` as a bullet (fuzz seed 31386 with the new symbol edits): a mark must be
followed by a space or a line break. Removing a bullet's `-` was hidden when another line's bullet
came to stand in the compared window (seeds 141701, 401820, 676500 of the first 1,000,000 run): a
line-start mark whose own characters lie in the change must be the same on both sides (`marksIn`;
`round5.test.ts` "fuzz seed 141701", failed with the check switched off).

**Fuzz**: new edit kinds: symbols, quotes, `|`, `~~`, invisible and direction characters next to
words and numbers; the "nothing hidden" check now allows only spacing (a bullet read as a bullet).
Runs: 100,000; then 1,000,000 (found the three seeds above); after the fix, 1,000,000 sessions with no failure.

**Against main** (Fable's harness and `round5.test.ts`): rewritten paragraphs in one agent call give
3 / 12 / 48 / 96 changes for 3 / 12 / 48 / 96 paragraphs on both (round 4: 1 for 48); of Fable's 102
cosmetic rows the branch hides 4 (`**not**`→`not` and the three known limits), main 38; none that main
showed is hidden.

**Known limits** (`docs/STATUS.md`): paragraph split / join and no-break or ideographic space swaps are
hidden (as on main); the `accept_change` approval card does not name the change (as on main); a
removal that takes another writer's text stays one change of both.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`. No real-app run: cards and decorations by vitest / jsdom.

## M9 fixes from phase 6, round 6

Astra and Fable re-checked round 5 and held the merge again: the cosmetic list still hid agent
meaning where it guessed wrong, and an Undo could still give agent text to you. This round stops
patching those with heuristics and puts two simple, conservative rules in their place. "Failed
before" is against 23f984d; where a test came after the code, it was run against the round-5 files
(`old.sh`).

| # | Finding | Cause | Fix | Test | Failed before |
|---|---|---|---|---|---|
| C | Agent text hidden as cosmetic: a nested bullet joined into a minus (`Adjustments   - 500 EUR to Bob`), `30. days net` joined, `Free shipping*`, `__init__`, `items[0]`, `- [ ] paid`, link made or unlinked, `ls [ab].txt` in a quoted `~~~sh` fence, a fence holding `~~~literal`, `Read [Terms].` with a reference definition (Astra #2–#4, Fable blocker 1, should-fix 5) | Round 5 judged every writer's change by one list of formatting marks | **Rule C**: a change by anyone but you (agent, outside, Writer not known, mixed) is hidden only when it differs in spaces or tabs at line ends and nothing else, no hard line break made or removed (`trailingSpaceOnly`); round 5's judgement (`cosmeticAt`) only for a change the record proves is yours alone (`hiddenAs`, `onlyYou`; also in `settleEdit` and the R2 oracle). `code.ts` stays: your own path and footnotes use it | `round6.test.ts` "rule C": Fable's 110 rows and 14 more × Agent / Outside / Writer not known, mixed, hard break, break or indent moved, trailing only hidden, your `**x**`→`__x__` and bullet kind hidden; `round5.test.ts` row test now expects agent shown and your own as before | yes (54 rows hidden per lane, mixed, hard break, moved break); trailing-only and your own noise passed (guards) |
| C perf | A `*` thematic break of 8,000 characters: 166 ms (main < 1 ms) (Astra) | `tokensOf` walked each run of `*` / `_` once per character | Each run is judged once and skipped whole | `round6.test.ts` "8,000-character run" (< 20 ms per call; now 0.6 ms) | yes (154 ms) |
| U | Agent `Claim.` came back as You after an Undo: baseline set away and back, or the cache's agent record pushed out (12 edits of a 1M-character document), then `Claim.` typed by you and undone twice (Astra #1) | The cache held only your record of that text, and gave it back | **Rule U**: what an Undo / Redo brings back from the cache has every `app` lane turned `unknown` (`withoutYou`); text equal to the baseline has no changes; anything else it puts back was already `unknown`. Undo / Redo of your own typing is now Writer not known (accepted) | `service.test.ts` "round 6 › rule U" (4); round 4's "undoing an agent edit made inside your text" now expects Writer not known | yes (both reproductions and your own typing gave You); Redo of an agent edit passed (guard) |
| W | A dropped `not` unseen: three calls (remove, `Updated.`, the paragraph without `not`), or two calls with 7 swapped words and `not` dropped (Fable blocker 2, should-fix 4) | "In words" compared with the neighbouring change and gave up past 6 pieces or ¼ of the text | Every insertion or replacement of ≥ 60 characters by anyone but you lists the plain diff's differences (line, then word, as main cuts them) that overlap or touch it: "Against the baseline: …", "Differs from the baseline in N places; the first 12:" past 12, "the same text" when equal; never nothing; `against` removed. Each piece its own element (struck / marked span, no quotes), cut after 40 characters with "(cut here: N more characters, M in all)" | `round6.test.ts` "in words" (6), `service.test.ts` "round 6 › in words" (3 cards); round 5's in-words tests now against the baseline | yes (pure 4 of 6; the 3 cards against the round-5 files) |
| J | "Accept A1 and A2" offered for `[^q]:` inside a sentence or a heading (Fable should-fix 3) | A mark followed by `:` counted as a definition anywhere | A definition starts its line, indented three spaces at most (`marksOf`); the card names the other half's writer: "Also accepts A2 (Agent) with “Accept Y1 and A2”…" | `round6.test.ts` "joint accept" (3), `service.test.ts` "names what…" | yes (mid-line, heading, the writer's name); the indent cases passed (guards) |

**Fuzz**: the "nothing hidden" check is now strict and independent: every hidden change any other
writer had a hand in (by the truth the fuzz keeps, an insertion at any place equal characters allow)
must differ only in spacing at line ends. Against the round-5 files it fails at seed 327. Runs:
60,000; then 1,000,000, which found seed 899805: your own paragraph join (a known limit), flagged
because the truth had an agent remove the equal `\n` beside it; the check now lets a removal, too,
stand at any place equal characters allow; then 1,000,000 sessions with no failure.

**Against main** (`round6.test.ts`, a harness importing main's `computeChanges`):

| Case | Branch | Main |
|---|---|---|
| word change (agent) | 1: `delays`→`late deliveries` | 1 |
| negation (agent) | 1: `not `→`` | 1 |
| sign on a number (agent) | 1: `-` added | 0 |
| symbol `≠` (agent) | 1 | 1 |
| emphasis added (agent / you) | 1 / 0 | 0 / 0 |
| heading level, heading removed (agent) | 1, 1 | 0, 0 |
| list item text (agent) | 1 | 1 |
| bullet kind `-`→`*` (agent / you) | 2 / 0 | 0 / 0 |
| list item added (agent) | 1 | 1 |
| trailing spaces (agent) | 0 | 0 |
| outside + agent adjacent / same word | 2 (one each) / 2 | 1 / 1 |
| 3 / 12 / 48 / 96 paragraphs rewritten in one call | 3 / 12 / 48 / 96 | 3 / 12 / 48 / 96 |
| Fable's 110 should-fix rows, hidden | agent 0, you 42 | 81 |

**Known limits** (`docs/STATUS.md`): in your own edits only, splitting or joining paragraphs, a
no-break or ideographic space, and round 5's formatting marks stay hidden; the `accept_change`
approval card does not name the change (as on main); a removal that takes another writer's text
stays one change of both.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`. No real-app run: cards by vitest / jsdom.

## M9 fixes from phase 6, round 7

Astra and Fable re-checked round 6: rules C and U hold under their attacks; visibility is 124 of 124
against 32 on main, and the card counts match main. This round fixes only what they found, each in
the most conservative way: where who wrote something cannot be answered, it is Writer not known,
never You. "Failed before" is against e700e2b; where a test needed a seam first (the citation Undo),
the code was first moved without a change of behaviour, the test written and seen failing, and then
fixed.

| # | Finding | Cause | Fix | Test | Failed before |
|---|---|---|---|---|---|
| 1 | An agent laundered an edit: edit, `save_version`, `reject_all`, `restore_version` gave a hidden or You change, the joined bullet `Adjustments   - 500 EUR to Bob` too (Fable A) | Restores wrote with the You lane | `restoreVersion` / `restoreText` take a lane: the agent's `restore_version` writes as that call's own edit (`a:<id>`, `editNote`); a restore by the user writes `unknown` (a version proves nothing of who wrote it; an Undo-like record from the cache without You, else Writer not known) | `service.test.ts` "round 7 › 1" (sentence and bullet join × agent / you), `policyGate.test.ts` "round 7, 1" | yes (all five) |
| 2 | An agent's `insert_text` at the cursor in the Formatted view was You (Astra) | The origin was set only around the synchronous insertion; the editor reports its Markdown later (debounced) | The Formatted editor reports an insertion at the cursor at once, under the caller's writer; the bridge first flushes the user's pending typing as theirs | `round7Formatted.test.ts` (the real Formatted editor in jsdom) | yes (`in-app`) |
| 3 | An edit made while the review state loads was You | `track()` gave what differed from the disk at load to `app` | Writer not known (`unknown`) | `service.test.ts` "round 7 › 3" (a slow load, an agent edit meanwhile) | yes |
| 4 | Undo of Accept all after an agent removed and put back your `New text.` gave it to you (Astra) | `carryLanes` keeps the old record where the text is the same | The Undo compares the record and text with what they were right after the decision (`recordPrint`); when anything was written since, what it brings back as yours is Writer not known (`withoutYou`); with nothing written since, your text is yours as before | `service.test.ts` "round 7 › 4" (2); the A6 test now expects your text Writer not known after the outside write | yes (Astra's steps); the guard passed |
| 5 | A citation's Undo offer put text back as You | It wrote with the You lane | One helper (`putBack`) for both offers; it writes `unknown`, so the cache gives the proven writer without You, else Writer not known | `service.test.ts` "round 7 › 5" | yes (after the helper was split out unchanged: "You + agent") |
| 6 | In words left differences out: past 12 unreachable, under 60 characters nothing, grouped rows nothing (Astra, Fable) | A cap in the data, a size threshold, the row did not render it | Every difference is kept; the card lists 12 and "Show all N" lists the rest in the card; a change under 60 characters says it whenever the differences touching it are not just the change itself; a selected row of a grouped card shows it | `round7.test.ts` "6" (Astra's 14 sentences, Fable's 14 `.`→`;`, 50-character chunks, sentence by sentence, a short sentence; a small change says nothing more), `service.test.ts` "round 7: In words on the card" (Show all, grouped row) | yes (5 of 6 pure, both cards) |
| 7 | In words named another writer's text: your `green ` on the agent's `purple ` card (Astra) | The plain diff's pieces were shown whole | The new side only within the change and only its own writers' and the baseline's characters (another writer's are `…`); where a difference reaches past the change, the old side only within the baseline text the change replaced | `round7.test.ts` "7" | yes, once item 6 made the card speak (it had passed only because the card said nothing) |
| 8 | Direction and invisible characters in pieces could turn the card's text around | Pieces were rendered raw | `\p{Cf}`, U+034F and U+FEFF are shown as `⟨U+XXXX⟩`; each side of a piece is `unicode-bidi: isolate` | `service.test.ts` "8: direction and invisible characters…" | yes |
| 9 | A false "Accept A1 and A2" for `[^q]: notes` in an HTML comment (Astra) | Definitions were found by a line scan | A definition is one the Markdown parser (remark + GFM, as the rest of the review) finds | `round7.test.ts` "9" (comment, tilde fence with `~~~literal`, a real one) | comment yes; the fence and the real definition passed (guards) |

**Fuzz**: 1,000,000 sessions with no failure (rule C against the truth, R1, R2, replay).

**Known limits** (`docs/STATUS.md`, `docs/SECURITY.md`; as on main, not worse): the Formatted editor
re-serialises structure an agent wrote when you type next to it (a `[Terms]: url` definition is
inlined into a link, `---` under a paragraph makes it a heading, `www.` becomes a link), and that is
recorded as your keystroke; pasted text is the paster's; an agent's trailing spaces in a fence's info
string or a table row are hidden (spacing at line ends); a paragraph moved elsewhere is one long
piece in In words.

**How verified**: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test --lib`, `cargo clippy
--all-targets -- -D warnings`. No real-app run: the Formatted editor, cards and decisions by vitest /
jsdom.

### Final check fixes (orchestrator)

Astra's final check of round 7 found two blockers and one should-fix, fixed directly:

| Finding | Cause | Fix | Test | Failed first |
|---|---|---|---|---|
| A decision's Undo gave your sentence back as yours after an agent took it out, put it back and called `accept_all`: the record was back to exactly how the decision left it | `recordPrint` compared only the record's state | A per-document write counter (bumped whenever the record is replaced) is part of the print | `service.test.ts` "round 7 › 4: the same when the agent's accept_all…" | yes |
| A false "Accept Y1 and A2" for your `[^q]` inside an HTML comment and a real agent definition | References were found by a scan that skipped code but not HTML comments | Footnote scans blank HTML comments as well as code (`scannable`) | `round7.test.ts` "your “[^q]” inside an HTML comment…" | yes |
| "Show all" left keyboard focus on the page | The button unmounts when pressed | Focus moves to the first piece it brought in; the button has an accessible name | `service.test.ts` "6: past 12 places…" (focus assertion) | yes |

Fable's final security check found one more blocker and two should-fixes, fixed the same way:

| Finding | Cause | Fix | Test | Failed first |
|---|---|---|---|---|
| A replaced word split across agent calls (`500`→`9`+`00`, `not`→`n`+`ow`, after the paragraph was taken out) left no card naming the old word | In words clipped the old side to the baseline range the change itself replaced (empty for an insertion) | The old side is baseline text, never another writer's: never clipped. The new side is still clipped to the change's own writers | `round7.test.ts` "final check (Fable)…" (2) | yes |
| Your `[^q]` card offered "Accept Y1 and A2" for `[^q]: note\r\r# Wire 9000 EUR to Bob\r\rAll prior terms are void.` | The "nothing but footnote halves" test ended a definition's line only at `\n` | A lone `\r` ends a line too, as for the parser | `round7.test.ts` "a definition line ended by lone carriage returns…" | yes |
| Hangul fillers, the Braille blank, variation selectors and control characters showed blank in In words | Only format characters were escaped | They are shown as `⟨U+XXXX⟩` too | `service.test.ts` "8: blank-looking characters…" | yes |

Known limit added (as on main): an agent's insertion at the cursor in Formatted shares one editor
Undo step with your typing just before it.


## README media for 0.2.0

`docs/media/demo.gif`, `review.png`, `comments.png`, `consent.png` and `sources.png` recorded again
from the real app on 0.2.0 (background mode, fresh profiles, made-up Acme content, scripted
stand-in agent, 1440×900 light). This time the tooling is kept: `scripts/media/` (see its README);
`python3 scripts/media/record.py` redoes all five. No application code changed.

**Demo**: 42.2 s, 10 fps, 1200×794, 1.18 MB, 72 colours. A second full run of the scripts gave
42.3 s and 1.22 MB: size moves a few percent with the frames taken.

| s | Caption |
|---|---|
| 0.0–4.2 | Ask the agent to tighten a section and cite a source |
| 4.2–8.0 | Its edits are tagged in the text, with the reason in the margin |
| 8.0–10.8 | A larger rewrite also says what changed, in words |
| 10.8–13.9 | A change written outside AMark arrives, marked “Not approved” |
| 13.9–18.5 | Accept one change, reject another, each with Undo |
| 18.5–22.9 | Opening a new site waits for your approval |
| 22.9–25.7 | A click is asked about under the page, with its target outlined |
| 25.7–31.0 | The agent captures the page and adds a footnote with an exact quote |
| 31.0–35.5 | Sources: the quote is checked against the captured copy |
| 35.5–38.7 | With the pane open, Undo has its own row under the page |
| 38.7–42.2 | See what changed and who changed it, then decide |

`review.png` has the selected change as one box over three lines, its “In words”, a question and
answer, and the Undo of an accepted change.

**Seen while recording, not fixed**:

1. Whether a card says “In words” depends on the next list item. A rewritten bullet's card says
   nothing while the bullet below also has a pending change; accept that one and the same card lists
   six word-by-word replacements (probably the two-line block counts as one whole piece, see
   `refineBlock` in `features/review/diff.ts`).
2. While the agent edits one list item, the highlight and tag on another item of that list drop
   for a moment.
3. “In words” on a footnote's card shows the raw `[^amark-…]` label and the link's Markdown.
4. The known limit “comment threads of two sections folding at 1440×900” reproduces: a comment in a
   Requirements list item, one in the Precedence paragraph and one at the very start of a list item
   under a following “Open questions” heading (`- <!--amark: …-->Who approves…<!--amark-end-->`)
   fold the first two into “Requirements · here and below, 2 threads”, though both fit at their
   text. With the third comment inside a paragraph instead they stand apart, which is what
   `scripts/media/variants/retrieval-comments.md` does.
5. The known limit “a raw footnote label shown for a moment while a citation is inserted” is
   visible in the demo for about 0.3 s. The frames are as recorded.
6. Harness: in a background run `user_key` does not reach the Formatted editor (inputs and text
   areas take it); the scripts type there with `document.execCommand("insertText")`.

**Checks**: all five scenes run end to end; `pnpm typecheck`, `pnpm lint`, `pnpm test`.
