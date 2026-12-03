//! The MCP tool registry: one `ToolDef` per tool. Adding a tool (for example the M3 versions /
//! comments / review tools) is one entry in `build()` plus, for bridge tools, a handler of the same
//! name in `src/bridge/handlers.ts`.
//!
//! Descriptions are the agent's manual, so they say what a tool returns and when to use it.

use serde_json::{json, Map, Value};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    /// Pre-allowed (`--allowedTools`), only reads state.
    ReadOnly,
    /// Pre-allowed: changes the UI or the open documents, visible and undoable.
    Auto,
    /// Goes through `approve`: the user must allow it.
    Ask,
    /// Browser navigation: asks the user unless the navigation policy (`mcp/policy.rs`) allows it.
    /// Never in `--allowedTools`, and checked again on the server.
    Nav,
    /// The call's `source` decides: a local file is allowed (like `Auto`), a web address asks
    /// (it downloads from the network). Never in `--allowedTools`, checked again on the server.
    Source,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Forwarded to the frontend (`ui-bridge://request`); the timeout is in seconds.
    Bridge { timeout_secs: u64 },
    /// `crate::browser::automation::run`.
    Browser,
    /// The source trail (`crate::sources::tools`).
    Sources,
    /// The permission prompt tool.
    Approve,
}

#[derive(Debug, Clone)]
pub struct ToolDef {
    pub name: &'static str,
    pub description: &'static str,
    pub schema: Value,
    pub policy: Policy,
    pub route: Route,
}

// ---- schema helpers ----

fn s(desc: &str) -> Value {
    json!({"type": "string", "description": desc})
}
fn int(desc: &str) -> Value {
    json!({"type": "integer", "description": desc})
}
fn num(desc: &str) -> Value {
    json!({"type": "number", "description": desc})
}
fn b(desc: &str) -> Value {
    json!({"type": "boolean", "description": desc})
}
fn e(values: &[&str], desc: &str) -> Value {
    json!({"type": "string", "enum": values, "description": desc})
}
fn obj(props: Vec<(&str, Value)>, required: &[&str]) -> Value {
    let mut p = Map::new();
    for (k, v) in props {
        p.insert(k.to_owned(), v);
    }
    json!({"type": "object", "properties": p, "required": required, "additionalProperties": false})
}
/// `[{source_id, quote}]`, as `propose_edit` takes it.
fn citations_schema(desc: &str) -> Value {
    json!({"type": "array", "description": desc, "items": {"type": "object", "properties": {
        "source_id": {"type": "string", "description": "A captured source (src_...), from capture_source or list_sources."},
        "quote": {"type": "string", "description": "A passage copied exactly from that source's text (at least 12 characters)."}
    }, "required": ["source_id", "quote"]}})
}

fn panel_schema(desc: &str) -> Value {
    json!({"type": "object", "description": desc, "properties": {
        "visible": {"type": "boolean"},
        "width": {"type": "integer", "description": "Width in CSS pixels (about 200-700)."}
    }, "additionalProperties": false})
}

const DOC_PATH: &str = "Absolute path (or relative to the open folder) of an open document, or the tab id from get_ui_state (the only way to address an unsaved draft). Omit to use the active tab.";

