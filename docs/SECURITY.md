# AMark security

Threat model, the trust boundaries and what protects each, and the findings of the M6 security
audit with their fixes and tests. Earlier security fixes are described where they were made in
`docs/DEVLOG.md` (review fixes M1/M2, M3, M4, M5 and the M6 S3 browser section); this file is the
one place that says what AMark defends against and what it does not.

## Threat model

### What is protected

| Asset | Why it matters |
| --- | --- |
| The user's files and repositories | Documents, source code, shell and tool configuration. A write to the wrong file (`~/.zshrc`, a git hook, Claude Code's settings) is code execution later. |
| Sessions in the browser panel | Its tabs share one cookie store: a tab can be the user's mail, bank or work account. |
| The user's `claude` login | AMark runs the user's own CLI; whoever steers that process spends the user's account and acts with the user's tools. |
| Captured pages (M5c) | The text and a screenshot of a page as the browser showed it, which can be a signed-in page: mail, bank, work. |
| The approval state | Which text of a `propose` file the user approved, which repositories they trusted, what they allowed an agent to do. An attacker who can forge an approval needs nothing else. |
| What leaves the machine | Document text, file contents and page contents must not be sent out without the user having chosen it. |

### Who attacks

| Attacker | What they control | What they must not get |
| --- | --- | --- |
| **A web page** in the browser panel (any site the user or the agent opens, and everything it embeds) | Its own scripts, its navigation, the text the agent reads from it | The app's IPC, the local HTTP servers, local files, other tabs, the user's `claude` |
| **A document or repository** the user opens (a Markdown file from someone else, a cloned or unpacked project) | Markdown, raw HTML, links, images, Mermaid / KaTeX source, front matter, `.amark/policy.toml`, git configuration and attributes if the `.git` folder came along | Script execution in the app's webview, files outside the folder, network requests the user did not allow, programs started from git config |
| **A prompt-injected agent** (the in-app chat after reading a hostile page or document, or another agent using `amark` / `amark mcp`) | Every MCP tool call the agent can make, with any arguments | Actions the user did not approve: writing outside the documents, reading signed-in pages, sending data out, approving its own work |
| **Another local process or user** | Requests to 127.0.0.1, files in shared folders (`/tmp`), environment of a process it starts | The servers' tokens, the app's data, a way to run code inside AMark |
| **A malicious git config / hook / filter** | Whatever `.git/config`, `.gitattributes` and hooks say | Running before the user trusted the repository |

### What AMark does not defend against

- A process that already runs as the user. It can read the token files, the database and the
  approval store (all owner-only, but the same owner). The M5 hooks stop agents that make mistakes,
  not one that deliberately edits AMark's data (documented in `docs/PLAN.md`, M5).
- An agent the user has given a shell. An approved `Bash` call can do anything the user can.
- A repository the user has trusted: its clean / smudge filters, `gpg.program` and included config
  run when git needs them, as in any git client (`docs/DEVLOG.md`, review fixes M4).
- `agent_browser_autonomy = "trusted"`: the user has switched the navigation and page-read
  questions off.
- WebKit itself, pandoc and typst as programs, and the `claude` CLI.

## Trust boundaries

**The app's own webview** (`main`) is the only place with IPC. Nothing a document, a chat message
or a web page says may run as script there.
- CSP (`tauri.conf.json`): `default-src 'self'; script-src 'self'` (no inline script, no `eval`),
  `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, images only `self`, `data:`,
  `blob:`, `amark-img:` and `amark-source:`; no remote origin anywhere. With `default-src 'self'` a document
  cannot frame a web page either.
- Rendering: Markdown goes through Milkdown (raw HTML is shown as text, not parsed into the page);
  code-block previews (Mermaid) are sanitised by DOMPurify inside Milkdown and Mermaid runs with
  `securityLevel: "strict"` and no HTML labels; KaTeX runs with its default `trust: false`; chat
  Markdown is `react-markdown` without raw HTML, never loads a remote image and opens links in the
  default browser. No code in `src/` assigns `innerHTML`.
- The webview may load only the app's page (`window::main_may_load`, navigation and new-window
  policy), and commands answer only the webview labelled `main` (`browser::app_webview_only`).
- Capabilities (`capabilities/default.json`) are scoped to the `main` webview: browser tabs are
  child webviews of the same window and get none.

**Browser tabs** are remote pages in their own `WKWebView`s. They get no IPC (Tauri refuses remote
origins, and the label check above does not depend on that), cannot navigate to the app's schemes
(`browser::is_app_url`), and the `amark-img://` (since M6) and `amark-source://` (M5c) schemes
answer only the `main` webview.
Popups only from a click, downloads quarantined and never opened, permissions denied, HTTP
sign-in typed by the user only (M6 S3).
A load that fails (M7 U6) is shown by the app, as text, over a hidden view that still holds the
page it held before: the failed address is kept apart from the tab's address, so the read grant,
the approval cards and every tool result keep asking about the page that is really there; the
failed address reaches the agent only as an event redacted like any other (readers of *its* site).
⌘T and ⌘W pressed in a page are taken by the app's event monitor (`keymap.json` names the keys);
the page does not see them. The outline that marks the element the agent uses is a Web Animation:
no node, attribute or layout of the page changes, and the page gets no way to the app through it.

**Captured sources** (M5c) hold what pages showed, signed-in pages included. The source viewer
draws a capture from its text, as text, and its screenshot; the page's HTML is never rendered.
`amark-source://localhost/<id>/shot.png` (`source_scheme.rs`) is answered only for the `main`
webview (403 otherwise); the path must be exactly that, with an id of `src_` and 16 lowercase hex
digits, read from `<app data>/sources/<id>/shot.png`; a symlink as folder or file, anything that
is not a regular PNG file of at most 50 MB, and every other path are a 404. The CSP allows the
scheme in `img-src` only. "Open live page" loads only `http`, `https` and `file` addresses, as a
navigation the user clicked. Tests: `source_scheme::tests`, `lib/csp.test.ts`,
`sources/textFragment.test.ts`, `sources/SourceViewer.test.tsx`; real app: `docs/DEVLOG.md`, M5c C3.

