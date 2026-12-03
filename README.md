# AMark

[![CI](https://github.com/atseland/AMark/actions/workflows/ci.yml/badge.svg)](https://github.com/atseland/AMark/actions/workflows/ci.yml)

A Markdown editor for macOS that shows what changed in a document and who changed it, and lets you
decide what an agent may write.

## Why

Agents increasingly write the documents that steer agents: `CLAUDE.md`, specs, plans, notes. A
mistake in one of them, or an instruction planted by a web page, stays there and affects every later
run. A person needs to see what changed and by whom, and to have the last word. AMark is built
around that: the files stay plain Markdown, every change is attributed and reviewable, and the files
that matter most can only be changed with your approval.

![Demo of AMark](docs/media/demo.gif)

**Review.** In a review every pending change is tagged in the text as yours, the agent's or made
outside AMark. Its card stands in the margin beside the line, with the agent's reason if it gave one,
and the bar above the document counts what is left to decide.

![A document with tagged changes, the review bar and change cards in the margin](docs/media/review.png)

**Comments.** Threads anchored to text, shown in the margin and stored in the file itself.

![A document with comment threads in the margin](docs/media/comments.png)

**Consent.** The agent drives the browser in the side pane; an action that needs you waits on a card
under the page that names its target, which is also outlined in the page.

![A web page in the side pane with its target outlined and an approval card under it](docs/media/consent.png)

**Sources.** A claim taken from the web carries a footnote with an exact quote, checked against the
captured page.

![A document with one verified and one missing citation beside the captured page with the quote marked](docs/media/sources.png)

The demo and the screenshots are of the real app with made-up sample content. In them a scripted
stand-in plays the agent, so that no model or account was involved. The demo's captions were added
after recording.

## Features

**Writing**
- Formatted (WYSIWYG) and Source views of the same file. Blocks you did not edit keep their exact
  original text.
- Tabs, drafts, file tree, find and replace, folder search, outline, heading links, front matter,
  images, Mermaid and KaTeX, focus and typewriter modes, light and dark themes.
- One window: files, search, outline and versions on the left; the document; a margin for review and
  comments; one side pane for Chat, Web and Sources. In a narrow window the tree closes and the
  margin shrinks to a strip of markers before the text is squeezed.
- Export to `.docx` and HTML (needs pandoc) and PDF (needs pandoc and typst).

**Review and history**
- Changes against a baseline, each attributed to *You*, *Agent* or *Outside AMark* by a tag and an
  underline style; accept or reject one at a time, a block at a time or all at once, with Undo.
- You can ask the agent about a single change from its card. Files with something left to decide are
  listed under *To review*.
- Writes by other programs are merged with what you have typed; a conflict keeps your text until you
  choose.
- Saved versions, restore, git history and blame, commit of the current file.
- Comments and replies kept in the file as HTML comments (`<!--amark: ...-->`).

**Agents**
- A chat that runs your own coding agent: **Claude Code**, **Codex** or **Gemini CLI**
  (experimental). It is one line under the document, or the whole conversation in the side pane.
  Whichever agent you choose, the chat, the approval cards, the tools and the rules are the same.
  The agent can work with documents, comments, review, versions, git and the browser through a local
  MCP server.
- Reading, read-only commands inside the open folder, web searches and visible edits to documents
  you are working with run without a question. Other shell commands, other file writes, clicks
  and typing in web pages and accepting changes ask first. A request waits in one place, next to the
  page it is about or at the top of the margin.
- Per-file edit modes (`direct`, `audit`, `propose`, `comment`), proposals you approve by clicking,
  and a Claude Code hook and git pre-commit check for agents working outside AMark.

**Web and sources**
- A built-in browser (native `WKWebView`) in the side pane, with tabs, find in page, downloads and
  sign-in prompts.
- Captured pages and citation footnotes with a deterministic quote check (no model involved) and
  re-checks that notice when a page changes. The Sources list shows each citation as verified,
  missing, changed or gone.

## Install

Download the `.dmg` from the repository's [Releases](../../releases) page and drag AMark to
Applications. The release build is for Apple Silicon, signed with a Developer ID and notarised by
Apple, so it opens like any other downloaded app.

Requirements:
- macOS 12 or later.
- For the agent features, at least one of these, installed locally and signed in with your own
  account:
  - [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude auth login`),
  - [Codex CLI](https://developers.openai.com/codex) (`codex login`; tested with 0.172),
  - [Gemini CLI](https://geminicli.com) (run `gemini` once to sign in, or set `GEMINI_API_KEY`;
    tested with 0.72; experimental).

  AMark ships no model and no API key and never handles your credentials; the chat runs on your
  machine under your own login. If AMark cannot find a binary, set its path in **Settings > Tools**.
  Everything else works without them.
- Optional: `brew install pandoc typst` for export, and `git` for the git features.

## Build from source

You need [Rust](https://rustup.rs) (stable), the Xcode Command Line Tools, Node.js (22.22.2+ or
24.15+) and [pnpm](https://pnpm.io).

```sh
pnpm install
pnpm tauri dev       # run in development
pnpm tauri build     # release build
```

The build produces `src-tauri/target/release/bundle/macos/AMark.app` (including the command line
tool, `Contents/MacOS/amark-cli`) and a `.dmg` in `bundle/dmg/`.

Checks:

```sh
pnpm typecheck       # tsc --noEmit
pnpm lint            # eslint
pnpm test            # vitest
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

Export tests skip pandoc and typst when they are missing; `AMARK_PANDOC=/path/to/pandoc` and
`AMARK_TYPST=/path/to/typst` point them at specific binaries.

## Using AMark with Claude Code

Install the `amark` command from **Settings > Tools > Install `amark` command** (a symlink in
`/usr/local/bin` or `~/.local/bin`). The hook and the commit check below call it, so it must be on
your `PATH`.

### Edit modes

Rules live in `.amark/policy.toml` in your project; keys are paths or globs. The **Agent** menu at
the right of the formatting bar (also **Review > Agent Mode**) changes a file's mode.

```toml
"CLAUDE.md"    = "propose"
"docs/spec.md" = "audit"
"drafts/**"    = "direct"
```

| Mode | The agent may | You review |
| --- | --- | --- |
| `direct` (default) | write | afterwards, in the review margin |
| `audit` | write and commit | the commits since you last reviewed, commit by commit |
| `propose` | only propose (`propose_edit`, `amark propose`) | a proposal with a reason; **Accept** writes the file |
| `comment` | only add comments and replies | the comments |

An exact path beats a glob, and the longest matching glob wins. Front matter
(`amark: { agent: propose }`) can only make a file stricter. `audit` without git behaves as
`direct`.

Pending proposals are kept in AMark's own data, outside the repository, so a `propose` file holds
only approved text; if something else writes to it anyway, AMark says so and offers **Approve** or
**Revert to approved**. Approving takes a click in the AMark window: no hook and no agent tool can do
it. What you type and save in AMark counts as approved, as does what `amark init` writes.

### Protect a project

```sh
cd your-project
amark init              # run it yourself, in a terminal; it asks before changing anything
```

`amark init` creates or tightens `.amark/policy.toml` (`propose` for `CLAUDE.md`, `AGENTS.md`, the
policy file and Claude Code's project settings files), adds a `PreToolUse` hook
(`amark hook pre-tool`) to `.claude/settings.json`, installs a git pre-commit hook that runs
`amark check --staged` (an existing hook is never overwritten) and puts a short rule block into
`CLAUDE.md` / `AGENTS.md`. It never loosens an existing rule.

- **The hook** denies Claude Code's file-editing tools on `propose` and `comment` files, and shell
  commands that would write them or get around the check (`git commit --no-verify`, changing git
  hooks, writing into AMark's data). Reading and ordinary commits pass.
- **`amark check [--staged]`** exits 1 when a protected file differs from its approved text (in
  `comment` mode, anything beyond AMark's comments counts). It works with AMark closed. The
  installed pre-commit hook skips the check, with a message, if `amark` is not on the `PATH`.

Both stop an agent that makes a mistake or forgets the rules. They are heuristics on your own
machine, **not** a barrier against an agent that sets out to get around them.

### Command line and MCP

```sh
amark open notes.md:42                 # open a document, starting AMark if needed
amark review notes.md --json           # pending changes and comments
amark diff notes.md --from v3          # compare a saved version with the current text
amark propose CLAUDE.md --reason "why" --from new.md
amark decisions                        # accepted and rejected proposals, with reasons
amark sources notes.md --check         # re-check a document's citations
amark --help                           # everything else (versions, show, cp, mv, readme ...)
```

Agents outside AMark can use the same functions over MCP: `claude mcp add amark -- amark mcp`.
(For Codex, give the entry another name than `amark`, e.g. `amark-cli`: AMark's own chats use that
name for their connection.)

## Security model

AMark assumes that web pages are hostile and that an agent which has read one may be too.

- Only the app's own webview can call into the native side. Browser tabs get no IPC.
- The local MCP and command line servers listen on `127.0.0.1` only, require tokens and refuse
  requests from web pages (`Origin` and `Host` checks).
- Approvals are enforced in the server, and a card is bound to what it showed: if the page element
  changes before the click, the call is declined.
- Browser tabs share your sign-ins, so the agent may read a page only on a site you allowed for
  that chat. AMark's own data (approvals, captured pages, tokens) is closed to its file tools.
- AMark's git features stay off in a repository until you enable them there; remote images load
  only from hosts you allow.

Not defended against: another process running as you, a shell command you approve, git
configuration in a repository you chose to trust, or the `trusted` browser setting, which turns the
navigation and page-read questions off. Claude Code can also read your other files, as it does
outside AMark; Codex and Gemini run in a sandbox where AMark's data and the other agents' sign-ins
are closed.
The full threat model is in [docs/SECURITY.md](docs/SECURITY.md).

## Architecture

Tauri 2 (Rust) with a React 19 and TypeScript frontend, Milkdown and CodeMirror for the two views,
SQLite for local state. See [ARCHITECTURE.md](ARCHITECTURE.md).

## Status and limitations

AMark is a working personal project, version 0.2.0. Current state is in
[docs/STATUS.md](docs/STATUS.md), the milestone log in [docs/DEVLOG.md](docs/DEVLOG.md).

- macOS only (Apple Silicon builds). No auto-update, no crash reporting.
- One window and one editor pane. English interface only. No drawing (whiteboard) blocks.
- Browser: no developer tools; pages never get camera, microphone, location or notifications;
  the agent's page snapshot does not include frames from other sites; popups open as tabs without
  `window.opener`, so some sign-in flows fail.
- The agent's clicks and keys are real events when the tab is visible and unobstructed, and are
  otherwise emulated (`isTrusted=false`); the tool result says which.
- Source capture reads a page's main document only: no frames, shadow trees, PDFs or canvases.
- A chat keeps the folder it was started in. Permissions given with "Always" are forgotten when
  AMark quits.
- In the Formatted view, review highlights can in rare cases sit a few characters off; the margin
  cards and the Source view are exact.
- A new comment that would partly overlap another is trimmed to nest inside it.
- Export: PDF needs typst; raw HTML is kept (sanitised) in HTML export and dropped from `.docx` and
  PDF.

## How it was built

AMark was designed and directed by the author and implemented with Claude Code agents, with separate
roles for implementation, hardening, review and security. The work was done test-first and reviewed
before it was merged. The public history is squashed into a few commits at publishing; the
milestone-by-milestone record of what was built, how it was verified, what independent review found
and how it was fixed is in [docs/DEVLOG.md](docs/DEVLOG.md). Commits carry `Co-Authored-By` trailers.

## License

MIT, see [LICENSE](LICENSE).