fn build() -> Vec<ToolDef> {
    use Policy::*;
    use Route::*;
    let bridge = Bridge { timeout_secs: 15 };
    vec![
        // ---- workspace ----
        ToolDef {
            name: "get_ui_state",
            description: "Describe what the user sees in AMark right now: the open folder, which panels are visible (sidebar, margin, browser, chat, sources) and their widths, whether focus mode (only the document on screen) or typewriter mode is on, the open tabs (id, path or draft title, view mode, unsaved changes, which one is active) and the active document's selection. Call this first when the user refers to 'this document', 'here' or 'what I'm looking at'.",
            schema: obj(vec![], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "set_panels",
            description: "Show, hide or resize AMark's panels. Each of sidebar, margin, browser, chat, sources takes {visible?, width?}. Browser, chat and sources share one pane on the right, so showing one replaces the other; while the pane is open the sidebar and the margin give way. Also selects the sidebar view (files | search | outline | versions). Returns the resulting layout.",
            schema: obj(
                vec![
                    ("sidebar", panel_schema("Left side panel (files / search / outline / versions).")),
                    ("margin", panel_schema("Review margin beside the document: changes, comments and proposals. Hidden it is a strip of markers; its width is fixed.")),
                    ("browser", panel_schema("The right pane showing web pages. Prefer browser_open to show it with a page.")),
                    ("chat", panel_schema("The right pane showing this chat (otherwise the chat is a line under the document).")),
                    ("sources", panel_schema("The right pane showing the document's citations and captured pages.")),
                    ("sidebar_tab", e(&["files", "search", "outline", "versions"], "Which view the side panel shows.")),
                ],
                &[],
            ),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "list_files",
            description: "List files and folders as an indented tree. Defaults to the open folder (respects .gitignore, skips hidden files and node_modules). Use it to find documents before read_document / open_document.",
            schema: obj(
                vec![
                    ("path", s("Directory to list: absolute, or relative to the open folder. Default: the open folder.")),
                    ("max_depth", int("How many levels to show (default 3, max 8).")),
                    ("markdown_only", b("Only show Markdown files (and the folders that contain them).")),
                ],
                &[],
            ),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "open_document",
            description: "Open a file in the editor (or switch to its tab if already open) and make it the active tab. Optionally scroll to a line or to a heading and put the cursor there.",
            schema: obj(
                vec![
                    ("path", s("Absolute path, or relative to the open folder.")),
                    ("line", int("1-based line to move the cursor to.")),
                    ("heading", s("Heading text (without the #) to move the cursor to; used when line is not given.")),
                    ("view", e(&["formatted", "source"], "Open it in this view.")),
                ],
                &["path"],
            ),
            policy: Auto,
            route: Bridge { timeout_secs: 30 },
        },
        ToolDef {
            name: "close_tab",
            description: "Close an open tab. Unsaved changes are written to disk first.",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "focus",
            description: "Move keyboard focus to the editor, the browser panel or the chat input (showing the panel if needed).",
            schema: obj(vec![("target", e(&["editor", "browser", "chat"], "Where to put focus."))], &["target"]),
            policy: Auto,
            route: bridge,
        },
        // ---- documents ----
        ToolDef {
            name: "read_document",
            description: "Read the Markdown of an open document (or any file inside the open folder, from disk). Returns the text, with a header line giving the path and total line count. The text is the whole file as stored: YAML front matter (--- block at the top), <!--amark:...--> comment markers, image links (relative paths such as `My Doc.assets/image.png`, percent-encoded), ```mermaid diagram fences and $...$ / $$...$$ maths all appear as plain Markdown. Always read right before editing: the user may have changed it. For large documents use start_line/end_line.",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("line_numbers", b("Prefix every line with its 1-based number (useful before a line-range edit).")),
                    ("start_line", int("First line to return (1-based).")),
                    ("end_line", int("Last line to return (inclusive).")),
                ],
                &[],
            ),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "get_selection",
            description: "Return the text the user has selected in the active document (empty when nothing is selected), and for the Source view its line range and character offsets. Use this when the user says 'this paragraph' or 'the selected text'.",
            schema: obj(vec![], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "edit_document",
            description: "Edit an open document. Either replace an exact string: old_string -> new_string (old_string must occur exactly once unless replace_all is true), or replace a line range: start_line..end_line (inclusive, 1-based) with new_text. The change goes through the live editor, so it shows immediately and the user can undo it. Front matter, Mermaid fences and maths are ordinary text here and can be edited like any other (keep a diagram's ```mermaid fence and a formula's $$ lines intact; use insert_image, not a hand-written link, to add a picture file). Fails with a clear message (and changes nothing) when old_string is missing or ambiguous: read the document again and use a longer old_string. Documents that are not open are opened first. Files in `propose` mode (see get_ui_state / read_document `mode`) are not edited: the edit becomes a proposal the user approves (give a reason), and in `comment` mode this tool is refused.",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("old_string", s("Exact text to replace (include enough context to be unique).")),
                    ("new_string", s("Replacement text. Empty string deletes old_string.")),
                    ("replace_all", b("Replace every occurrence of old_string.")),
                    ("start_line", int("First line of the range to replace (1-based).")),
                    ("end_line", int("Last line of the range to replace (inclusive). Use start_line-1 to insert before start_line without replacing anything.")),
                    ("new_text", s("Text that replaces the line range (without a trailing newline unless you want a blank line).")),
                    ("reason", s("Optional one-sentence reason for the change. It is shown with the change in the review margin so the user sees why (it is kept in AMark, never written into the file). In a `propose` file the edit becomes a proposal and the reason is required.")),
                ],
                &[],
            ),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "insert_text",
            description: "Insert Markdown text into a document without replacing anything. position: 'end' (default, appends on a new line), 'start', 'cursor' (the editor's cursor of the active document) or 'after_line' with line. Goes through the live editor and is undoable.",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("text", s("Markdown to insert.")),
                    ("position", e(&["end", "start", "cursor", "after_line"], "Where to insert (default end).")),
                    ("line", int("For position 'after_line': insert after this 1-based line (0 = before the first line).")),
                    ("reason", s("Optional one-sentence reason, shown with the change in the review margin (kept in AMark, never written into the file). In a `propose` file the insertion becomes a proposal and the reason is required.")),
                ],
                &["text"],
            ),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "insert_image",
            description: "Insert a picture into a document. source is a local image file (absolute, or relative to the open folder) or an http(s) address. The file is copied (an address is downloaded, at most 10 MiB, PNG / JPEG / GIF / WebP / SVG / BMP / TIFF / AVIF) into the document's image folder (next to the document, `<name>.assets/` by default, a unique file name) and a relative Markdown link `![alt](<name>.assets/file.png)` is inserted; the document must be a saved file. position: 'end' (default), 'start', 'cursor' (active document) or 'after_line' with line, as for insert_text. Local files run without asking, web addresses ask the user first. Goes through the live editor and is undoable (the copied file stays).",
            schema: obj(
                vec![
                    ("source", s("Local image path or http(s) URL.")),
                    ("alt", s("Alt text for the image (default: the file name without extension).")),
                    ("path", s(DOC_PATH)),
                    ("position", e(&["end", "start", "cursor", "after_line"], "Where to insert (default end).")),
                    ("line", int("For position 'after_line': insert after this 1-based line (0 = before the first line).")),
                ],
                &["source"],
            ),
            policy: Source,
            route: Bridge { timeout_secs: 45 },
        },
        ToolDef {
            name: "set_view_mode",
            description: "Switch a document between the Formatted (rich text) and Source (raw Markdown) view.",
            schema: obj(
                vec![("mode", e(&["formatted", "source", "toggle"], "Target view.")), ("path", s(DOC_PATH))],
                &["mode"],
            ),
            policy: Auto,
            route: bridge,
        },
        // ---- browser ----
        ToolDef {
            name: "browser_open",
            description: "Show the browser panel (creating the page if needed) and optionally load a URL, in the active tab, in tab `tab` (which becomes the active one) or, with new_tab, in a new tab. A bare word or phrase is searched on DuckDuckGo. Sites the user has not opened in this session, and URLs with a long query, need the user to approve first. Returns the page state {tab,url,title,loading,canGoBack,canGoForward,tabs}.",
            schema: obj(vec![("url", s("URL or search text.")), ("new_tab", b("Open a new tab (and make it active) for this."))], &[]),
            policy: Nav,
            route: Browser,
        },
        ToolDef {
            name: "browser_navigate",
            description: "Navigate the browser panel: give url, or action back | forward | reload. Waits for the page to settle and returns its state. Take a new browser_snapshot afterwards.",
            schema: obj(
                vec![("url", s("URL or search text.")), ("action", e(&["back", "forward", "reload"], "History action instead of a URL."))],
                &[],
            ),
            policy: Nav,
            route: Browser,
        },
        ToolDef {
            name: "browser_snapshot",
            description: "Read the current page: URL, title, an accessibility-style tree of the interactive and structural elements with refs like [ref=a1-e12], and the visible text. Use the refs with browser_click / browser_type / browser_select / browser_hover / browser_scroll. Refs go stale when the page changes; take a fresh snapshot after navigating or acting.",
            schema: obj(vec![("max_chars", int("Cap on the size of the output (default 40000)."))], &[]),
            policy: ReadOnly,
            route: Browser,
        },
        ToolDef {
            name: "browser_click",
            description: "Click an element of the page by its snapshot ref. Returns what changed (the page state).",
            schema: obj(vec![("ref", s("Element ref from browser_snapshot, e.g. a1-e12."))], &["ref"]),
            policy: Ask,
            route: Browser,
        },
        ToolDef {
            name: "browser_type",
            description: "Type text into an input, textarea or contenteditable element identified by its snapshot ref. submit=true presses Enter afterwards; clear=true empties the field first. Real keystrokes are delivered when possible (result input: trusted), else the typing is emulated (input: synthetic, with inputReason).",
            schema: obj(
                vec![
                    ("ref", s("Element ref from browser_snapshot.")),
                    ("text", s("Text to type.")),
                    ("submit", b("Press Enter after typing.")),
                    ("clear", b("Clear the field before typing.")),
                ],
                &["ref", "text"],
            ),
            policy: Ask,
            route: Browser,
        },
        ToolDef {
            name: "browser_press",
            description: "Press a key on the focused element of the page, e.g. Enter, Escape, Tab, ArrowDown, Control+a. Plain and Shift keys are delivered as real keystrokes when possible (result input: trusted); shortcuts with Control, Alt or Meta are always emulated as page events.",
            schema: obj(vec![("key", s("Key name, optionally with modifiers joined by +."))], &["key"]),
            policy: Ask,
            route: Browser,
        },
        ToolDef {
            name: "browser_scroll",
            description: "Scroll the page by dx/dy pixels (positive dy scrolls down), or scroll the element with the given ref into view.",
            schema: obj(
                vec![("ref", s("Element ref to scroll into view.")), ("dx", num("Horizontal pixels.")), ("dy", num("Vertical pixels."))],
                &[],
            ),
            policy: Auto,
            route: Browser,
        },
        ToolDef {
            name: "browser_select",
            description: "Choose an option (by value or visible label) in a <select> element identified by its snapshot ref.",
            schema: obj(vec![("ref", s("Element ref of the select.")), ("value", s("Option value or label."))], &["ref", "value"]),
            policy: Ask,
            route: Browser,
        },
        ToolDef {
            name: "browser_hover",
            description: "Move the pointer over an element by its snapshot ref (opens hover menus and tooltips).",
            schema: obj(vec![("ref", s("Element ref from browser_snapshot."))], &["ref"]),
            policy: Auto,
            route: Browser,
        },
        ToolDef {
            name: "browser_wait_for",
            description: "Wait until the page contains some text or matches a CSS selector, or until timeout_ms (default 10000). Use after actions that load content.",
            schema: obj(
                vec![
                    ("text", s("Text that must appear on the page.")),
                    ("selector", s("CSS selector that must match an element.")),
                    ("timeout_ms", int("Maximum wait in milliseconds.")),
                ],
                &[],
            ),
            policy: Auto,
            route: Browser,
        },
        ToolDef {
            name: "browser_evaluate",
            description: "Run a JavaScript expression in the page and return its JSON-serialisable result (promises are awaited). Use for reading page data that the snapshot does not show.",
            schema: obj(vec![("expression", s("JavaScript expression or function body."))], &["expression"]),
            policy: Ask,
            route: Browser,
        },
        ToolDef {
            name: "browser_screenshot",
            description: "Take a screenshot of a browser tab's page and return it as an image. Works for hidden tabs and a hidden panel too.",
            schema: obj(vec![], &[]),
            policy: ReadOnly,
            route: Browser,
        },
        ToolDef {
            name: "browser_get_state",
            description: "Return {tab,url,title,loading,canGoBack,canGoForward,visible,tabs:[{tab,url,title,loading,active}]} and, when present, recent downloads and a pending sign-in (which only the user can complete), without changing anything. Tabs and downloads of sites the user has not let you read show only the site (restricted: true).",
            schema: obj(vec![], &[]),
            policy: ReadOnly,
            route: Browser,
        },
        // ---- find, search, outline, export (M3b) ----
        ToolDef {
            name: "find_in_document",
            description: "Find text inside one document (the active one by default, or an open document, or a file on disk). Works on the document's Markdown source including unsaved edits, exactly like the Find panel (case, whole word and regex flags). Returns the total, and per match: 1-based line, 1-based column, the matched text and the line it is on (plus surrounding lines with context_lines). Use it to locate text before edit_document or open_document {line}.",
            schema: obj(
                vec![
                    ("query", s("Text to find, or a JavaScript regular expression when regex is true.")),
                    ("path", s(DOC_PATH)),
                    ("case_sensitive", b("Match case (default false).")),
                    ("whole_word", b("Only whole words (default false).")),
                    ("regex", b("Treat query as a regular expression (default false).")),
                    ("max_results", int("Most matches to return (default 50, max 500).")),
                    ("context_lines", int("Lines of context before and after each match (default 0, max 5).")),
                ],
                &["query"],
            ),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "search_files",
            description: "Search the open folder (respects .gitignore, skips hidden files, node_modules and binaries). By default a full-text search that returns matching files with the matching lines (1-based line numbers); with names_only it does a fuzzy file-name search (fzf-like, best match first) and returns relative paths. Use glob to limit the files (e.g. \"*.md\" or \"docs/**\"). Open a hit with open_document {path, line}.",
            schema: obj(
                vec![
                    ("query", s("Text to search for (regex when regex is true), or the fuzzy pattern when names_only.")),
                    ("glob", s("Only search files matching this glob; several globs separated by commas.")),
                    ("names_only", b("Fuzzy-match file names instead of searching file contents.")),
                    ("case_sensitive", b("Match case (default false).")),
                    ("whole_word", b("Only whole words (default false).")),
                    ("regex", b("Treat query as a regular expression (default false).")),
                    ("max_results", int("Most matches (or file names) to return (default 50, max 500).")),
                    ("folder", s("Absolute folder to search instead of the open folder.")),
                ],
                &["query"],
            ),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "get_outline",
            description: "The heading outline of a document (the active one by default): each heading's level (1-6), text and 1-based line, in order. Includes setext headings and headings inside quotes and lists, skips code blocks and front matter. Use it to understand a document's structure or to pick a heading for open_document {heading}.",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("max_depth", int("Only levels 1..max_depth, counted from H1 (default 6).")),
                ],
                &[],
            ),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "export_document",
            description: "Export an open document to Word (.docx), PDF or HTML with pandoc (PDF also needs typst; if they are missing the error says to run `brew install pandoc typst`). Comments become Word comments with author, date and replies, tracked changes become Word insertions/deletions (HTML and PDF show them as notes, underline and strike-through). Writes a file and returns its path; by default it goes next to the document with the matching extension. Only permitted images are included (local ones inside the document's folder or the open folder, remote ones from hosts the user allowed for the document); the rest are replaced by their alt text and listed in skipped_resources. Raw HTML in the Markdown is not passed through.",
            schema: obj(
                vec![
                    ("format", e(&["docx", "pdf", "html"], "Output format.")),
                    ("path", s(DOC_PATH)),
                    ("output", s("Absolute path of the file to write (default: next to the document). Required for unsaved drafts.")),
                    ("include_comments", b("Include comments (default true).")),
                    ("include_track_changes", b("Include tracked changes (default true).")),
                ],
                &["format"],
            ),
            policy: Ask,
            route: Bridge { timeout_secs: 150 },
        },
        // ---- versions, comments, review (M3a) ----
        ToolDef {
            name: "list_versions",
            description: "List the saved versions (snapshots) of a document, newest first: id, name, cause (manual = the user pressed Cmd-S or save_version; 'outside write' / 'before restore' = automatic safety copies), time and size. Use the ids with show_version, restore_version and set_baseline. The document must be a saved file.",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "save_version",
            description: "Save the document's current text as a named checkpoint (the same as the user pressing Cmd-S). The file itself is always saved as the user types; versions are explicit restore points. Do this before a large rewrite so the user can go back.",
            schema: obj(vec![("path", s(DOC_PATH)), ("name", s("Optional name, e.g. 'before restructuring'."))], &[]),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "show_version",
            description: "Return the full text of a saved version (read-only; nothing changes in the editor). Use it to compare with the current text or to recover a passage. Ids come from list_versions.",
            schema: obj(vec![("path", s(DOC_PATH)), ("id", int("Version id from list_versions."))], &["id"]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "restore_version",
            description: "Replace the document's text with a saved version. The current text is saved as a version first and the restore is a single undo step in the editor, so it can be reverted. Ids come from list_versions.",
            schema: obj(vec![("path", s(DOC_PATH)), ("id", int("Version id from list_versions."))], &["id"]),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "list_comments",
            description: "List the review comments stored in the document (HTML comment markers in the file): id (c1, c2... by position), author, time, body, the anchored text, line and replies. Ids stay valid until the document changes. Read these before editing when the user says 'address my comments'.",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "add_comment",
            description: "Add a comment anchored to exact text in the document (comment markers are written into the file, the text itself is not changed). anchor_text must match the document text exactly and case-sensitively, ignoring existing comment markers; if it occurs several times pass occurrence (1-based). The comment is authored with the agent name from AMark's settings (default 'Claude') unless author is given. Undoable.",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("anchor_text", s("Exact text to attach the comment to (a few words to one sentence works best).")),
                    ("occurrence", int("Which occurrence of anchor_text (1 = first). Required when it occurs more than once.")),
                    ("body", s("The comment text. Line breaks are allowed.")),
                    ("author", s("Author name. Default: the agent name set in AMark.")),
                ],
                &["anchor_text", "body"],
            ),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "reply_comment",
            description: "Add a reply to an existing comment thread. Ids come from list_comments. Authored with the agent name from AMark's settings (default 'Claude') unless author is given. Undoable.",
            schema: obj(
                vec![("path", s(DOC_PATH)), ("id", s("Comment id from list_comments, e.g. c2.")), ("body", s("Reply text.")), ("author", s("Author name. Default: the agent name set in AMark."))],
                &["id", "body"],
            ),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "resolve_comment",
            description: "Resolve a comment thread: its markers (comment and replies) are removed from the file and the anchored text stays. Comment ids are renumbered afterwards. Undoable.",
            schema: obj(vec![("path", s(DOC_PATH)), ("id", s("Comment id from list_comments."))], &["id"]),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "list_changes",
            description: "List the changes the user has not reviewed yet: the difference between the document's review baseline (how it was when first opened, or a version / point the user chose) and its current text, at word level grouped by sentence. Each change has an id that names this list (use it exactly as given), kind (insert | delete | replace), origin ('in-app' typed by the user, 'incoming' written to the file from outside, 'agent' made through these tools, or 'mixed'), the old and new text, the line and surrounding context. accept_change and reject_change refuse an id without its list, an id of a list AMark no longer keeps, and a change that differs from what this list showed: then call list_changes again. Your own edits show up here as origin 'agent'. For a file in audit mode the baseline is the last commit the user reviewed: the result also has `audit.commits` (commits since, oldest first: hash, short, author, coauthors, subject) and each change lists the `commits` that wrote it and whether it is `uncommitted`. Every result carries the file's edit `mode` (direct, audit, propose, comment).",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "accept_change",
            description: "Accept one change: it becomes part of the review baseline and stops being listed. The text of the document does not change. Asks the user for permission because accepting is the user's decision about your edits. Refused for files in `propose` and `audit` mode: an agent cannot accept its own changes there. Ids come from list_changes.",
            schema: obj(vec![("path", s(DOC_PATH)), ("id", s("Change id exactly as list_changes gave it (it names that list)."))], &["id"]),
            policy: Ask,
            route: bridge,
        },
        ToolDef {
            name: "reject_change",
            description: "Reject one change: the document text is reverted to the baseline text for that change (comment markers inside it are kept). One undo step. Ids come from list_changes.",
            schema: obj(vec![("path", s(DOC_PATH)), ("id", s("Change id exactly as list_changes gave it (it names that list)."))], &["id"]),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "accept_all",
            description: "Accept every pending change (the current text becomes the review baseline). Asks the user for permission. Refused for files in `propose` and `audit` mode.",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: Ask,
            route: bridge,
        },
        ToolDef {
            name: "reject_all",
            description: "Reject every pending change: the document text goes back to the review baseline (comment markers are kept). One undo step.",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "set_baseline",
            description: "Move the review baseline: to the current text (clears the pending changes), or to a saved version with version_id (so changes are listed against that version). Asks the user for permission. Refused for files in `propose` and `audit` mode.",
            schema: obj(vec![("path", s(DOC_PATH)), ("version_id", int("Use this saved version as the baseline. Omit to use the current text."))], &[]),
            policy: Ask,
            route: bridge,
        },
        // ---- git (M4b) ----
        ToolDef {
            name: "git_status",
            description: "Git status of the open folder (or of the repository containing `path`): branch (or detached HEAD), ahead/behind, and the changed files with their state (modified, added, deleted, renamed, untracked, conflicted...) as paths relative to the repository root. With since_base=true it lists the files that differ from the repository's base branch instead (committed and uncommitted work). Says so when the folder is not a git repository. Git features are off for a repository until the user trusts it in the Files sidebar; until then this fails with a \"not trusted\" error (the agent cannot grant trust).",
            schema: obj(
                vec![
                    ("path", s("A file or folder inside the repository. Default: the open folder.")),
                    ("since_base", b("List files changed since the merge base with the repository's base branch instead of the working-tree status.")),
                ],
                &[],
            ),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "git_log",
            description: "Git commits that touched a document (git log --follow, so renames are followed), newest first: hash, short hash, author, date, subject. Use the hash with git_show or set_baseline_to_git_ref. Empty for a file that is not tracked yet.",
            schema: obj(vec![("path", s(DOC_PATH)), ("limit", int("How many commits (default 30, max 200)."))], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "git_show",
            description: "The full text of a document at a git revision (a commit hash, HEAD, HEAD~2, a branch or a tag). Read-only; nothing changes in the editor. Use it to see how the text looked before, or to compare with read_document.",
            schema: obj(vec![("path", s(DOC_PATH)), ("rev", s("Revision, for example HEAD, HEAD~1, main, a1b2c3d."))], &["rev"]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "set_baseline_to_git_ref",
            description: "Move the document's review baseline to a git revision (HEAD, HEAD~1, a branch, a commit), so list_changes reports everything that differs from that revision. Asks the user for permission. Refused for files in `propose` and `audit` mode.",
            schema: obj(vec![("path", s(DOC_PATH)), ("rev", s("Revision, for example HEAD, HEAD~1, main, a1b2c3d."))], &["rev"]),
            policy: Ask,
            route: bridge,
        },
        ToolDef {
            name: "git_blame",
            description: "Which git commit wrote each line of a document (git blame of the file on disk, renames followed): per line the short hash, author, date and subject; lines in no commit are marked uncommitted. Read-only.",
            schema: obj(vec![("path", s(DOC_PATH))], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        ToolDef {
            name: "git_commit",
            description: "Commit one document, and only that file (a pending rename goes with it), with your message; unsaved text in an open tab is saved first. Asks the user for permission. Repository hooks do not run. Refused when the file is in `propose` or `comment` mode and its content is not approved by the user, when other files have staged changes (ask the user), during a merge or rebase, and in a repository the user has not trusted.",
            schema: obj(vec![("path", s(DOC_PATH)), ("message", s("The commit message (required)."))], &["message"]),
            policy: Ask,
            route: bridge,
        },
        // ---- agent edit policy (M5b) ----
        ToolDef {
            name: "propose_edit",
            description: "Propose a change to a file without touching it: the file keeps its approved text and the user accepts or rejects the proposal in AMark (review margin, Proposals). Use this for files in `propose` mode (CLAUDE.md, AGENTS.md, .amark/policy.toml, .claude/settings.json and anything else the policy lists) and whenever you want the user's say before a change. Give the change like edit_document (old_string + new_string, or start_line + end_line + new_text) or the whole new text as `content`, and a short `reason`. When the change builds on a web page, capture it (capture_source) and give `citations`: the source id and the exact passage; the user sees each quote with its check. `sources` (plain URLs) still works for pages you did not capture. Returns the proposal id: you do not have to wait for an answer, keep working and mention the proposal in your summary. A proposal with exactly the text the user already rejected is refused with their reason; if you have new grounds, call again with resubmit: true and a different reason. Not allowed in `comment` mode files.",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("reason", s("Why the change should be made, in one or two sentences (required).")),
                    ("old_string", s("Exact text to replace (must occur exactly once unless replace_all).")),
                    ("new_string", s("Replacement text. Empty string deletes old_string.")),
                    ("replace_all", b("Replace every occurrence of old_string.")),
                    ("start_line", int("First line of the range to replace (1-based).")),
                    ("end_line", int("Last line of the range to replace (inclusive); start_line-1 inserts before start_line.")),
                    ("new_text", s("Text that replaces the line range.")),
                    ("content", s("The whole new text of the file instead of an edit (also creates a file that does not exist).")),
                    ("sources", json!({"type": "array", "items": {"type": "string"}, "description": "http(s) URLs the change is based on. Stored with the proposal and shown to the user."})),
                    ("citations", citations_schema("Quotes from captured pages that the change rests on. Each quote is checked against the capture: one that is not on the page, or shorter than 12 characters, refuses the whole proposal. Shown on the proposal's card.")),
                    ("resubmit", b("Propose text the user has rejected before, with a new reason (the reason must differ from the earlier one).")),
                ],
                &["path", "reason"],
            ),
            policy: Auto,
            route: bridge,
        },
        ToolDef {
            name: "list_decisions",
            description: "The user's decisions on proposals: accepted and rejected ones, newest first, with the reason the user gave when rejecting, the author, the reason given with the proposal and its sources. Read this before proposing something that may have been proposed before. Optionally only for one file.",
            schema: obj(vec![("path", s("Only decisions about this file (absolute path, or relative to the open folder)."))], &[]),
            policy: ReadOnly,
            route: bridge,
        },
        // ---- source trail (M5c) ----
        ToolDef {
            name: "capture_source",
            description: "Capture the page shown in a browser tab as a source you can cite: its visible text (what browser_snapshot reads, whole), address, title and a screenshot are stored privately in AMark, as the page looked now. Capture a page as soon as you are going to use anything from it in a document, before you leave it. Returns the source id (src_...) and the beginning of the captured text. To cite, copy a passage exactly from that text and use add_citation (or `citations` in propose_edit). Capturing the same unchanged page again gives the same source. Needs the user's permission to read the site, like browser_snapshot.",
            schema: obj(vec![("tab", int("Tab id from browser_get_state (default: the active tab)."))], &[]),
            policy: Auto,
            route: Sources,
        },
        ToolDef {
            name: "get_source",
            description: "Read a captured source: address, title, capture time, the latest re-check and the captured text (up to max_chars, default 40000). Use it to copy the exact passage you want to quote, or to see what a page said when it was captured. The first read of a site in a chat asks the user, as reading the live page would.",
            schema: obj(vec![("id", s("The source id (src_...).")), ("max_chars", int("Longest text to return (default 40000, at most 400000)."))], &["id"]),
            policy: ReadOnly,
            route: Sources,
        },
        ToolDef {
            name: "list_sources",
            description: "With `path`: the citations of a document (footnotes [^amark-...]) with source id, quote, link and status: verified (the quote is in the captured page), missing (it is not), unknown (not captured on this machine), changed or gone (what the latest re-check found). Without `path`: the most recent captures. Captures of sites the user has not let you read show only the site.",
            schema: obj(vec![("path", s("A document: absolute path, path relative to the open folder, or tab id. Omit for the recent captures."))], &[]),
            policy: ReadOnly,
            route: Sources,
        },
        ToolDef {
            name: "check_sources",
            description: "Load every page a document cites again (in a background tab; the user's view does not change) and check whether each quote is still there. Per citation: unchanged, changed_quote_ok, changed_quote_missing, gone (HTTP error), unreachable, not_allowed (a site the user has not let you read in this chat; get_source on its source asks them) or unknown_source; quote_in_capture: false means the quote was not even in the original capture. new_source_id is the capture of the page as it is now. Use it before relying on older citations, and update text whose quote has gone. Can take up to a minute per page.",
            schema: obj(vec![("path", s("The document: absolute path, path relative to the open folder, or tab id."))], &["path"]),
            policy: Auto,
            route: Sources,
        },
        ToolDef {
            name: "add_citation",
            description: "Cite a captured page in a document: inserts a footnote reference after `after_text` (or at the end of `line`) and the footnote itself (link, access date, your quote) at the end of the document. Use it for every statement you take from the web. The quote is checked against the capture first and the call is refused if the page does not say exactly that, or the quote is shorter than 12 characters: copy it from get_source, without added quotation marks. Follows the file's agent mode like any edit (a `propose` file gets a proposal; give a `reason`).",
            schema: obj(
                vec![
                    ("path", s(DOC_PATH)),
                    ("source_id", s("The captured source (src_...), from capture_source or list_sources.")),
                    ("quote", s("The passage that supports the statement, exactly as the captured text has it.")),
                    ("after_text", s("Text in the document that the footnote reference goes right after (must occur exactly once). Give this or `line`.")),
                    ("line", int("1-based line whose end gets the footnote reference. Give this or `after_text`.")),
                    ("reason", s("One sentence on why, shown to the user; required in a `propose` file.")),
                ],
                &["path", "source_id", "quote"],
            ),
            policy: Auto,
            route: Bridge { timeout_secs: 30 },
        },
        // ---- permission prompt ----
        ToolDef {
            name: "approve",
            description: "Permission prompt tool used by AMark itself: shows the user an approval card for a tool call that is not pre-allowed. Not meant to be called by the agent.",
            schema: json!({"type": "object", "properties": {
                "tool_name": {"type": "string"},
                "input": {"type": "object"},
                "tool_use_id": {"type": "string"}
            }, "required": ["tool_name", "input"], "additionalProperties": true}),
            policy: Auto,
            route: Approve,
        },
    ]
}