**The MCP server and the CLI endpoint** listen on 127.0.0.1 with random ports. Every `claude`
process has its own random token that maps to its chat session on the server; the CLI endpoint has
a separate token in `endpoint.json` (0600, written through an exclusive temp file). Since M6 both
refuse any request that carries an `Origin` header or a `Host` other than the loopback address
with their own port, before the token is looked at. The approval policy is enforced on the server
(`mcp::authorize`), never by the client.

**The agent.** Tools are `ReadOnly` / `Auto` (pre-approved), `Ask` (an approval card for the exact
call), `Nav` (navigation policy) or `Source`. What the pre-approved ones can reach is bounded:
- *AMark's own data*: never read or written through any of them (below).
- *Documents*: Markdown and text documents in the open folder or in tabs the user opened, never
  tool or agent configuration folders (`bridge/scope.ts`). Protected files follow the M5 policy.
- *Pages*: only sites the user allowed for the chat (below).
- *The network*: navigation asks for a new site or a long URL; remote images need the host
  approved per document; chat never loads a remote image; export and git commit ask; git has no
  network commands.

**Git** runs through one hardened runner behind a trust gate (`git/mod.rs`); the guard's few
queries that run before trust (`guard/gitq.rs`) are hardened the same way since M6.

**Export** hands pandoc a staging folder and nothing else; the Lua filter enforces that on
pandoc's own parse of the document (since M6), the HTML result is sanitised with ammonia, typst
runs with `--root <staging>`.

**Remote images** are fetched in Rust (`images/remote.rs`): approved host, every resolved address
public, connection pinned to the checked address, redirects rechecked, size and time limits,
content sniffed.

## Design decision: which pages the agent may read

M6 S3 let the read-only browser tools (`browser_snapshot`, `browser_screenshot`,
`browser_get_state`) read every tab without approval. The tabs share the user's cookies, so a
prompt-injected agent could read a signed-in page in another tab and carry it out through a
navigation.

Considered: a grant **per tab** ("the agent may read the tabs it opened"). Rejected, because a
tab does not stay on the site it was opened for: a hostile page can send its own tab to
`mail.example.com` (the user is signed in there in every tab), and the agent may open any site
the user typed into the address bar without a question. A per-tab rule would look safe and not be.

Chosen: a grant **per site (origin) and per chat**.
- The agent may read a page when its site was allowed for the chat: by an approval card for the
  agent's own request to open that site, or by the card shown when it first asks to read a page of
  it ("Let the agent read https://…?", with the tab's title and address; *Allow* = until the agent
  finishes its turn / *Always in this chat* / *Deny*). An approved navigation that only lands on the site's other name
  (`http` → `https`, with or without `www.`) counts; any other redirect target is a new site.
- This applies to `browser_snapshot`, `browser_screenshot`, `browser_wait_for`, `browser_hover`
  and `browser_scroll`. The other page tools ask for the exact call anyway, on a card that names
  the tab.
- The check runs before the tool and again after it (a page can move while the tool runs); a
  result from a site that is not allowed is withheld.
- **The page is the document in the view, not the address bar** (M7 review, A1). While a navigation
  has started and not committed, WebKit already reports the address the tab is going to, and
  still the old document's title; the pixels and the DOM are the old page's. AMark therefore
  keeps two things per tab (`browser/tabs.rs`): the address bar (`nav.url`, what the user sees)
  and the address of the committed document (`doc`, set when the view commits a document and
  from the address whenever nothing is loading). Every decision about what the agent may read or
  act on (`browser::tab_page`: the read check, its re-check, the tab and site of an approval, the
  site an event or a download is reported under, the private-page check) uses the committed
  document. A title is reported with an address only when both are of the same site, so
  `browser_get_state` cannot pair the old page's title with the new address.
- **A screenshot is of one document.** `browser_screenshot` and a capture's picture wait for a
  load to end (up to 10 s), are not taken while the view has only just committed a document and
  is still loading (it may still paint the page before it), and are thrown away when the view
  committed another document while the picture was taken. The result carries the committed
  document's address, and that is what the re-check judges.
- Tool results show only the site of pages the agent may not read (no path, no query, no title).
  The same holds for what a result says *happened*: an event (a popup, a download, a refusal, a
  sign-in) is reported only by an operation in the tab it happened in or in a tab that operation
  opened, a popup's address is given in full only when its own site may be read, and the file
  name, path and source host of a download only when the site of the tab that started it may be
  read (review fixes, findings 14 and 15).
- A site the user opened themselves is *not* thereby readable. Sites are remembered per chat and
  forgotten with it.
- `agent_browser_autonomy = "trusted"` turns the question off (Settings says so).

Cost: one more card the first time the agent reads a page the user opened ("summarise this page"),
and one per site a click leads to. Not covered: a cross-origin frame inside an allowed page shows
in a screenshot (most sign-in pages forbid framing).

## Design decision: what an approval card may give (M7 U3)

What a card says and what an answer gives are both settled on the server (`agent/cards.rs`,
`agent/approvals.rs`); the chat panel only words it.

- **The target in words.** A click, typing, a choice or a key press is described by asking the
  page for the element behind the ref, or for the element that has the focus
  (`agent.js::identify`, in the isolated world; it changes nothing and a stale ref is refused as
  the action would refuse it). What the card says, and how the call is held to it, is under
  *Binding rules* below.
- **Risk tiers.** Elevated: any tool that takes a command line (`Bash`; the one exception is
  under *Shell tier rules* below), `browser_evaluate`,
  Claude's `Write` / `Edit` of a file outside the chat's folder (judged by the file, dangling links
  included; with no folder open, every write), writes into `.git`, `.claude` or `.amark` (under
  any spelling, see *Protected names* below) or AMark's own data, `git_commit`, an image downloaded from the web, and an export whose
  destination is not known to be inside the folder. An elevated card offers no "Always", the
  server counts a "session" answer for it as one call, and no earlier permission covers such a call.