pub fn tools() -> &'static [ToolDef] {
    static TOOLS: OnceLock<Vec<ToolDef>> = OnceLock::new();
    TOOLS.get_or_init(|| {
        let mut tools = build();
        // Every browser tool can name the tab it acts on.
        for t in tools.iter_mut().filter(|t| t.route == Route::Browser) {
            t.schema["properties"]["tab"] = int("Tab id from browser_get_state (default: the active tab).");
        }
        tools
    })
}

pub fn find(name: &str) -> Option<&'static ToolDef> {
    tools().iter().find(|t| t.name == name)
}

/// `--allowedTools` value: Claude's own read-only tools plus every pre-allowed AMark tool.
pub fn allowed_tools() -> Vec<String> {
    let mut v: Vec<String> = ["Read", "Glob", "Grep"].iter().map(|s| s.to_string()).collect();
    v.extend(
        tools()
            .iter()
            .filter(|t| t.route != Route::Approve && matches!(t.policy, Policy::ReadOnly | Policy::Auto))
            .map(|t| format!("mcp__amark__{}", t.name)),
    );
    v
}

// ---- argument validation ----

fn type_ok(ty: &str, v: &Value) -> bool {
    match ty {
        "string" => v.is_string(),
        "integer" => v.is_i64() || v.is_u64() || v.as_f64().is_some_and(|f| f.fract() == 0.0),
        "number" => v.is_number(),
        "boolean" => v.is_boolean(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        _ => true,
    }
}

/// Validates `args` against the small JSON-schema subset the registry uses (type, enum, required,
/// properties, additionalProperties:false). The message is written for the agent.
pub fn validate(schema: &Value, args: &Map<String, Value>) -> Result<(), String> {
    let props = schema.get("properties").and_then(Value::as_object);
    if let Some(req) = schema.get("required").and_then(Value::as_array) {
        let missing: Vec<&str> = req.iter().filter_map(Value::as_str).filter(|k| args.get(*k).is_none() || args.get(*k).is_some_and(Value::is_null)).collect();
        if !missing.is_empty() {
            return Err(format!("missing required argument(s): {}", missing.join(", ")));
        }
    }
    let closed = schema.get("additionalProperties") == Some(&Value::Bool(false));
    for (k, v) in args {
        match props.and_then(|p| p.get(k)) {
            None if closed => {
                let known: Vec<&str> = props.map(|p| p.keys().map(String::as_str).collect()).unwrap_or_default();
                return Err(format!("unknown argument '{k}' (accepted: {})", known.join(", ")));
            }
            None => {}
            Some(_) if v.is_null() => {}
            Some(p) => {
                if let Some(ty) = p.get("type").and_then(Value::as_str) {
                    if !type_ok(ty, v) {
                        return Err(format!("argument '{k}' must be of type {ty}"));
                    }
                }
                if let Some(en) = p.get("enum").and_then(Value::as_array) {
                    if !en.contains(v) {
                        let opts: Vec<String> = en.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect();
                        return Err(format!("argument '{k}' must be one of: {}", opts.join(", ")));
                    }
                }
                if p.get("type").and_then(Value::as_str) == Some("object") {
                    if let (Some(inner), Some(map)) = (Some(p), v.as_object()) {
                        validate(inner, map).map_err(|m| format!("{k}: {m}"))?;
                    }
                }
            }
        }
    }
    Ok(())
}

// ---- browser mapping ----

/// Maps a `browser_*` tool call to the contract's `BrowserOp` (as JSON; the caller deserialises it).
pub fn browser_op_json(tool: &str, args: &Map<String, Value>) -> Result<Value, String> {
    let op = match tool {
        "browser_open" => "open",
        "browser_navigate" => {
            let url = args.get("url").and_then(Value::as_str);
            let action = args.get("action").and_then(Value::as_str);
            return match (url, action) {
                (Some(_), Some(_)) => Err("give either url or action, not both".into()),
                (Some(u), None) => Ok(json!({"op": "navigate", "url": u})),
                (None, Some(a)) => Ok(json!({"op": a})),
                (None, None) => Err("give url or action (back | forward | reload)".into()),
            };
        }
        "browser_snapshot" => "snapshot",
        "browser_click" => "click",
        "browser_type" => "type",
        "browser_press" => "press",
        "browser_scroll" => "scroll",
        "browser_select" => "select",
        "browser_hover" => "hover",
        "browser_wait_for" => "wait_for",
        "browser_evaluate" => "evaluate",
        "browser_screenshot" => "screenshot",
        "browser_get_state" => "get_state",
        other => return Err(format!("not a browser tool: {other}")),
    };
    let mut m = args.clone();
    m.retain(|_, v| !v.is_null());
    m.insert("op".into(), Value::String(op.into()));
    Ok(Value::Object(m))
}

// ---- results ----

#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    Text(String),
    Image { data: String, mime: String },
}