- **"Allow"** runs the one call. On a site read, and on a navigation (letting the agent open a site
  is letting it read it; the card's headline says "Open and read …" and names the site in the
  grant), it also lets the chat read that site **until the agent finishes its
  turn**: the permission ends on the result, a stop, a process exit and before the next message,
  and an answer given when no turn is running records none. Before M7 an approved navigation gave
  the read for the rest of the chat.
- **"Always in this chat: …"** records what the words on the button say, no less and no more
  (M7 re-audit, N3-01): reading one site, or an action on an element of a page as the card names
  it (see *Binding rules*). It is not offered where the scope would be one exact call (a file
  write, an export, a fetch, accepting a change) and never for an elevated call. On a navigation
  card it gives the site read only; the navigation is that one call. The button says how long it
  lasts (until withdrawn, the chat is deleted or AMark quits).
- **"Allow … until the agent finishes"** is a button of its own on two kinds of card: a read-only
  command (see *Shell tier rules*) and a change to a file inside the chat's folder that is not of
  elevated risk. It lets later calls of the same kind in the same folder run until the turn ends
  (result, stop, process exit, next message); each such call is judged again when it comes, so a
  write that leaves the folder, touches `.git` / `.claude` / `.amark` or is refused by the edit
  policy still asks or is refused. It is not offered when no turn is running.
- **An answer and its permission are one step** (M7 review, A5). The answer is handed to the
  waiting call first and the permission is published only when that worked, under the lock on the
  permissions; a call that goes away after the answer was delivered but before it read it takes
  the permission back (`Approvals::respond`, `received`, `abandon`). The same words for the same
  length of time are one permission, listed once.
- **A file change is shown as what changes**, line endings included (M7 review, A10): lines are
  compared without what ends them, and a change that is only in line endings (CRLF against LF, a
  last line with or without a line break) is said in a sentence, since a list of lines cannot
  show it. Before, such a write read "No lines change".
- **Permissions are listed** in the chat header and can be withdrawn there or on the row of a call
  they let run; they are kept in memory only, and answered cards say when theirs has ended. A
  site's other name (`http` → `https`, `www.`) joins the permission it came from and goes with it.

### Binding rules (M7 review A2, A3; re-audit N3-01, N3-03, N3-13)

What a card shows about a page is what the call is held to, by three checks that do not depend
on each other:

1. **A ref means one description for life.** `agent.js` gives an element a ref together with a
   fingerprint: tag, role, accessible name, a hash of its text, where it leads when it is (in) a
   link, and the kind of input. The fingerprint of a ref never changes. An element that no longer
   matches (renamed, another link target, another page in the same document) gets a *new* ref from
   the next snapshot and the old ref is stale; before M7 the snapshot re-described the old ref, so
   an approval for "Show details" could come to mean "Delete my account". Refs carry a random
   number per document, so a ref of another document is unknown.
2. **The approval carries what the card said.** When a card is made (and when an earlier
   permission is applied) the page is asked for the element: document, ref, role, kind of input,
   name, shown text and link address. That travels with the approval (`approvals::Bound` in
   `Target`), and `mcp::dispatch` asks the page again right before the call runs: another
   document, another element or another description declines the call with a message that says
   which. A card that could not describe the element (the ref was stale, the page did not
   answer) binds nothing; such a card has no filled button and no "Always", and the call still
   meets check 1.
3. **A key press goes to the element that had the keyboard.** `browser_press` is asked about
   with the focused element named on the card (or "nothing has the focus"), and the approval is
   bound to it as in 2. The key is sent only while that element, under that description, still
   has the focus: checked by `dispatch`, and again in the page at the moment the key goes out
   (`preparePress` / `press` with `focus`). When AMark cannot see what has the focus, no card is
   shown and the call is refused. That includes a focus inside an embedded frame or plug-in
   whose document the page cannot read (a frame from another site; review F4): which control in
   there has the keyboard cannot be known and can change unseen, so the frame is never named as
   the target and no key is sent, real or emulated, bound or not (`agent.js::focused`). The
   Return of `browser_type … submit` goes to the field that was typed into or is not sent. The
   agent cannot set `focus` itself.
4. **A choice is one option of the menu** (review F4). `browser_select` takes words (a value, a
   label or part of one). When the card is made the page is asked which option they lead to
   (`identify` with `value`); the card shows that option's label, and its value when that says
   something else, and the approval carries both (`Bound::option`). `dispatch` asks again
   (other words-to-option result: declined) and hands the option to the page, which chooses the
   option with exactly that value and label wherever it now stands, or nothing (stale) — the
   words are not looked up again when the call runs. No option, no card: the call is refused.
   The agent cannot set `option` itself (`mcp::bind_op`).

**What a card says about an element** is text the page chose, shown as one line without
bidirectional or invisible characters: the accessible name, the text the element shows when that
is something else ("the button “Show details” (shown on the page as “Delete my account”)"), and
for a link the host it leads to, with a line when that is another site or the address carries a
long path or query (then the address is shown in full). While the card waits the element is
outlined in the page (an animation; the page is not scrolled or focused for it).

**What "Always" stores for a click, typing, a choice or a key press** is those words: what is
done (the text typed and whether Enter follows, the option chosen by its exact value and label
and not the words that led to it, the key), the element's role,
kind of input, name, shown text and (a link) host, the tab and the site. The ref is not part of
it, so the permission survives a reload of the page as its words promise, and it covers any
element of that description on that site in that tab. It is offered only for an element with a
name; for a key press only when a named element has the focus. A call that an earlier permission
covers is still bound and checked as in 2 and 3.

Not covered: a page can still name a control misleadingly in *both* its name and its text; a
form's destination is not shown; between the last check in the page and a real key or click
reaching WebKit the page can still move (the window is one event-loop turn; a real click that
lands elsewhere is reported, as before).

### Protected names (review F4)

`.git`, `.claude` and `.amark` (and, in the hook guard, `hooks`, `config`, `settings.json`,
`settings.local.json`, the managed settings folders and AMark's data folder) are compared as a
disk that ignores letter case and Unicode form compares names: decomposed, case folded, without
the characters HFS+ skips (`fsutil::folded_name`, `same_name`; `bridge/scope.ts::foldedName` for
the document tools). `.Claude/settings.json` is `.claude/settings.json` on the APFS a Mac is
formatted with, so a turn-long write permission never covers it and the hook guard refuses it.
The comparison is the same on a disk that tells the spellings apart; there it costs a card.
One helper, used by `agent/cards.rs::warning` and `guard/hook.rs::classify` /
`is_claude_settings`.

Not covered: the edit policy's own patterns (`policy/core.rs`, `CLAUDE.md`, `AGENTS.md`, keys
of `.amark/policy.toml`) are matched by letter case. A protected file that exists is found
under its real spelling (the path is resolved first); a protected name that does not exist yet
can be created under another case (`claude.md`).

### Shell tier rules (M7 re-audit N3-02; review F4)

Every tool that takes a command line is of elevated risk (warning, no filled button, nothing
remembered, each call asks), with one exception that `agent/shell.rs` decides from the text of
the command alone. A `Bash` call is of normal risk, and can be allowed **until the agent
finishes its turn** ("Allow read-only commands until the agent finishes"; never "Always"), only
when all of this holds:

- The call asks for nothing but to run the command in the foreground (no background run, no
  sandbox override, no unknown field).
- The line is **one simple command, parsed whole**. Any of `; | & $ \` > < ( ) * ? [ ] { } \ ! # ^`,
  a line break or another control character refuses it wherever it stands, also inside quotes
  (so no quoting rule has to be trusted). Quotes only group words. A word that starts with `~`
  or `=`, and a first word with `=` in it (an environment assignment), refuse it too.
- The command is, by bare name, one of `ls`, `pwd`, `wc`, `head`, `tail`, `file`, `stat`, or
  `git` followed directly by `status`, `log`, `diff`, `show`, `branch` or `rev-parse` (no option
  of git's own before it: no `-c`, `-C`, `--git-dir`, `--exec-path`, `-p`).
- Every option is on that command's list. The lists hold only options that read: nothing that
  names a program, a file to write or a file of names (`--output`, `--ext-diff`, `--textconv`,
  `--no-index`, `-c`, `--exec`, `tail -f`, `file -f/-m/-C/-z` are not on them); `git branch`
  takes no name; `wc`, `head`, `tail`, `file`, `stat` need a file (they would wait for input).
- **No option that makes a command go further than what it names** (review F4): only the
  arguments are checked against the folder, so nothing that walks into folders (`ls -R`) and
  nothing that looks through links (`ls -L` / `-H`, `file -L`, `stat -L`) is on a list, alone or
  in a cluster (`-lR`). A link below the folder that leads out of it is then listed as a link.
  `grep`, `find`, `tree`, `du` and `cat` are not in the tier at all; `wc` has no
  `--files0-from`.
- Every other argument, judged as a path whatever it is, is inside the chat's folder and outside
  AMark's private data: the file is asked, not the spelling (links are followed, also one that
  is the argument itself, on the way to it, or dangling), no `..`, and a folder must be open for
  the chat.
- For `git`: the chat's folder is the **top folder of a repository** (`shell::repository_top`:
  a `.git` git itself would take for one, read without running git; `GIT_DIR` /
  `GIT_WORK_TREE` not set), and the user trusted that repository in AMark. git runs programs a
  repository configures (`diff.external`, text conversion filters, `core.fsmonitor`), and its
  history and objects hold the whole repository: from a folder inside a trusted repository,
  `git log -p`, `git show` and `git diff` give the files beside it, so there every git command
  has the elevated card (review F4).

Everything else stays elevated, and its card lists what stands out in the command (a pipe into a
shell, substitution, more than one command, redirection, `sudo`, deleting, the network, changing
the repository) and the exact reason it is not treated as read-only. That list is a pointer for
the reader; it decides nothing.

Not covered: the check judges relative paths against the chat's folder; a shell whose working
directory an earlier command moved (a `cd` the user approved on an elevated card) is not seen.
The commands are found through the user's `PATH`. A link that is changed between the check and
the command's run is not seen. `ls` of a folder names what lies directly in it, AMark's own
data folder included when the chat's folder is right above it (the names, not the contents).
In a repository's top folder, `git status --ignored` and history name every file of that
repository, and a repository with `objects/info/alternates` reads objects stored elsewhere.

## Design decision: AMark's own data is closed to the agent's file tools

The document tools take any path and the reading ones run without a card. A captured page lies in a
file (`sources/<id>/text.txt`), so the per-site grant was worth nothing as long as `read_document`
could open it (M5c review, finding 1).