/// Turns a successful bridge/browser result into content blocks.
pub fn format_result(tool: &str, v: &Value) -> Vec<Out> {
    if tool == "browser_screenshot" {
        if let Some(data) = v.get("png_base64").and_then(Value::as_str) {
            let w = v.get("width").and_then(Value::as_u64).unwrap_or(0);
            let h = v.get("height").and_then(Value::as_u64).unwrap_or(0);
            return vec![Out::Image { data: data.to_owned(), mime: "image/png".into() }, Out::Text(format!("Screenshot {w}x{h}px."))];
        }
    }
    if tool == "browser_snapshot" {
        if let Some(tree) = v.get("tree").and_then(Value::as_str) {
            let mut t = format!(
                "URL: {}\nTitle: {}\n\n{}",
                v.get("url").and_then(Value::as_str).unwrap_or(""),
                v.get("title").and_then(Value::as_str).unwrap_or(""),
                tree
            );
            if let Some(text) = v.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                t.push_str("\n\nVisible text:\n");
                t.push_str(text);
            }
            if let Some(om) = v.get("omitted").and_then(Value::as_array).filter(|a| !a.is_empty()) {
                t.push_str(&format!("\n\n(omitted: {})", om.iter().map(|x| x.as_str().map(str::to_owned).unwrap_or_else(|| x.to_string())).collect::<Vec<_>>().join("; ")));
            }
            return vec![Out::Text(t)];
        }
    }
    match v {
        Value::String(s) => vec![Out::Text(s.clone())],
        Value::Null => vec![Out::Text("ok".into())],
        other => vec![Out::Text(serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()))],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn names_are_unique_and_schemas_are_objects() {
        let mut seen = std::collections::HashSet::new();
        for t in tools() {
            assert!(seen.insert(t.name), "duplicate tool {}", t.name);
            assert_eq!(t.schema["type"], "object", "{}", t.name);
            assert!(t.description.len() > 30, "{} needs a real description", t.name);
        }
        for name in [
            "get_ui_state", "set_panels", "list_files", "open_document", "close_tab", "focus", "read_document", "get_selection",
            "edit_document", "insert_text", "insert_image", "set_view_mode", "browser_open", "browser_navigate", "browser_snapshot", "browser_click",
            "browser_type", "browser_press", "browser_scroll", "browser_select", "browser_hover", "browser_wait_for",
            "browser_evaluate", "browser_screenshot", "browser_get_state", "approve",
            "list_versions", "save_version", "show_version", "restore_version", "list_comments", "add_comment", "reply_comment",
            "resolve_comment", "list_changes", "accept_change", "reject_change", "accept_all", "reject_all", "set_baseline", "propose_edit", "list_decisions", "find_in_document", "search_files",
            "get_outline", "export_document", "git_status", "git_log", "git_show", "set_baseline_to_git_ref", "git_blame", "git_commit",
            "capture_source", "get_source", "list_sources", "check_sources", "add_citation",
        ] {
            assert!(find(name).is_some(), "missing tool {name}");
        }
    }

    #[test]
    fn list_changes_promises_no_plain_ids() {
        // Round 5, 3: ids name their list; a plain `ch1` is refused, and an id holds only as long as
        // AMark keeps that list.
        let d = find("list_changes").unwrap().description;
        assert!(!d.contains("ch1"), "{d}");
        assert!(!d.contains("valid until"), "{d}");
        assert!(d.contains("list_changes again"), "{d}");
    }

    #[test]
    fn marker_text_for_agents_names_the_marker_prefix() {
        use crate::marker_grammar::PREFIX;
        let read = find("read_document").unwrap().description;
        assert!(read.contains(&format!("<!--{PREFIX}:...--> comment markers, image links")), "{read}");
    }

    #[test]
    fn insert_image_asks_only_for_web_addresses() {
        let t = find("insert_image").unwrap();
        assert_eq!(t.policy, Policy::Source);
        assert!(!allowed_tools().contains(&"mcp__amark__insert_image".to_string()), "decided per call, never blanket pre-allowed");
        assert!(validate(&t.schema, &args(json!({"source":"/tmp/a.png"}))).is_ok());
        assert!(validate(&t.schema, &args(json!({}))).is_err());
        assert!(!crate::mcp::policy::source_needs_approval("insert_image", &args(json!({"source":"/tmp/a.png"}))));
        assert!(!crate::mcp::policy::source_needs_approval("insert_image", &args(json!({"source":"pics/a.png"}))));
        assert!(crate::mcp::policy::source_needs_approval("insert_image", &args(json!({"source":"https://x.test/a.png"}))));
        assert!(crate::mcp::policy::source_needs_approval("mcp__amark__insert_image", &args(json!({"source":" HTTP://x.test/a.png"}))));
        assert!(!crate::mcp::policy::source_needs_approval("insert_text", &args(json!({"source":"https://x"}))));
    }

    #[test]
    fn source_tools() {
        let a = allowed_tools();
        for t in ["capture_source", "get_source", "list_sources", "check_sources", "add_citation"] {
            assert!(a.contains(&format!("mcp__amark__{t}")), "{t} is pre-allowed; reading a site is asked for on the server");
        }
        assert!(matches!(find("add_citation").unwrap().route, Route::Bridge { .. }), "the editor inserts the footnote");
        for t in ["capture_source", "get_source", "list_sources", "check_sources"] {
            assert_eq!(find(t).unwrap().route, Route::Sources, "{t}");
        }
        let c = find("add_citation").unwrap();
        assert!(validate(&c.schema, &args(json!({"path":"a.md","source_id":"src_0000000000000000","quote":"q","after_text":"x"}))).is_ok());
        assert!(validate(&c.schema, &args(json!({"path":"a.md","quote":"q"}))).unwrap_err().contains("source_id"));
        let p = find("propose_edit").unwrap();
        assert!(validate(&p.schema, &args(json!({"path":"a.md","reason":"r","content":"c","citations":[{"source_id":"s","quote":"q"}]}))).is_ok());
        assert!(validate(&p.schema, &args(json!({"path":"a.md","reason":"r","citations":"s"}))).unwrap_err().contains("type array"));
        assert!(find("capture_source").unwrap().description.contains("exactly"));
    }

    #[test]
    fn git_tools_policies() {
        let a = allowed_tools();
        for t in ["git_status", "git_log", "git_show", "git_blame"] {
            assert!(a.contains(&format!("mcp__amark__{t}")), "{t} is read-only and pre-allowed");
        }
        assert!(!a.contains(&"mcp__amark__git_commit".to_string()), "committing asks");
        assert_eq!(find("git_commit").unwrap().policy, Policy::Ask);
        assert!(!a.contains(&"mcp__amark__set_baseline_to_git_ref".to_string()), "moving the baseline asks");
        assert_eq!(find("set_baseline_to_git_ref").unwrap().policy, Policy::Ask);
    }

    #[test]
    fn allowed_tools_policy() {
        let a = allowed_tools();
        assert!(a.contains(&"Read".to_string()));
        assert!(a.contains(&"mcp__amark__read_document".to_string()));
        assert!(a.contains(&"mcp__amark__browser_screenshot".to_string()));
        assert!(!a.contains(&"mcp__amark__approve".to_string()));
        assert!(!a.contains(&"mcp__amark__browser_evaluate".to_string()), "evaluate must ask");
        assert!(!a.contains(&"mcp__amark__browser_navigate".to_string()), "navigation goes through the policy");
        assert!(!a.contains(&"mcp__amark__browser_open".to_string()), "navigation goes through the policy");
        assert!(!a.iter().any(|t| t == "Bash" || t == "Write" || t == "Edit"));
    }

    #[test]
    fn validate_required_types_enums() {
        let t = find("edit_document").unwrap();
        assert!(validate(&t.schema, &args(json!({"old_string":"a","new_string":"b"}))).is_ok());
        assert!(validate(&t.schema, &args(json!({"old_string":1}))).unwrap_err().contains("type string"));
        assert!(validate(&t.schema, &args(json!({"bogus":1}))).unwrap_err().contains("unknown argument 'bogus'"));
        let o = find("open_document").unwrap();
        assert!(validate(&o.schema, &args(json!({}))).unwrap_err().contains("path"));
        assert!(validate(&o.schema, &args(json!({"path":"a.md","line":2.0}))).is_ok());
        assert!(validate(&o.schema, &args(json!({"path":"a.md","line":2.5}))).is_err());
        assert!(validate(&o.schema, &args(json!({"path":"a.md","view":"wide"}))).unwrap_err().contains("one of"));
        let v = find("set_view_mode").unwrap();
        assert!(validate(&v.schema, &args(json!({"mode":"toggle"}))).is_ok());
    }

    #[test]
    fn validate_nested_panel_objects() {
        let t = find("set_panels").unwrap();
        assert!(validate(&t.schema, &args(json!({"browser":{"visible":true,"width":400}}))).is_ok());
        assert!(validate(&t.schema, &args(json!({"browser":{"visible":"yes"}}))).unwrap_err().contains("browser"));
        assert!(validate(&t.schema, &args(json!({"browser":{"colour":1}}))).is_err());
    }

    #[test]
    fn approve_accepts_extra_keys() {
        let t = find("approve").unwrap();
        assert!(validate(&t.schema, &args(json!({"tool_name":"Bash","input":{"command":"ls"},"tool_use_id":"x","future":1}))).is_ok());
        assert!(validate(&t.schema, &args(json!({"input":{}}))).is_err());
    }

    #[test]
    fn browser_mapping() {
        let m = |t: &str, v: Value| browser_op_json(t, &args(v));
        assert_eq!(m("browser_navigate", json!({"url":"https://a.b"})).unwrap(), json!({"op":"navigate","url":"https://a.b"}));
        assert_eq!(m("browser_navigate", json!({"action":"back"})).unwrap(), json!({"op":"back"}));
        assert!(m("browser_navigate", json!({})).is_err());
        assert!(m("browser_navigate", json!({"url":"x","action":"back"})).is_err());
        assert_eq!(m("browser_click", json!({"ref":"a1-e2"})).unwrap(), json!({"op":"click","ref":"a1-e2"}));
        assert_eq!(m("browser_get_state", json!({})).unwrap(), json!({"op":"get_state"}));
        assert_eq!(m("browser_open", json!({"url":"a.test","new_tab":true})).unwrap()["new_tab"], json!(true));
        for t in tools().iter().filter(|t| t.route == Route::Browser) {
            assert_eq!(t.schema["properties"]["tab"]["type"], "integer", "{}", t.name);
            assert!(!t.schema["required"].as_array().unwrap().contains(&json!("tab")), "{}", t.name);
        }
        assert!(find("read_document").unwrap().schema["properties"].get("tab").is_none());
        assert_eq!(m("browser_wait_for", json!({"text":"x","timeout_ms":5})).unwrap()["op"], "wait_for");
        assert!(m("nope", json!({})).is_err());
    }

    #[test]
    fn every_browser_tool_maps_to_a_parseable_op() {
        use crate::browser::automation::BrowserOp;
        let sample = |name: &str| -> Value {
            match name {
                "browser_navigate" => json!({"url":"https://x.y"}),
                "browser_click" | "browser_hover" => json!({"ref":"a1-e1"}),
                "browser_type" => json!({"ref":"a1-e1","text":"t"}),
                "browser_press" => json!({"key":"Enter"}),
                "browser_select" => json!({"ref":"a1-e1","value":"v"}),
                "browser_evaluate" => json!({"expression":"1"}),
                _ => json!({}),
            }
        };
        for t in tools().iter().filter(|t| t.route == Route::Browser) {
            let a = args(sample(t.name));
            validate(&t.schema, &a).unwrap_or_else(|e| panic!("{}: {e}", t.name));
            let j = browser_op_json(t.name, &a).unwrap();
            serde_json::from_value::<BrowserOp>(j.clone()).unwrap_or_else(|e| panic!("{} -> {j}: {e}", t.name));
        }
    }

    #[test]
    fn result_formatting() {
        assert_eq!(format_result("read_document", &json!("hello")), vec![Out::Text("hello".into())]);
        assert_eq!(format_result("x", &Value::Null), vec![Out::Text("ok".into())]);
        let shot = format_result("browser_screenshot", &json!({"png_base64":"AAA","width":2,"height":3}));
        assert_eq!(shot[0], Out::Image { data: "AAA".into(), mime: "image/png".into() });
        let snap = format_result("browser_snapshot", &json!({"url":"u","title":"t","tree":"- link [ref=a1-e1]","text":"hi","omitted":[]}));
        match &snap[0] {
            Out::Text(t) => assert!(t.contains("URL: u") && t.contains("[ref=a1-e1]") && t.contains("Visible text:")),
            _ => panic!(),
        }
        match &format_result("get_ui_state", &json!({"a":1}))[0] {
            Out::Text(t) => assert!(t.contains("\"a\": 1")),
            _ => panic!(),
        }
    }
}