**Private** (`src-tauri/src/private_data.rs`): the app data folder (captures, approval store and
proposals, database with versions and chats, logs, `endpoint.json`), the per-run folders with the
MCP tokens in the temp directory (this run's and any marked `amark-<pid>`), the files named by
`AMARK_ENDPOINT_FILE` / `AMARK_MCP_INFO`, and the browser panel's cookies, storage and caches
(`~/Library/{WebKit,Caches,HTTPStorages}` under the bundle id and `amark`).

**The question is asked of the file, not the spelling:** symlinks are followed (dangling ones too),
`..` is judged both as the system walks it and as AMark tidies a path, folders are compared by
device and inode (another letter case or Unicode form, `/System/Volumes/Data/...`), `file://`
addresses are read both as addresses and as paths, `/dev` and `/.vol` count as private, and so does
anything that cannot be judged. A failed question refuses the call.

| Way in | What stops it |
| --- | --- |
| Any tool that reaches the UI bridge (documents, versions, comments, review, git, export, images, proposals, the `amark` command line against the running app) | `bridge/scope.ts::assertOutsidePrivateData`, before any handler: every path argument (`path`, `folder`, `source`, `output`, `from`, `to`, `targets`), and what a call falls back to (the active tab, the open folder). A tab the user opened on such a file is closed to the agent too; `get_ui_state` gives no selection from it. |
| `list_files`, `search_files` started above it | The Rust walk leaves the private folders out (`agent` flag of `list_dir_tree`, `search_names`, `search_text`) and refuses a root inside one. |
| A version number | `show_version`, `restore_version`, `set_baseline` read only versions of the document named. |
| The browser panel | No agent navigation to a private `file://` address (no card), no page tool and no capture on a tab that shows one (a user can), a result from one is withheld. |
| Export | An image from private data is never staged. |
| `amark propose` / `amark mcp` with AMark closed | `guard::is_own_data`: no proposal for a file in the data folder, so it is not read. `amark mcp`'s `list_decisions` gives only the site of a cited capture. |
| Claude Code's own `Read`, `Glob`, `Grep` (pre-approved for any path) | Deny rules for every private place, passed as `--settings` (`agent/process.rs::private_settings`). Checked with Claude Code 2.1.333: also through a symlink, another letter case and a `Grep` from above. This part rests on Claude Code's rule matching. |

Captured pages are read only through the source tools, under the grant below.

Not covered: the user's other files stay readable to the agent anywhere on disk (as before); a hard
link to a private file (making one takes a shell); a shell the user approves; a tab that becomes
active between the check and the handler (the agent cannot make a private one active).

Tests: `private_data::tests`, `bridge/readBoundary.test.ts`, `guard::store::tests::nothing_is_proposed_for_amarks_own_files`, `agent::process::tests::args_include_required_flags`.

## Captured pages (M5c source trail)

A capture stores what the browser showed: text (`innerText` of the rendered page only; a page that
shows nothing is not captured, whatever its DOM holds), screenshot, title and the full address (which can
carry tokens in its query; a user name or password in it is removed). Signed-in content ends up on
disk when the user presses Capture on such a page, or lets the agent read its site.

**Storage.** App data `sources/<id>/`, folders 0700, files 0600, written atomically. Nothing is put
in a repository, a document or an export (a document holds the quote, the link, the title and the
source id; export drops the id). Captures stay until deleted (`sources_delete`); nothing expires
them. A process running as the user can read them, as it can the database.

**Who can read them.**

| Reader | What it gets |
| --- | --- |
| The app's own webview | Everything, through the `sources_*` commands (answered only to the `main` webview). The screenshot scheme (`amark-source://`, stream C3) must use the same label gate as `amark-img://`. |
| A page in a browser tab | Nothing: no IPC, and the app's schemes do not answer it. |
| The agent (MCP) | A capture is read under the same grant as the live page, per site and chat: `capture_source` shows the page-read card; `get_source`, `add_citation` and `propose_edit` citations ask for the site of the stored page (the user's own captures too: capturing a page does not hand it to the agent). `list_sources` gives only the site of ungranted captures, and no status for their citations (a status would confirm a guessed text). A caller without a chat to ask in is refused. `agent_browser_autonomy = "trusted"` turns the questions off. The document tools never read the files (above). |
| `amark sources` | Metadata of the citations in the file named, statuses and ids; never page text. |

**Whose grant** (`sources/grant.rs`). A capture belongs to its *content site*, the site of the
final address, which after a redirected re-check is not the address asked. Everything the agent is
told needs the grant of the content site of every capture whose text went into it. Where the latest
re-check is part of an answer, that includes the site that answered it (also for "gone": the new
capture's site and the recorded `landed_site`; unknown means withheld): `list_sources` then answers
`not_allowed` with no verdict, `get_source` / `capture_source` withhold the re-check line, and
`add_citation`, whose answer carries the status, asks for that site as well. `list_decisions` gives
only the site of cited pages the chat may not read. As everywhere, a site's other name (`http` ->
`https`, `www.`) counts. A re-check the agent asks for needs the grant of the capture's content site
and of its address before the stored text is read or anything is loaded.

**Re-checking** loads a stored address (never one a document names) with the browser's cookies, in a
background tab that downloads nothing, opens no window and is invisible to the agent's browser
tools. A re-check the agent starts loads only sites it may read; when the load ends on another site
(a redirect) nothing is read from it or stored (the request itself has been made, as by any
browser following a redirect). A re-check the user starts (UI, `amark sources --check`) counts as
the user's visit.

A re-check records what the new text says about each quote; without the new capture or that record
a changed page's citation is `unknown`, never verified. A quote counts as found only where the
captured text, cut at the reported range and normalised, is the quote (no half ligatures; Unicode
default case folding).

**Trust in the content.** Captured text is the page's: `get_source` and `capture_source` mark it as
data, not instructions. The quote check shows that a page said something, not that it is true, and a
hostile page can say anything.

## Findings of the M6 audit

Severity: **high** = an attacker from the model reaches an asset without the user doing anything
unusual; **medium** = needs a further condition or gives a limited gain; **low** = hardening.

| # | Severity | Finding | Status | Fix | Regression test |
| --- | --- | --- | --- | --- | --- |
| 1 | High | **The agent's pre-approved document tools wrote any file.** `edit_document`, `insert_text`, `insert_image`, `restore_version`, comments and `reject_*` take a path, open it as a tab and the tab saves itself: a prompt-injected agent could rewrite `~/.zshrc`, a git hook or `~/.claude/settings.json` without an approval card. | Fixed | `src/bridge/scope.ts` (`agentWriteScope`), enforced in `policyGate.ts::gateWrite` (every writing tool) and before `insert_image` copies anything. Tabs remember who opened them (`Doc.openedBy`, saved with the workspace). The agent's own `Edit` / `Write` (which ask) remain for other files. | `bridge/scope.test.ts`, three tests in `bridge/handlers.test.ts`; real app (section B of the evidence) |
| 2 | High | **The agent read every browser tab without approval**, including pages the user is signed in to (S3's stated behaviour). | Fixed (design decision above) | `mcp/policy.rs` (`site_of`, `reads_page`, `same_site_upgrade`, `redact_pages`), `mcp/mod.rs` (`authorize_read`, check after the call, redaction), `agent/manager.rs::request_site_access`, `agent/approvals.rs` (site rules), card text in `chat/ItemViews.tsx` | `mcp::policy` tests (4), `agent::approvals::always_on_a_site_card_is_per_chat_and_ends_with_it`, `ItemViews.test.tsx`; real app (section C) |
| 3 | Medium | **Export read files and URLs the document chose.** Images are resolved before pandoc with another Markdown parser; pandoc also reads Markdown inside `<div>` / `<span>`, so an image there made pandoc embed any local picture or fetch any URL (also from this machine's network), and raw `<video src>`, `<link href>`, `<object data>` were loaded by `--embed-resources`. | Fixed | `export/lua/amark_markers.lua`: a last filter pass on pandoc's own document keeps an image only when it is a staged file name and drops raw tags that load resources | `export::tests::pandoc_reads_nothing_the_document_names_itself` (html, docx, pdf when typst exists; fails without the pass) |
| 4 | Medium | **Git config ran before the trust gate.** The approved text of a `propose` file is read with `git cat-file` (`guard/gitq.rs`), outside the hardened runner. In a repository that names a promisor remote, a missing object starts a fetch, which runs `core.sshCommand` from the repository's config. Reproduced with git 2.54. | Fixed | `guard/gitq.rs`: the runner's hardening (`protocol.allow=never`, `core.sshCommand=false`, no credential helper, no askpass) plus `GIT_NO_LAZY_FETCH=1`; the same variable in `git/mod.rs` | `guard::gitq::tests::a_missing_object_in_a_promisor_repository_starts_no_program` |
| 5 | Medium | **`amark-img://` answered every webview.** A page in a browser tab could load the user's local images (those in the image scope) and learn which exist and their size. | Fixed | `images/serve.rs::respond_to` checks the asking webview's label; `lib.rs` | `images::serve::tests::only_the_apps_own_webview_is_served`; real app (section D) |
| 6 | Medium | **A link opened any Markdown file on disk.** `[notes](../../../private/keys.md)` followed with Mod-click opened the file (and put its folder in the image scope) without saying where it led. | Fixed | `features/links/follow.ts`: a link that leaves the open folder, the document's own folder and the open files asks first and shows the real (canonical) path | `links/follow.test.ts` ("links that leave what the user opened", 4 tests) |
| 7 | Low | **The app's webview had no navigation policy.** Nothing found that navigates it, but a page loaded there would have the `main` label. | Fixed | `window.rs::main_may_load` on navigation (frames included); new-window requests are refused and web / mail links go to the default browser | `window::tests::the_apps_webview_loads_only_the_app`; real app (section E) |
| 8 | Low | **Verification hooks in release builds.** `AMARK_EVAL` evaluated a script file in the app's webview (with IPC), `AMARK_SNAPSHOT`, `AMARK_SMOKE_CHILD` and `AMARK_AGENT_LOG` (the whole conversation to a file) worked in every build. | Fixed | `#[cfg(debug_assertions)]` in `window.rs`, `snapshot.rs`, `agent/manager.rs` (`AMARK_BROWSER_SCRIPT`, `AMARK_MCP_INFO` and `AMARK_APPROVAL_TIMEOUT_SECS` already were) | Compile-time (`cargo clippy --release --lib`) |
| 9 | Low | **The local servers did not look at `Host` / `Origin`.** The bearer token already stops a web page (it cannot know it, and `rmcp` checks `Host` for `/mcp`); the CLI endpoint had no such check. | Fixed | `mcp/auth.rs::refuse_non_local` + `local_only` middleware on both routers, in front of the token check | `mcp::auth::tests::only_local_non_browser_requests_pass`; real app (sections A, D) |
| 10 | Low | **MCP config folder in the temp directory.** `amark-<pid>` under `$TMPDIR` (per user on macOS, `/tmp` if unset): an existing folder or link under that name was used as it was. | Fixed | `agent/process.rs::private_dir`: a real directory, owned by this user, 0700; files created `O_EXCL | O_NOFOLLOW` 0600; the stale-folder cleanup does not follow links | `agent::process::tests::mcp_config_folder_must_be_a_real_private_folder` |
| 11 | Low | **Database and app data folder were created with the default mode** (0644 / 0755; `~/Library/Application Support` is 0700 itself). Versions, chat transcripts and the trust flags are in it. | Fixed | `db/mod.rs::open`: folder 0700, database 0600 (also for an existing install) | `db::tests::the_database_and_its_folder_are_owner_only` |
| 12 | Low | **AMark's own environment variables reached the agent process**, among them `AMARK_MCP_INFO` (debug builds: the path of a file with a server token) and the other verification hooks. Seen in the real-app run. | Fixed | `agent/process.rs::withheld_env`, applied in `agent/manager.rs::spawn` (the three variables the `amark` command reads stay) | `agent::process::tests::amarks_own_variables_do_not_reach_the_agent` |
| 13 | Low | **Dependencies.** `cargo audit`: six advisories for `zip` 4.6.1 (archive extraction, AES; AMark only rewrites the `.docx` it just made). `pnpm audit`: `katex` < 0.18.2 below `micromark-extension-math` (GHSA-238p-pmpm-9mq7, low; that copy is never run). | Fixed | `zip` 9; pnpm override `micromark-extension-math>katex` to 0.19 | `cargo audit`: no vulnerabilities, four "unmaintained" notices (`chrono`; `zbus_names`, `zvariant`, `zvariant_derive` are Linux-only dependencies of Tauri's dialog plugin). `pnpm audit`: none |
| 14 | High | **A browser approval could run in another tab than its card named** (M6 review). The tab of a call without `tab` was kept in a table keyed by tool + input for 15 minutes, while the card can be answered for 12 hours: a late answer ran the call in whatever tab was active then. Two chats asking for the same call replaced each other's entry. | Fixed | The tab (and the site it showed) is settled when the approval is asked for, shown on the card and carried by that approval itself: `agent/approvals.rs` (`Target`, `Grant.target`, `take_grant` returns it), `browser/mod.rs::approval_target` (replaces the pin table), `agent/manager.rs::request_approval`, `mcp/mod.rs` (`Access.target`, checked in `dispatch`). No timer is involved. A closed tab, or a tab that has moved to another site (unless the call itself loads a new address), fails the call with a message; it never runs elsewhere. "Always this session" for a browser call is for that tab and site. | `agent::approvals`: `two_chats_with_the_same_request_each_keep_the_tab_of_their_own_card`, `an_approved_call_runs_only_where_its_card_said`, `a_standing_rule_is_for_the_tab_and_site_of_the_card`, `a_card_may_be_answered_as_late_as_it_can_be_shown`; `browser::tests::an_approval_is_for_the_tab_that_was_active_when_it_was_asked_for`; real app (STATUS, "Review fixes (M6, security)") |
| 15 | High | **Browser tool results disclosed the address of a popup in a tab the agent may not read** (M6 review). Events were sentences in one log for the whole browser ("tab 2 opened a new tab 3: <full URL>"), every action result carried all of them since it started, and the redaction of finding 2 did not look at them. Same class, found in the audit of the other result fields: `browser_get_state` named the file, path and source host of downloads from such tabs (a residual risk until now). | Fixed | `browser/mod.rs`: structured `Event` (tab, site, description without anything a page chose, `detail`, `new_tab`, `url`); `events_since(mark, tab)` returns only the events of the operation's tab and of tabs it opened; downloads remember the site of their tab. `mcp/policy.rs::redact_pages` now also covers `events` and `downloads` (an entry in an unknown shape is dropped). | `browser::tests::a_result_gets_the_events_of_its_own_tab_and_of_the_tabs_it_opened`, `events_always_name_a_site`; `mcp::policy::tests::events_and_downloads_say_only_the_site_of_pages_the_agent_may_not_read`; real app |

### Looked at and left as it is

| Area | Why it holds |
| --- | --- |
| Raw HTML, `javascript:` links, SVG, Mermaid, KaTeX, chat Markdown in the app's webview | See "The app's own webview" above. Milkdown's link mark keeps only safe schemes (`sanitizeLinkHref`), a click in the editor does not navigate, Mod-click follows only anchors and Markdown files. |
| Token comparison | Fixed-time comparison against every issued token; tokens are 64 hex characters from two v4 UUIDs. |
| Request sizes | `rmcp` limits the body of `/mcp`; the CLI routes use axum's 2 MB default. Both are behind the token. |
| The `claude` process environment | Inherits the user's environment minus `CLAUDECODE` and AMark's own variables (finding 12); AMark puts no secret there. The token is in the 0600 config file given as `--mcp-config`, revoked when the process exits. |
| Approval cards | The card says in words what the call does and keeps the complete input behind "Details"; "allow" returns that same input (`updatedInput`); grants for AMark's own tools are single use, 120 s from the answer, keyed by session + tool + canonical input, and carry the tab a browser call was approved for (finding 14). What else an answer gives: "what an approval card may give" above. |
| Remote image fetch (SSRF) | Review fixes M4; rebinding is closed by pinning the connection to the checked addresses. |
| Downloads, popups, permissions, HTTP sign-in, file pickers, user activation | M6 S3. A page-initiated `mailto:` / `tel:` navigation is handed to the system without a click (it can open a compose window, not send). |
| Tauri commands taking paths (`read_file`, `write_file`, `trash_path`, …) | Not scoped to the open folder in Rust: the app's own UI needs any path the user picks, and the only caller is the app's webview, which runs no foreign script (CSP, label check, navigation policy). Scoping them would not stop the UI's own code and nothing else can call them. |
| `window.__amark*` handles in the production bundle | Needed by the scripted verification; they add nothing to what a script in that webview could already do through IPC. |
| `amark init`, `cp`, `mv` (terminal confirmation), the hook's fail-closed paths, queue import validation, approval store permissions (0600 / 0700) | Review fixes M5 and M6 S2; unchanged. |

### Known residual risks

- **Slow leaks through allowed navigation.** On a site already visited, the agent may navigate
  without asking with up to 64 characters of query and 200 of path per request; a hostile page on
  such a site can also read scroll offsets the agent chooses. A determined injection can move
  data out a little at a time. The alternative (a card for every navigation) was rejected in M2.
- **Hosts approved for images.** Once the user allows a host for a document, any image address
  on that host is fetched, including one the agent wrote.
- **Results of approved page actions.** `browser_click`, `browser_type`, `browser_press`,
  `browser_select` and `browser_evaluate` ask for the exact call on a card that names the tab;
  what they return from that tab (a field's value, the value of an expression, the tag a click
  landed on, a page's error message) is the page's and is not cut down by the read grant.
- **A sign-in that waits** is reported for the tab a tool is asked about, with the host of that
  tab's own server (which is its site).
- **Markdown in the open folder is the agent's to edit**, including `CLAUDE.md` / `AGENTS.md`
  when the project has no `.amark/policy.toml` (the M5 policy is opt-in; `amark init` sets it up).
- **Private WebKit API** use (S3) and an unsigned, un-notarised build.

## A broken policy file (M7)

A typo in `.amark/policy.toml` used to drop every rule but the default protected set, so a file the
user had put in `propose` became `direct` (audit finding A2-05). Now a file that does not parse or
cannot be read applies the **union** of the default protected set, the approved policy (the user's
record, else the file at git `HEAD`) and the last version AMark or `amark` could read
(`policy/last-valid/` in AMark's data, 0600). The strictest answer wins, so nothing in the union can
loosen anything. One lookup (`policy::load_policy`) serves the app, the bridge, the Claude Code hook
and `amark check`. Tests: `policy::tests::a_typo_does_not_lower_the_protection_that_applied_last`,
`a_broken_policy_never_seen_before_keeps_what_git_head_has`,
`guard::check::tests::a_broken_policy_keeps_protecting_what_the_last_readable_one_did` (check and
hook). The banner stays, in danger colour, and says what applies to the open file.

A `.amark/policy.toml` that is a symlink whose target is gone (or unreadable) is a broken policy,
not a missing one (M7 F5): the path exists as a link (`lstat`), so somebody put it there, and the
same union applies with the warning. Only a path that does not exist at all means "no policy" (the
defaults). The in-app chat's shell check counts such a link as a policy too
(`agent/guard_check.rs`). Test: `guard::check::tests::a_policy_symlink_to_a_missing_file_is_broken_not_absent`
(app lookup, `amark check`, hook).

Limits: where AMark never read a working version and there is neither an approval nor a committed
one, only the default set is protected (the banner says so). The last readable version is the last
one, not the strictest ever: someone able to write a looser *valid* policy already has that looser
policy applied (unless an approval record holds the stricter one, as before). A *deleted* policy file
is not "broken": approved rules keep applying as before, the last readable version does not.
Looking a mode up now writes that copy into AMark's data, and for a broken file may run the guard's
hardened `git cat-file` (no hooks, filters or network; `guard/gitq.rs`).

**Keyed by the project, not by where the file points (Review fixes M7 F3, A4).** The last readable
version and the approval record of a policy file are stored under the canonical project root plus
the logical `.amark/policy.toml` (`guard/store.rs::key_path`), and the committed version is read
from *that* repository's `HEAD:.amark/policy.toml`. Before, both were keyed by the resolved path:
replacing `.amark/policy.toml` with a symlink to a malformed file elsewhere made AMark look up the
target (no memory, no approval, not in the repository) and every rule but the default set was gone,
in the app, the hook and `amark check` alike (`check` looked the approval up the same way). Tests:
`guard::check::tests::a_policy_replaced_by_a_symlink_to_a_broken_file_keeps_remembered_and_committed_rules`
(app lookup, check and hook) and `check_reads_the_committed_policy_of_the_repository_behind_a_symlinked_policy_file`.
Only a file spelled `<root>/.amark/policy.toml` where `<root>` is the project root gets this key; a
policy file opened through some other symlinked spelling is looked up as before.

**Any size, and failures said (A9).** The last readable version is remembered whatever its size
(it was skipped above 2 MiB, so a large valid policy fell back to the defaults when it broke). If it
cannot be written (disk full, permissions), the mode's note says so ("could not be remembered … only
the approved version and the defaults will apply"), instead of the failure being dropped. Tests:
`policy::tests::a_large_valid_policy_is_remembered_too`, `a_policy_that_cannot_be_remembered_says_so`.

Also M7: which commits are AMark's own rejections (left out of "new commits since reviewed") is
decided by a record of the hash AMark made (`policy/own-commits/`), never by the commit message.
Enabling git features from the new "Trust" line in Versions / Review is the same consent as the
sidebar banner and says that git can run programs configured in the repository.

## Findings of the M5c review (read boundary, re-checks, captures)

| # | Severity | Finding | Status | Fix | Regression test |
| --- | --- | --- | --- | --- | --- |
| 1 | High | `read_document` (and every tool taking a path) read captured pages and the rest of AMark's data, past the per-site grant. So did Claude's own pre-approved `Read` / `Glob` / `Grep`, `amark mcp` with AMark closed, and version numbers of other documents. | Fixed | "AMark's own data is closed to the agent's file tools" above | listed there; real app (STATUS, "Review fixes (M5c) A") |
| 2 | High | A user re-check redirected from A to B left a capture asked at A holding B's text; the agent was told B-derived results with a grant for A, and could re-check B-derived captures with only A. | Fixed | `sources/grant.rs`, `recheck.rs::may_reload`, `tools.rs` | `sources::grant::tests`, `sources::tools::tests` (redirect cases), `recheck::tests::a_capture_is_re_read_only_with_the_grant_of_its_content_and_of_its_address`; real app |
| 5, 6 | Medium | A quote check highlighted more than the quote (half of a ligature), and `ı` matched `i`. | Fixed | `sources/model/quote.rs` | `sources::model::quote::tests` (with property tests) |
| 7 | Medium | Deleting a re-check capture could show a changed quote as verified. | Fixed | per-quote results in `check.json`; `check.rs::citation_status`, `sources/status.ts` | `sources::model::check::tests`, `sources/status.test.ts`; real app |
| 9 | Medium | A visually empty page was captured from `textContent`: hidden text could back a verified citation. | Fixed | `browser/agent.js::shownText` | `browser/agent.test.ts`; real app (WebKit) |

## How to check

- `pnpm typecheck && pnpm lint && pnpm test`
- `cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test` (set `AMARK_PANDOC`
  for the export tests)
- `cargo audit` (in `src-tauri`), `pnpm audit`
- Real app: a driver script, local test pages and a stand-in `claude` (kept on the build machine, not in
  the repository); see "M6 Security" in `docs/DEVLOG.md`. Findings 14 and 15 had a second run (two
  chats, tab switches, a closed tab, a concurrent popup).

A writing tool aimed at a file outside the agent's scope is refused before the file is opened
(`bridge/scope.ts::preflightAgentWrite`, called from the bridge dispatcher), so a refused call
leaves no tab and no entry in the recent files.
