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
| The user's `claude`, `codex` and `gemini` logins | AMark runs the user's own CLI; whoever steers that process spends the user's account and acts with the user's tools. |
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
| **An agent's own configuration** (M8): the user's `~/.codex` and `~/.gemini`, a folder's `.codex`, `.gemini` and `.env`, files a prompt-injected agent writes there for its next start | Allow rules, approval modes, permission profiles, hooks, the address of the model | Running a command, a write or a page fetch without AMark's card where AMark's own rules ask; reading AMark's data |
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

**The MCP server and the CLI endpoint** listen on 127.0.0.1 with random ports. Every agent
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
- **"Allow … until the agent finishes"** is a button of its own on one kind of card: a change to
  a file inside the chat's folder that is not of elevated risk. (Until M8 a read-only command
  had such a card too; it now runs without one, see *Shell tier rules*.) It lets later calls of
  the same kind in the same folder run until the turn ends
  (result, stop, process exit, next message); each such call is judged again when it comes, so a
  write that leaves the folder, touches `.git` / `.claude` / `.amark` or is refused by the edit
  policy still asks or is refused. It is not offered when no turn is running.
- **An answer and its permission are one step** (M7 review, A5). The answer is handed to the
  waiting call first and the permission is published only when that worked, under the lock on the
  permissions; a call that goes away after the answer was delivered but before it read it takes
  the permission back (`Approvals::respond`, `received`, `abandon`). The same words for the same
  length of time are one permission, listed once.
- **An answer about a file change is for the file the card named** (M8 review, R4). When the
  card is made, AMark notes the file the path leads to (every link followed) and what the card
  says of it (inside the chat's folder or not, a settings folder, `.env`, AMark's data):
  `cards::WriteBinding`. When the user allows, both are taken again; if a link on the way now
  leads elsewhere, or the change now needs another kind of card, the answer the agent gets is a
  refusal with a sentence ("… Nothing was written. Ask again …"). This holds for every agent
  (`manager::request_approval`). Claude Code and Codex write by themselves right after the
  answer; an ACP agent's text is written by AMark, which checks a third time at that moment
  (see "ACP agents"). Before, a card could say "an ordinary change inside the folder" and the
  approved text land in a file outside it, when a link was swapped while the card waited.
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

### Consent paths (M8)

Who asks the user is fixed per chat by its agent. `permission_hook` (Claude Code): the agent calls
the `approve` tool before a tool that is not pre-allowed. `server_side` (agents without such a
hook: Codex, Gemini): `mcp::authorize` asks when the call arrives. Both run
`AgentManager::request_approval`, so the edit policy, the cards, the grants, the element and option
binding (above) and the dispatch re-check are one code, and `authorize` asks on either path when it
finds no approval for the exact call: a call cannot run unasked. It is not asked about twice:
`approve` is neither listed to nor honoured for a `server_side` chat, and a `server_side` agent's
own question about a call to AMark's tools is answered "allow" without a card and without a grant
(`SessionLink::approve`), leaving the card to the call. That answer depends on the provider naming
a call `mcp__amark__…` only when its protocol attributes it to the `amark` server: a provider that
named another server's tool so would let it run unasked. For a `server_side` chat the editor's
gate for accepting changes is consulted before the card, so a call it refuses raises none.
Tests: `agent::parity::consent` (every tool that can need the user, every answer, both paths).

**An agent that stops waiting** (M8 Security). A card belongs to the call that waits for it. When
the agent's MCP client gives up on the call and says so (`notifications/cancelled`; Gemini CLI
does after its 10 minutes, whatever timeout AMark asks for), the waiting call is dropped, the
card is withdrawn ("cancelled"), a permission its answer had just recorded is taken back
(`Approvals::abandon`), and an answer given afterwards finds no card: nothing runs. A stop, the
end of the turn and the end of the process withdraw every open card of the chat the same way.
Not covered: a client that only drops the HTTP request without saying so leaves the card open
until the turn ends; an answer in that time runs the call the card describes (bound to its tab
and element as always) although the agent no longer reads the result.
Test: `agent::parity::gemini::a_card_the_agent_gave_up_on_is_withdrawn_when_it_says_so` (over HTTP).

**One rule for every agent** (M8 Security): what runs without a card is decided by AMark, not by
the agent's own notion of a harmless call. Without a card: AMark's read-only tools, plain reads
and searches of files (kept from AMark's data by deny rules or the sandbox), a command in the
read-only tier (*Shell tier rules*) and a web search (a query; it opens no page: `cards::web_search`
takes only `WebSearch` with a `query`, so `WebFetch` and the browser tools keep their cards;
Claude Code's `WebSearch` is answered "allow" by the `approve` tool and is not pre-allowed on
its command line). Everything else asks, for Claude, Codex and Gemini alike. Tests:
`agent::parity::scenarios` (`shell_tiers`, `web_search`: the same transcript for the three stubs).

### Codex (M8 P2): read boundary and consent

`agent/provider/codex/`; keys and behaviour of Codex 0.172. Another minor version is refused.

**What Codex may do by itself: nothing that runs a program.** Every conversation (new and
resumed) is started with a permission profile that extends `:read-only`, `approvalPolicy:
untrusted`, `approvalsReviewer: user` (so no automatic reviewer of the user's configuration
answers) and a `config` override. AMark checks that the answer reports exactly that (the policy,
the read-only sandbox, no network, the profile it sent, extending `:read-only`) and otherwise
refuses the conversation (`setup::confirm`). With `untrusted`, Codex 0.172 asks AMark before
every command, `ls` included; AMark answers from its own read-only tier (*Shell tier rules*), so
a tier command runs without a card and any other gets one, as for Claude. A command AMark
accepts still runs inside the sandbox; one Codex asks to run outside it is asked about again.

**The shell Codex wraps a command in** (`/bin/zsh -lc 'ls -a'`) is taken off before the tier
judges the command, and only then: the first word is exactly `/bin/sh`, `/bin/bash` or `/bin/zsh`
(the shells macOS ships, on the sealed system volume; `events::SYSTEM_SHELLS`). A program that
only has a shell's name (`sh`, `./bash`, `/project/bin/zsh`, `/bin/../x/sh`) is what Codex would
start, so the whole line is judged (it is never in the tier) and the card shows the real
program (M8 review, R1; before, `./sh -c 'ls -a'` ran a file of the project named `sh` without a
card). Cost: where Codex uses a shell from elsewhere (a Homebrew `bash` as the login shell),
every command has a card.
(Until M8 Security the policy was `on-request`: Codex then ran any command in its sandbox
without asking, e.g. `cat` of a file outside the chat's folder.)

**The profile's name is new for every conversation** (`setup::profile_name`, `amark-<random>`).
Codex merges all configuration layers into a profile of the same name, and a more specific
path wins: with the fixed name `amark`, a `[permissions.amark.filesystem]` entry in the user's
or a trusted project's `config.toml` (`"<AMark's data>/sources" = "read"`) reopened what AMark
denied (seen with `codex sandbox`: the denied file was printed; with a name the file could not
know, "Operation not permitted").

**Read boundary** (`setup::closed_places`, `deny` entries enforced by Codex's Seatbelt sandbox):
AMark's private places (as above), the token folders of every AMark run (`$TMPDIR/amark-*`),
the other agents' own folders (Claude Code's and Gemini CLI's, see "Each agent's own folder is
closed to the others" below), Codex's own folder (the one it reports, and `~/.codex` when that
is another) and the real targets of its `auth.json`, `.credentials.json` and `config.toml`. Of
Codex's folder a command may still read `skills`, `shell_snapshots`, `tmp` (helper programs) and
`packages`. Both the spelled and the resolved path are listed.

**What a pre-commit check needs: the chat's own copy of the approval records** (M8 review,
R3; `guard::store`, `VIEW_ENV`). An `amark check --staged` the agent runs (a pre-commit hook)
must see the approved text of the project's protected files, or it refuses every commit of an
approved change. Until this review three folders of the shared store were readable in the
sandbox for that (`policy/approvals`, `removals`, `last-valid`): they hold the approved text and
the absolute paths of the protected files of *every* project AMark was used with, deleted and
unmounted ones included, readable to every program the agent started. Now:

- The shared store is closed in every sandbox, like the rest of AMark's data.
- For each chat AMark makes `policy/views/<name>` inside its data folder: copies of the records
  whose file lies inside the chat's folder or the project around it (`view_roots`: what an
  `amark check` run there looks at; never the home folder or anything above it, also when the
  home folder is itself a repository). The name is a hash of the chat's id.
- The copy is kept current: made when the agent's process starts, brought up to date before
  every message, and every record the app writes (an approval given in the window while the
  agent works, a confirmed removal, a remembered policy file) reaches it at once. It is removed
  with the chat and when AMark quits; what an earlier run left is removed at start.
- The agent's process gets `AMARK_CHECK_STORE=<that folder>` (Claude Code and Gemini CLI in
  their environment; Codex also through `shell_environment_policy.set`, so the user's own
  environment policy cannot drop it), and its sandbox may read that one folder and write
  nothing: not the shared store, not another chat's copy, not the list of copies.
- `amark check` and the mode lookup (`Store::for_check`, `Store::memory`) read from the folder
  the variable names only when it is a real folder directly inside AMark's `policy/views`,
  named by hex digits. Only AMark can have made such a folder (no sandbox can write there, and
  the hook guard refuses writes into AMark's data), so a variable pointed at a folder of one's
  own is ignored and the check falls back to the shared store, which a sandboxed agent cannot
  read: the check then refuses. Nothing is recorded through a copy.
- The same for every agent: Claude Code's commands have no sandbox, but its process gets the
  same variable, so a check sees the same records whichever agent runs it.

Checked with the real `amark` command line tool inside both real sandboxes, each built by the
code a chat uses (`agent::parity::closed::real_check_runs_on_a_chats_view_in_both_sandboxes`,
opt-in; `sandbox-exec` with the ACP profile, and `codex sandbox` 0.172 with a conversation's
permission profile and environment): the approved change of the chat's project passes; without
the variable, in another project, and with a made-up copy the check refuses; `cat` of either
record of the shared store, of a captured page and of another file in `policy` gives "Operation
not permitted"; the copy cannot be written and the folder of copies cannot be listed.

Not covered: a record of a protected link's target outside the project is not in the copy, and
a check in another project than the chat's (`cd ../other && git commit`) knows no approval:
both refuse (the user can commit). A record another program writes while a turn runs (`amark
init` in a terminal) arrives with the next message.

Checked with Codex 0.172: with `codex sandbox` (a denied folder, a link to it, another letter case,
`/System/Volumes/Data/...`, the glob for token folders, a readable subfolder of a denied one) and
in a real AMark conversation: `cat` and `head` through links in the chat's folder to a file in
AMark's data and to one in Codex's folder gave "Operation not permitted", so did `view_image`, and
so did the same `cat` after Codex asked to run it outside the sandbox and the user allowed the
card.

**Asking.** Every request of Codex goes through `requests::plan`:

| Request | Answer |
| --- | --- |
| `item/commandExecution/requestApproval` | `SessionLink::approve` as `Bash {command}` (the wrapper of a system shell removed, see above; a command run in another folder is written as `cd <folder> && ...`, so it is never in the read-only tier). Typing into a running program and a network request keep names of their own (allow or deny, nothing remembered). A request for extra sandbox permissions is declined. |
| `item/fileChange/requestApproval` | Each change as `Write` (new file), `Edit` / `MultiEdit` (patch), or the `rm` / `mv` command that does it, so the edit policy, write scope and card are Claude's. Changes the policy refuses are asked about first; one refusal declines the whole change. A path inside the read boundary is refused without a card. A change whose files AMark has not seen is declined. |
| `item/permissions/requestApproval` | Nothing granted, with a sentence. |
| `mcpServer/elicitation/request` | Codex's own "may this tool run" question about the `amark` server is accepted (AMark's server asks when the call arrives); every other form is declined with a sentence. |
| anything else | an error. |

The answer is `accept`, `decline` or `cancel` only: never `acceptForSession` or a rule amendment,
so standing permissions exist only in AMark. A declined request carries no words, so the reason is
added to the running turn (`turn/steer`), marked as AMark's note.

**The user's own `mcp_servers.amark`** (README: `amark mcp` for agents outside AMark) cannot stay
beside AMark's: Codex merges the two entries and refuses the conversation ("url is not supported
for stdio"). AMark says so in a sentence before starting (`setup::OWN_SERVER`: rename yours);
theirs is never used in AMark's place, and AMark's is never switched off by it.

**Ways around the cards that are switched off per conversation:** the MCP servers of the user's
configuration (as Claude's `--strict-mcp-config`), apps, plugins, Codex's own browser and computer
use, sub-agents, goals, image generation. Web search is `cached` (never `live`, which would fetch
addresses the model chooses). Only a call of the server `amark` gets the `mcp__amark__` name.

**The token** of AMark's tools reaches Codex in the `config` override on its standard input: not in
a file of AMark's, the command line or the environment. After the real run no bearer token was in
any file Codex had written in its folder.

**The reason for a refusal** reaches the model through `turn/steer`, which is input of the
user's side. Only AMark's own words go there, marked as the app's note; a refusal can quote a
file name the agent chose, so the note is one line without control characters, at most 1500
characters (`steer_note`). Nothing a page or the agent says is forwarded otherwise.

**Not covered.** The user's own Codex configuration still applies where AMark does not override
it. An execution-policy rule (`rules/*.rules`) with `decision = "allow"` lets Codex run a
matching command without asking AMark, as a Claude Code allow rule of the user does. Checked
with Codex 0.172: such a command stays inside the read-only sandbox (a write and a read through
a link into a denied folder gave "Operation not permitted", also when the model asked to run it
outside the sandbox, which the rule answered without asking); it can read what the profile does
not deny. Hooks of the user's configuration run as the user. A project's `.codex` folder is read
only when the user trusted the project in Codex; it can add rules, hooks and settings AMark does
not override, so a write into `.codex` is of elevated risk (*Protected names*). `cached` web
search sends queries to OpenAI without a card, and what it opens comes from OpenAI's index, not
from the site. A command the user allows to run outside the sandbox has the user's rights. A
command the sandbox stops is not always reported as an item, so it may have no row.

Tests: `agent::provider::codex::{setup,requests,events}::tests`, `agent::parity::codex::tests`
(with the opt-in `real_codex_asks_amark_about_every_command`: the real program, the real
provider, one turn).

### ACP agents: Gemini (M8 P3)

`agent/provider/acp` is the client, `agent/provider/gemini.rs` what Gemini CLI does its own way.
What an ACP agent does cannot be forced through the protocol: it is a program running as the user,
and AMark answers what it asks. The limits that do not depend on its goodwill are the sandbox, the
MCP server's own checks and the checks on `fs/*`.

- **Gemini asks AMark about everything but its own reading** (M8 Security). By itself Gemini CLI
  0.72 runs commands it takes for harmless without asking (`cat`, `grep`, `echo`, `id` and
  more, also chained; its list is wider than AMark's tier), and the user's own allow rules
  (`~/.gemini/policies`), `tools.allowed` and approval mode (`yolo`, `auto_edit`) let any
  command, and a page fetch, run unasked: seen with the real program, `touch x` ran without a
  request. AMark therefore starts it with rules in the policy engine's highest tier
  (`--admin-policy`, `gemini.rs::POLICY`, written anew for each process into a folder of its
  own in the temp directory, which the sandbox lets the agent read and not write): the shell
  tool always asks (the rule carries an `argsPattern`, because Gemini applies its "known safe
  command" shortcut only to rules without one), Gemini's own tools that only read, search the
  web or keep its notes are allowed, and every other tool asks. AMark then answers from its own
  rules, so the read-only tier and the cards are the same as for Claude. Checked with the real
  program against a home folder whose policies and settings allow everything: every command
  outside the tier, every write and fetch came to AMark. A Gemini without `--admin-policy`, and
  a Mac with system-wide Gemini policies (`/Library/Application Support/GeminiCli/policies`;
  Gemini then ignores `--admin-policy`), is not started, with a sentence that says why.
- **Read boundary.** The whole process tree runs under `sandbox-exec` with a profile that allows
  everything except reading and writing AMark's own data (`private_data::places`, and the token
  folders of any run; `acp/sandbox.rs`) and the other agents' own folders (Claude Code's and
  Codex's; M8 review, R2: before, Gemini's own read tool, allowed by AMark's rules without a
  card, read `~/.codex/auth.json`). Of AMark's data one folder stays readable and unwritable:
  the chat's own copy of the approval records, as for Codex (see "What a pre-commit check
  needs" above; checked with `sandbox-exec` and the real `amark` CLI). Checked in
  `acp::sandbox::tests`: another letter case, `/System/Volumes/Data/...`, a link, and that no
  hard link to a private file can be made from inside. The kernel judges the file reached, so links and other
  spellings are covered, and so are the agent's shell commands. This is needed: Gemini CLI 0.72.0
  reads and searches the disk itself and only asks the client for files around a write. If the
  sandbox cannot be applied, the agent does not start. `fs/read_text_file` and
  `fs/write_text_file` check the same places in AMark as well, and every agent's own folder
  (`Boundary::for_agents`).
- **Writes through `fs/write_text_file`.** Refused for AMark's data, the agents' own folders
  and, with Claude's words, for `propose` and `comment` files. A write is silent only when it is exactly (file and content, once,
  in the same turn) what a permission request just had allowed. Any other write is asked about
  there, with the usual card, so an agent configured not to ask still cannot write unseen through
  AMark. No write outside a running turn or after Stop.
  **The write goes to the file the card was about, or nowhere** (M8 review, R4;
  `files::write`). The approval carries the file the path led to when the card was made and
  what the card said of it (`cards::WriteBinding`). When the text comes, the path is resolved
  again and must lead to that same file, with the same thing to say of it (folder scope,
  settings folders, `.env`, AMark's data); then AMark's data and the edit policy are asked once
  more, for the path and for the file. Otherwise the agent gets a refusal with a sentence. The
  text is written to the resolved file itself and never through a link that appeared at its
  name since (`O_NOFOLLOW`). Not covered: a folder on the way replaced by a link in the
  instant between that last look and the write (it takes a second program running at that
  moment).
- **Permission requests** go through `SessionLink::approve`: edit policy (every file the request
  names, deletes and moves included), standing permissions, the cards. The answer is only ever an
  `allow_once` or `reject_once` option; if the agent offers neither, `cancelled`. Plain reads and
  searches are allowed without a card (as for Claude) unless they name AMark's data. A shell
  command is read as one only from where the agent states it; one that runs elsewhere than the
  chat's folder or in the background is elevated. No tool of the agent's own can carry the
  `mcp__amark__` prefix; a request is taken to be about AMark's tools only where the protocol names
  the server (`_meta.gemini-cli.mcp.server_name`, or the `mcp_amark_` registry name).
- **AMark's tools** are `server_side` (above). Gemini's reports carry no arguments, so the MCP
  server tells the chat's process of each call before running it and of its answer
  (`Connection::amark_called`, `amark_answered`); the row shows exactly what was sent.
- **Folder trust.** Gemini connects MCP servers only in a trusted folder, so AMark passes
  `--skip-trust`, which also makes Gemini load the folder's `.gemini` settings and `.env` files
  (hooks, allow rules, the address of the model). Where the chat's folder has a `.gemini`, or it
  or a folder above it (below the home folder) has a `.env`, AMark does not start Gemini unless
  the user already trusted the folder in Gemini, and never where they distrusted it. `.gemini` is
  a protected name and a write to a `.env` file is elevated too (*Protected names*), so an agent
  cannot quietly set that up. Also passed: `--approval-mode default`,
  `--allowed-mcp-server-names amark`, `--extensions none`.
- **Three flags are required** (M8 review, R6; `gemini.rs::REQUIRED`): `--admin-policy`,
  `--allowed-mcp-server-names` and `--extensions`. A Gemini CLI whose `--help` does not list
  one (as a flag of exactly that name) is not started, tested version or newer, at the check
  of a newer version and at every start, with a sentence that names the flag. Before, the two
  last were left out silently when missing, and such a Gemini would have started with the
  user's own MCP servers and extensions, whose tools AMark knows nothing of. Gemini CLI 0.72.0
  lists all three (checked with the real program).
- **The user's own `amark` MCP server** in Gemini's settings is replaced, for the conversation, by
  the one AMark names in `session/new` (Gemini builds a new entry under that name; read from its
  source), so neither is AMark's switched off nor theirs used in its place.

What this does not cover:

- Hooks in the user's own `~/.gemini/settings.json` run as the user, as Claude Code's do. The
  administrator's system settings are not AMark's to override.
- Gemini's own read and search tools read any file the sandbox does not close, without a card
  (as Claude's `Read`, `Glob`, `Grep`).
- A permission request shows what the agent says it will do. An agent that runs something else is
  not caught (the same holds for any program the user installs).
- A shell command the user allows can rename a folder above AMark's data and read it there, as
  with Claude's deny rules.
- Signed-in state is guessed from whether Gemini's settings, `.env`, credential file or key
  variables exist; no secret is read. AMark never calls `authenticate` for Gemini (it would write
  Gemini's settings).

### Protected names (review F4)

`.git`, `.claude`, `.codex`, `.gemini` and `.amark` (and, in the hook guard, `hooks`, `config`, `settings.json`,
`settings.local.json`, the managed settings folders and AMark's data folder) are compared as a
disk that ignores letter case and Unicode form compares names: decomposed, case folded, without
the characters HFS+ skips (`fsutil::folded_name`, `same_name`; `bridge/scope.ts::foldedName` for
the document tools). `.Claude/settings.json` is `.claude/settings.json` on the APFS a Mac is
formatted with, so a turn-long write permission never covers it and the hook guard refuses it.
The comparison is the same on a disk that tells the spellings apart; there it costs a card.
One helper, used by `agent/cards.rs::warning` and `guard/hook.rs::classify` /
`is_claude_settings`.

**The names are looked for in the whole destination** (M8 review, R5): every part of the path
the write resolves to, the chat's own folder included. A chat opened directly in a project's
`.codex` (or `.claude`, `.gemini`, `.git`, `.amark`, or below one) therefore has no ordinary
file: each write has its own elevated card and "changes to files in the folder until the agent
finishes" covers none. Before, the names were looked for only below the chat's folder, so in
such a chat `config.toml` was an ordinary file. Cost: a chat whose folder lies inside such a
folder for another reason (a worktree under `.claude/worktrees`) asks for every write.

`.codex` and `.gemini` hold what Codex and Gemini CLI load from a folder the user trusted in
them (rules, hooks, permission profiles, settings), and Gemini loads `.env` from the chat's
folder and the folders above it (the address of the model, keys). A prompt-injected agent that
could write these quietly would give itself more at its next start, so a write into `.codex` or
`.gemini`, or to a file named `.env`, is of elevated risk for every agent: its own card each
time, never covered by "changes to files in the folder until the agent finishes" (M8 Security;
`.codex` was missing from the list).

Not covered: the edit policy's own patterns (`policy/core.rs`, `CLAUDE.md`, `AGENTS.md`, keys
of `.amark/policy.toml`) are matched by letter case. A protected file that exists is found
under its real spelling (the path is resolved first); a protected name that does not exist yet
can be created under another case (`claude.md`).

### Shell tier rules (M7 re-audit N3-02; review F4)

Every tool that takes a command line is of elevated risk (warning, no filled button, nothing
remembered, each call asks), with one exception that `agent/shell.rs` decides from the text of
the command alone: a command in the **read-only tier runs without a card, for every agent**
(M8; decided for parity). Before M8 Security such a command had a card of normal risk that could
be allowed until the agent finished; Codex and Gemini ran their own, wider notion of a harmless
command without asking, and Claude's `Read`, `Glob` and `Grep` never asked. Now the agents are
set up to ask AMark about every command (Claude through `approve`, Codex with `approvalPolicy:
untrusted`, Gemini through AMark's admin policy) and this one check answers for all three. The
chat row shows the command and its output. A `Bash` call is in the tier only when all of this
holds:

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

Since a tier command asks nobody, the list is deliberately short and each rule above is a
reason not to widen it: what it admits is no more than the card-free file reads already give
(names, sizes and the first or last lines of files inside the chat's folder, and the history of
a repository the user trusted).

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
| Codex's commands and `view_image` (in its sandbox) | `deny` entries of the conversation's permission profile, whose name is new each time; a file change into these places is refused without a card (see "Codex (M8 P2)" above). Readable exception: the chat's own copy of the approval records (`policy/views/<name>`), not the shared store. |
| Gemini's own file tools and commands | The `sandbox-exec` profile around its whole process tree (see "ACP agents: Gemini" above), with the same readable exception; `fs/*` checks the same places in AMark. |
| Claude Code's own `Read`, `Glob`, `Grep` (pre-approved for any path) | Deny rules for every private place, passed as `--settings` (`agent/provider/claude.rs::private_settings`). Checked with Claude Code 2.1.333: also through a symlink, another letter case and a `Grep` from above. This part rests on Claude Code's rule matching. |

Captured pages are read only through the source tools, under the grant below.

Not covered: the user's other files stay readable to the agent anywhere on disk (as before); a hard
link to a private file (making one takes a shell); a shell the user approves; a tab that becomes
active between the check and the handler (the agent cannot make a private one active).

Tests: `private_data::tests`, `bridge/readBoundary.test.ts`, `guard::store::tests::nothing_is_proposed_for_amarks_own_files`, `agent::provider::claude::tests::args_include_required_flags`.

### Each agent's own folder is closed to the others (M8 review, R2)

Each agent program keeps its sign-in, settings and conversations in a folder of its own. With
three agents in one app, one agent's reading tools must not reach another's: seen in review,
Gemini's own read tool (no card) read `~/.codex/auth.json`, Codex's commands could read
`~/.gemini`, and Claude Code's pre-approved `Read` could read both.

**The places** (`private_data::agent_homes`; the documented locations and the variables that
move them):

| Agent | Places |
| --- | --- |
| Claude Code | `~/.claude`, `~/.claude.json` (and `.backup`), `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex`, `CODEX_HOME` |
| Gemini CLI | `~/.gemini`, `$GEMINI_CLI_HOME/.gemini`, and the Google credentials it signs in to Vertex AI with: `~/.config/gcloud/application_default_credentials.json`, the file `GOOGLE_APPLICATION_CREDENTIALS` names |

**One list, three boundaries** (`private_data::closed_to`, handed to every agent as
`SpawnRequest::private` beside AMark's own data):

| Agent | Closed to it | By |
| --- | --- | --- |
| Claude Code | Codex's and Gemini's places; of its own: `~/.claude.json` and `.credentials.json` (its tools have no use for them; its folder otherwise stays open, it keeps skills, plans and memory there) | deny rules for `Read` and `Edit` in `--settings` (as for AMark's data; rests on Claude Code's rule matching) |
| Codex | Claude's and Gemini's places; its own folder but for `skills`, `shell_snapshots`, `tmp`, `packages` (as before) | `deny` entries of the conversation's permission profile (Seatbelt) |
| Gemini CLI | Claude's and Codex's places; nothing of its own (the program reads its folder in the very process the sandbox is around) | the `sandbox-exec` profile, reading and writing |

**AMark's own tools reach none of them, whichever agent asks** (`Boundary::for_agents`):
the document, list, search, git and export tools (`bridge/scope.ts`, the walks of `list_files`
and `search_files`), the browser panel (no agent navigation to such a `file://` address, no
page tool on a tab that shows one), the files an ACP agent asks AMark for (`fs/*`), Codex's
file changes, the read-only tier and the cards. Asked of the file, not the spelling, as for
AMark's data. The refusal says so in a sentence.

**A chat whose folder lies inside another agent's own folder is not started** with that agent
(`private_data::folder_open_to`): everything in it would be closed to it. The sentence says
which folder and to choose another folder or that agent.

Checked: `private_data::tests::every_agents_own_folder_…`, `agent::parity::closed`
(the list per agent, Claude's `--settings` as the stub receives them), `acp::sandbox::tests`
(`sandbox-exec`: a file in another agent's folder, a link to it, `~/.claude.json`), the opt-in
`real_check_…` (`sandbox-exec` and `codex sandbox` 0.172: `cat` of each other agent's sign-in
file gives "Operation not permitted") and `real_gemini_with_a_scripted_model` (Gemini CLI
0.72.0: its own `read_file`, without a card, and an allowed `cat` of a stand-in Codex
`auth.json` both meet the sandbox).

Not covered: the Keychain (on a Mac Claude Code's sign-in is a Keychain item, and Codex and
Gemini can be set up to use it; an item is read through the system's service by a command such
as `security`, which is never in the read-only tier and has its elevated card); keys in
environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` are in every
agent's environment, as in any program the user starts); cloud credentials that are not an
agent's own (`~/.aws`, `~/.ssh`); Gemini CLI's own tools can read its own folder; a command the
user allows runs with the user's rights under Claude Code (no sandbox) and can read anything.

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
| 10 | Low | **MCP config folder in the temp directory.** `amark-<pid>` under `$TMPDIR` (per user on macOS, `/tmp` if unset): an existing folder or link under that name was used as it was. | Fixed | `agent/provider/child.rs::private_dir`: a real directory, owned by this user, 0700; files created `O_EXCL | O_NOFOLLOW` 0600; the stale-folder cleanup does not follow links | `agent::provider::claude::tests::mcp_config_folder_must_be_a_real_private_folder` |
| 11 | Low | **Database and app data folder were created with the default mode** (0644 / 0755; `~/Library/Application Support` is 0700 itself). Versions, chat transcripts and the trust flags are in it. | Fixed | `db/mod.rs::open`: folder 0700, database 0600 (also for an existing install) | `db::tests::the_database_and_its_folder_are_owner_only` |
| 12 | Low | **AMark's own environment variables reached the agent process**, among them `AMARK_MCP_INFO` (debug builds: the path of a file with a server token) and the other verification hooks. Seen in the real-app run. | Fixed | `agent/provider/child.rs::withheld_env`, applied in `child::command` (the three variables the `amark` command reads stay) | `agent::provider::child::tests::amarks_own_variables_do_not_reach_the_agent` |
| 13 | Low | **Dependencies.** `cargo audit`: six advisories for `zip` 4.6.1 (archive extraction, AES; AMark only rewrites the `.docx` it just made). `pnpm audit`: `katex` < 0.18.2 below `micromark-extension-math` (GHSA-238p-pmpm-9mq7, low; that copy is never run). | Fixed | `zip` 9; pnpm override `micromark-extension-math>katex` to 0.19 | `cargo audit`: no vulnerabilities, four "unmaintained" notices (`chrono`; `zbus_names`, `zvariant`, `zvariant_derive` are Linux-only dependencies of Tauri's dialog plugin). `pnpm audit`: none |
| 14 | High | **A browser approval could run in another tab than its card named** (M6 review). The tab of a call without `tab` was kept in a table keyed by tool + input for 15 minutes, while the card can be answered for 12 hours: a late answer ran the call in whatever tab was active then. Two chats asking for the same call replaced each other's entry. | Fixed | The tab (and the site it showed) is settled when the approval is asked for, shown on the card and carried by that approval itself: `agent/approvals.rs` (`Target`, `Grant.target`, `take_grant` returns it), `browser/mod.rs::approval_target` (replaces the pin table), `agent/manager.rs::request_approval`, `mcp/mod.rs` (`Access.target`, checked in `dispatch`). No timer is involved. A closed tab, or a tab that has moved to another site (unless the call itself loads a new address), fails the call with a message; it never runs elsewhere. "Always this session" for a browser call is for that tab and site. | `agent::approvals`: `two_chats_with_the_same_request_each_keep_the_tab_of_their_own_card`, `an_approved_call_runs_only_where_its_card_said`, `a_standing_rule_is_for_the_tab_and_site_of_the_card`, `a_card_may_be_answered_as_late_as_it_can_be_shown`; `browser::tests::an_approval_is_for_the_tab_that_was_active_when_it_was_asked_for`; real app (STATUS, "Review fixes (M6, security)") |
| 15 | High | **Browser tool results disclosed the address of a popup in a tab the agent may not read** (M6 review). Events were sentences in one log for the whole browser ("tab 2 opened a new tab 3: <full URL>"), every action result carried all of them since it started, and the redaction of finding 2 did not look at them. Same class, found in the audit of the other result fields: `browser_get_state` named the file, path and source host of downloads from such tabs (a residual risk until now). | Fixed | `browser/mod.rs`: structured `Event` (tab, site, description without anything a page chose, `detail`, `new_tab`, `url`); `events_since(mark, tab)` returns only the events of the operation's tab and of tabs it opened; downloads remember the site of their tab. `mcp/policy.rs::redact_pages` now also covers `events` and `downloads` (an entry in an unknown shape is dropped). | `browser::tests::a_result_gets_the_events_of_its_own_tab_and_of_the_tabs_it_opened`, `events_always_name_a_site`; `mcp::policy::tests::events_and_downloads_say_only_the_site_of_pages_the_agent_may_not_read`; real app |

### Looked at and left as it is

| Area | Why it holds |
| --- | --- |
| Raw HTML, `javascript:` links, SVG, Mermaid, KaTeX, chat Markdown in the app's webview | See "The app's own webview" above. Milkdown's link mark keeps only safe schemes (`sanitizeLinkHref`), a click in the editor does not navigate, Mod-click follows only anchors and Markdown files. |
| Token comparison | Fixed-time comparison against every issued token; tokens are 64 hex characters from two v4 UUIDs. |
| Request sizes | `rmcp` limits the body of `/mcp`; the CLI routes use axum's 2 MB default. Both are behind the token. |
| The agent process environment | Inherits the user's environment minus `CLAUDECODE` and AMark's own variables (finding 12); AMark puts no secret there. The token is in the 0600 config file given as `--mcp-config`, revoked when the process exits. |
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

## Findings of the M8 security round (more agents)

Checked against the code, the real `codex` 0.172 (a scratch `CODEX_HOME` whose `auth.json` links
to the user's, only read) and a scratch-installed Gemini CLI 0.72.0 with a scripted model.

| # | Severity | Finding | Status | Fix | Regression test |
| --- | --- | --- | --- | --- | --- |
| S1 | High | Gemini: the user's allow rules, `tools.allowed` or `yolo` let any command (`touch x`) and page fetch run without a request to AMark; a write still met AMark's `fs/*` check. | Fixed | AMark's rules in the admin tier (`--admin-policy`); no start without them | `provider::gemini::tests` (rules, arguments), `parity::gemini` (argv, stub reads the rules), opt-in `real_gemini_with_a_scripted_model` with such a home |
| S2 | High | Codex: an entry under the fixed profile name `amark` in the user's or a trusted project's `config.toml` reopened a file inside AMark's denied data. | Fixed | profile name new per conversation, checked in the answer | `codex::setup::tests`, `parity::codex::tests::a_conversation_set_up_otherwise_…`; `codex sandbox` |
| S3 | Medium | Codex (`on-request`) ran any command in its read-only sandbox unasked, and Gemini its own list (`cat`, `grep`, chains): wider than AMark's tier, and not the same as Claude. | Fixed | Codex `untrusted`; Gemini's shell rule; the tier decides for all (and runs without a card) | `parity::scenarios::shell_read_only_tier_and_an_elevated_command`, opt-in real Codex and Gemini tests |
| S4 | Medium | `.codex` was not a protected name, and `.env` (loaded by Gemini) was an ordinary file: an agent could write its next start's rules, hooks or model address under a turn-long write permission. | Fixed | `fsutil::SETTINGS_FOLDERS`, `cards::warning` | `cards::tests::settings_folders_are_known_…` |
| S5 | Medium | A pre-commit `amark check` run by Codex or Gemini could not read the approval store and refused every approved change (closed, but the feature was unusable). | Fixed (replaced by R3's copy per chat) | three store folders readable, nothing writable | `codex::setup::tests`, `acp::sandbox::tests`; real sandboxes with the real CLI |
| S6 | Low | The user's own `mcp_servers.amark` made Codex refuse the conversation with words about its configuration. | Fixed (a sentence) | `setup::OWN_SERVER` | `parity::codex::tests` |
| S7 | Low | The note added to Codex's turn after a refusal could carry line breaks and unbounded text from a file name the agent chose. | Fixed | `codex::steer_note` | `codex::tests::a_note_to_the_model_…` |
| S8 | Info | A web search asked for Claude and Gemini's stub, not for Codex or the real Gemini. | Fixed (no card for any) | `cards::web_search` in `request_approval` | `parity::scenarios::a_web_search_runs_without_a_card`, `cards::tests` |

Looked at and left as it is: user allow rules of Codex (they do not leave the sandbox, see "Codex
(M8 P2)", *Not covered*); a card whose client dropped the request without cancelling (see
*Consent paths*); a hard link
to a private file made before the agent started is readable (making one inside the sandbox is
refused); Gemini's 10-minute limit for one MCP call cannot be raised through ACP. (A link
swapped between a write's card and the write was left open here and is closed since: R4 below.
S5's three readable folders of the shared store are replaced by a copy per chat: R3 below.)

## Findings of the M8 review (security)

An independent review of the M8 code. Each finding was confirmed with a failing test before the
fix (R2 and R3 with the real sandboxes), all six are fixed. Checked with the real `codex` 0.172
(`codex sandbox`, and one conversation through the provider), a scratch-installed Gemini CLI
0.72.0 with a scripted model, and the real `amark` command line tool.

| # | Severity | Finding | Status | Fix | Regression test |
| --- | --- | --- | --- | --- | --- |
| R1 | High | Codex: a command's shell wrapper was recognised by the program's name alone and taken off before the read-only tier judged the rest, so `./sh -c 'ls -a'` ran a file of the project named `sh` without a card. | Fixed | only `/bin/sh`, `/bin/bash`, `/bin/zsh`, by exact path; else the whole line is judged and shown | `codex::events::tests::the_shell_wrapper_…`, `codex::requests::tests::a_command_approval_…`; real Codex conversation (`ls` behind `/bin/zsh -lc` still without a card) |
| R2 | High | Each agent's boundary closed AMark's data but not the other agents' own folders: Gemini's read tool (no card) read `~/.codex/auth.json`, Codex's commands `~/.gemini`, Claude's `Read` both; AMark's own reading tools and `fs/*` reached all three. | Fixed | one list of the agents' places; closed in Claude's deny rules, Codex's profile, the ACP sandbox and AMark's own tools ("Each agent's own folder is closed to the others") | `private_data::tests`, `parity::closed`, `acp::sandbox::tests`; real `sandbox-exec`, `codex sandbox`, real Gemini |
| R3 | High | The exception for `amark check` made the whole shared approval store readable in both sandboxes: approved text and paths of every project, to every program the agent started. | Fixed | the shared store is closed; a copy per chat with the records of its project only, named to the agent's process ("What a pre-commit check needs") | `guard::store::tests::a_chats_view_…`, `only_a_view_amark_made_…`, `parity::closed::every_agents_process_…`, `codex::setup::tests`; opt-in `real_check_…` with the real CLI in both real sandboxes |
| R4 | High | ACP: an approved write was held to its path and text only. A link swapped while the card waited carried the approved text to a file outside the folder, under a card that had said "inside" (the later write asked about AMark's data and the edit policy, not about folder and settings scope). The same window existed for Claude Code and Codex between card and answer. | Fixed | the approval is bound to the resolved file and what the card said; checked when the answer is given (all agents) and when AMark writes (ACP), written without following a new link | `parity::gemini::a_link_swapped_…`, `parity::closed::an_allowed_change_does_not_follow_a_link_…` (three stubs), `acp::files::tests::a_write_goes_to_the_file_…` |
| R5 | Medium | Protected settings folders were looked for only below the chat's folder: a chat opened in a project's `.codex` made `config.toml` ordinary, and a turn-long permission covered it. | Fixed | the whole resolved destination is looked at | `cards::tests::a_chat_opened_inside_a_settings_folder_…` |
| R6 | Medium | Gemini: `--extensions` and `--allowed-mcp-server-names` were left out silently when `--help` did not list them, and the check of a newer version did not require them. | Fixed | both required like `--admin-policy`, at the check and at every start, flags matched by exact name | `provider::gemini::tests`, `parity::gemini::a_gemini_without_the_isolation_flags_…`; real `gemini --help` 0.72.0 |

Left open after this round: see "Not covered" under "Each agent's own folder is closed to the
others" (Keychain, keys in the environment, Gemini's own folder to its own tools) and under
"What a pre-commit check needs". Claude Code's part of R2 rests on its deny-rule matching and
was run against the stub only (a real `claude` run would write into `~/.claude`).

## M9 phase 3: what moved near consent

The server side of consent is as it was: `agent/approvals.rs`, the cards' facts and rules, the
answers and how long a card waits are untouched. What changed is where AMark draws a card, what it
draws in the page, and how the keyboard moves. For review:

**Where a request stands** (`features/chat/placement.ts`, `requests.ts`, `RequestCards.tsx`)
- Each waiting request has one place: under the page in the Web pane (click, type, choose, key or
  JavaScript, about the tab on screen, with the page not covered by a captured copy), else the top
  of the margin's lane, else a marker on the margin's strip that opens the card as a popover, and in
  focus mode a popover under the title bar's chip. The transcript shows no card, only the way to it.
- A place draws its cards only while it is on screen, so a card that cannot be seen does not exist
  to the keyboard. Escape in the chat still declines the oldest request of the shown chat, but only
  when its card is on screen; otherwise the first Escape brings it into sight and answers nothing.
- The popovers close without answering on a click or a focus elsewhere.
- The old-version view takes Escape before anyone else; it now leaves a request card's Escape
  ("Deny") to the card (`versions/VersionPane.tsx`).
- Cards of every chat are placed; one of another chat says which chat asks.
- Cards can change places by what is on screen, and what is on screen can be changed by an agent
  (a tab switch, `set_panels`). Against an answer aimed at another card: the 500 ms key guard starts
  again whenever a card takes the focus (it now says "Keys work in a moment."), and a mouse click on
  an answer is ignored for 500 ms after the card appeared or the cards beside it changed. A card
  that held the keyboard and is drawn elsewhere keeps it.
  *Corrected by the M9 review (M2, M3):* as written in phase 3 this did not cover movement. The
  window started only when a card was drawn anew or the list of cards beside it changed; a card
  that moved with its container (the lane sliding after `set_panels`, a download or sign-in row
  pushing the cards under the page down) kept taking clicks, and an open popover could end up
  under the native page and still take ⌘↵. The guard now follows the card's rectangle; see
  "M9 review fixes" below.
- The region under the page takes at most 55 % of the pane, gives way in a low window and scrolls;
  the page's slot never drops below 96 px (a slot without height would leave the native view, which
  paints above all HTML, where it was).

**In the page** (`browser/agent.js`)
- Beside the outline, a label says "agent wants to click / type / choose / press a key". It is a hint
  and nothing more: no listener, `pointer-events: none`, words from a fixed table (nothing of the
  call is written into the page), in a closed shadow tree on an element beside `body`, placed so that
  it never covers the target, or not drawn. Consent is only ever AMark's own HTML, outside the page's
  rectangle; nothing in a page reaches AMark's IPC.
- The page learns something it could only infer before: an element AMark added says that a question
  about an element is pending. (The outline's animation was already visible to a page through
  `getAnimations()`.) The page can hide, move or remove the label, and can imitate a card inside its
  own rectangle; clicking such an imitation answers nothing.
- The probe that decides whether a real input arrived ignores changes of AMark's own label: its
  coming, going and moving, never a change the page makes. *Corrected by the M9 review (L4):* in
  phase 3 `pagesOwn` ignored every change of the label, the page's own included; it now tells them
  apart (`own` in `agent.js`).

**Keyboard**
- Enter in the address bar and "Focus page" (⌥⌘↓) make the page the window's first responder
  (`browser_focus_page`). After Enter this happens only once the page is on screen and only if the
  user has done nothing else meanwhile: a keystroke, a click or a focus elsewhere calls it off.
- F6 / ⇧F6 in a page are taken by the app's event monitor before the page sees them
  (`browser/events.rs`), so no page can keep the keyboard. Keys the agent sends do not pass that
  monitor. The sign-in fields are still never focused by AMark.

**The user's own actions that write or send**
- "Cite" and "Pick a captured page" are the user's edits. Only a quote that `sources_check_quote`
  finds in the captured text is written, through the citation code (page text is escaped there and
  drawn as text in the picker). Captures made by the agent are listed as such.
- "Ask agent" attaches the selected text as the "Selection" button did; "Ask agent to find a source"
  writes the same message as "Ask agent to fix" did into the box, and the user sends it.
- "Live page" loads the captured address in a tab of its own, as "Open live page" did (a user
  navigation, so the site counts as opened). The rows above it go when that tab leaves the site
  (an origin since the M9 review, L3; phase 3 compared host names).
- Focus mode is not ended by an agent that shows the browser, except when the page has never had a
  place on screen in this window (none could be made then). The margin now opens by itself for a
  waiting request unless the user set it to a strip.

## M9 review fixes

The security review of M9 found three ways around a card (M1 to M3) and five places where what
the user is shown said less than what happens (L1 to L5). Finding, fix, test:

| | Finding | Fix | Test |
| --- | --- | --- | --- |
| M1 | ⌥Enter and Format > Follow Link on a web link of a document went through `browser_navigate`, which marks the site "opened by the user". The link's text is whoever wrote it (an agent, perhaps) and the Formatted view hides the address: one keystroke gave the agent a site it could then navigate to, and download from, without a card. | A command of its own, `browser_follow_link`, which never calls `mark_visited`. The destination is judged like a navigation of the agent (`link_destination` → `mcp::policy::nav_decision`): a site the panel has not shown, or an address with a long path, query or fragment, is asked about first in a dialog that names the host as AMark's URL parser reads it (not a name before an `@`) and the address (shown up to its first 300 characters, followed by its length: the native dialog cannot scroll; corrected in round 2); otherwise a notice says the host as the page opens. Rust refuses an unconfirmed follow of such an address. The tab counts as driven by the agent until the user touches the page, so a download the link starts is judged like one of the agent. Only `http(s)` addresses; a link is never turned into a search. ⌘-click and the link tooltip only ever follow headings and files (`links/clicks.ts`); a web address in the tooltip goes to the default browser (`window.rs`, `on_new_window`), not to the panel. | `browser::tests::a_document_link_is_judged_like_an_agent_navigation`; `links/keyFollow.test.ts` ("a web link of a document") |
| M2 | The 500 ms click guard started only when a card was drawn anew or the list beside it changed. A card that moved with its container was not covered: the lane sliding after `set_panels`, rows above the page pushing the cards under it. No test exercised `movedAt`. | The guard follows geometry (`chat/cardGuard.ts`): each card reads its rectangle on every frame and again at the moment of a click or key, and the window starts again whenever it changed. Any change of what the shell shows (the fit, the active browser tab) and every `set_panels` call starts it for all cards, also where a rectangle happens to be the same. The same window now holds for keys. The card's own "Keys work in a moment." line is not taken for a move. | `chat/cardGuard.test.tsx` |
| M3 | A request popover was placed once and on window resize, and did not register as an overlay: after a layout change it could lie under the native page (which paints above all HTML) and still take ⌘↵. | The popover registers with `useOverlayGuard`, so the page gives way to its still image for as long as it is open; it follows its anchor frame by frame and closes when the anchor is gone; its cards start their guard again when they have moved (M2). | `chat/placement.test.tsx` ("hides the native page while the popover is open…", "closes the popover when its anchor is gone…") |
| L1 | "Always in this chat" on a card of another chat named the wrong chat. | Such a card says "Always in the chat “name”", and "delete that chat" for how long it lasts. | `chat/cardGuard.test.tsx` ("names the chat it is granted to") |
| L2 | The attachment of "Ask about a change" carried the agent's recorded reason as a plain sentence, and a long attachment was cut at the end, which could cut off the closing instruction and the key. The field did not say which chat receives the question. | The reason is fenced, cut at 500 characters and introduced as text that is not an instruction. Too long an attachment is shortened inside the Before / After fences; the closing lines always arrive whole. Under the field: "Goes to the chat “name”" or "Starts a new chat". | `review/ask.test.ts` ("fences and clips the recorded reason…", "says which chat a question goes to") |
| L3 | Next to "verified", the Sources list and the viewer showed the title the footnote gives (text of the document). `elsewhere` compared host names, so another port or scheme of the cited host counted as the same site. `openLive` opened a tab and then navigated "the active tab". | The viewer's bar shows the captured page's own title, and "cited as “…”" where the footnote's differs; a card in the list then says what the captured page calls itself (`titleDiffers`). `elsewhere` compares origins, with the one exception the navigation policy also makes (`http` → `https`, with or without `www.`). `browser_navigate` takes the tab's id, and the viewer passes the id of the tab it opened. | `sources/status.test.ts`, `sources/statusCards.test.tsx` ("says the captured page's own title…"), `sources/SourceViewer.test.tsx` ("takes another port…"), `sources/viewerStore.test.ts` ("opens a new tab…") |
| L4 | The in-page label set its properties one by one, once; a page could add its own and keep the label over another element. `pagesOwn` ignored the page's own changes of the label. The label was in screenshots taken while a card waited. | On every look (scroll, resize, every 400 ms) the label's whole `style` is written anew if anything touched it; then its rectangle is measured, and a label that is not where AMark put it, covers the element, or was moved in the page's tree is taken away for good (the outline stays). AMark's own writes are taken out of the probe's observer as they are made (`own`), so every other record about the label counts as the page's change. While any mark is out, a screenshot hides the labels for the moment of the picture (`hints`; they come back by themselves after 3 s if nobody says so). | `browser/agent.test.ts` ("writes its whole style anew…", "goes away when it does not stand where AMark put it…", "is never drawn over the element…", "stays out of a picture…", "counts what the page does to the label…") |
| L5 | Review > Agent Mode acted on the active document without naming it; an agent can switch tabs while the menu is open. | The submenu's first line names the active document and its mode and follows a tab switch (`set_menu_label`, which can only write lines that do nothing). The document is taken once, when the item is chosen; a change that gives the agent more room (an unknown mode counts as the strictest) is asked about first with the file's name, and the answer applies to that document, whatever tab is active by then. A notice names the file afterwards. | `policy/menuMode.test.ts`; `window::tests::the_agent_mode_menu_names_its_document_on_a_line_that_does_nothing` |

What stays as it is, on purpose:

- A followed link does not make its site "visited" even after the user said yes in the dialog: the
  yes is for this one page. The agent's own later navigation there asks on a card, as before.
- AMark cannot learn when the native menu opens (the menu is built once, in Rust), so "the
  document when the menu opened" is replaced by the line that names the document at every moment
  and the question that names it once more before anything gets looser. Making a mode stricter
  needs no question; the notice says which file it was.
- The label is hidden from screenshots on a best-effort basis: a page that does not answer within
  400 ms is photographed as it is. The text snapshot and a capture's text never contained it.
- The frame-by-frame reading of a card's rectangle runs only while a card waits.

## M9 review fixes, round 2

A re-check of the fixes above. The findings that touch what the user is shown or asked:

| | Finding | Fix | Test |
| --- | --- | --- | --- |
| 4 | M2 was not whole: a card button pressed from the keyboard (a `click` without a mouse) was taken at once, and every `set_panels` call started the window again, so an agent calling it with nothing to change, over and over, could keep a card that stood still from ever being answered. | Every way of pressing a card's button waits for the card to stand still; a keyboard press also waits as long after the focus came in as a key does. `set_panels` starts the window again only when what is shown changed (the fit or the side view); a call that changes nothing does nothing to the cards. | `chat/cardGuard.test.tsx` ("round 2, 4" tests) |
| 6 | L3 was not whole: the Sources list still headed a card with the footnote's title beside "verified", the "calls itself" line stayed silent when one title contained the other, and the viewer showed the footnote's title when the capture had none. | Beside the verification mark stands only what the capture says: its own title, else its own address (`capturedName`). The document's wording is shown on its own as "cited as “…”" whenever its words differ, also when it is part of the captured title. | `sources/statusCards.test.tsx`, `sources/SourceViewer.test.tsx`, `sources/status.test.ts` |
| 7 | The source bar (which speaks for the cited site) could stay over another tab when the active tab changed while the live tab was being opened. | Switches made while opening are noted and reconciled when the tab is there: if another tab is in front, the viewer closes. | `sources/viewerStore.test.ts` ("round 2, 7" tests) |
| 8 | L5 named the file by its base name only: two open `notes.md` read the same in the menu and in the question that asks before the agent gets more room. | The menu line, the question and the notice name the file by as much of its path as tells it from the other open documents with the same name. | `policy/menuMode.test.ts` ("round 2, 8") |
| 10 | L4: two screenshots at once shared one flag; the first to finish brought the label back while the second was still taking its picture. | The page script counts the pictures under way and shows the labels again when the last one is done (still at most 3 s after the last hide). | `browser/agent.test.ts` ("round 2, 10") |
| 11 | M1's row said the dialog shows the whole address; it is clipped at 300 characters. | The row says what is shown. The host, which decides the site, is always shown whole. | – |

Also in this round, not security findings but the same kind of care: Reject all is bound to the
document it was asked about and names it, and in audit mode commits only the changes its
confirmation showed; an old version on screen also stops Find & Replace and review Undo; identical
edits no longer swap Ask threads. See "M9 review fixes, round 2" in `docs/DEVLOG.md`.

## How to check

- `pnpm typecheck && pnpm lint && pnpm test`
- `cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test` (set `AMARK_PANDOC`
  for the export tests)
- `cargo audit` (in `src-tauri`), `pnpm audit`
- The real agents (opt-in, in `src-tauri`): `AMARK_REAL_GEMINI=<gemini> cargo test real_gemini --
  --ignored` (no account: a scripted model) and `AMARK_REAL_CODEX_HOME=<scratch folder with a
  link to auth.json> cargo test real_codex -- --ignored` (one turn on the account); the real
  `amark` tool in both real sandboxes, no account: `AMARK_REAL_CLI=<target>/debug/amark-cli
  AMARK_REAL_CODEX=<codex> cargo test real_check -- --ignored --nocapture`.
- Real app: a driver script, local test pages and a stand-in `claude` (kept on the build machine, not in
  the repository); see "M6 Security" in `docs/DEVLOG.md`. Findings 14 and 15 had a second run (two
  chats, tab switches, a closed tab, a concurrent popup).

A writing tool aimed at a file outside the agent's scope is refused before the file is opened
(`bridge/scope.ts::preflightAgentWrite`, called from the bridge dispatcher), so a refused call
leaves no tab and no entry in the recent files.

### M9 review fixes, round 3

- **Card guard:** an agent's `set_panels` that only switches the tab of a hidden side panel no longer counts as a change on screen, so repeating it cannot keep a still card from being answered.
- **Page labels in screenshots:** each screenshot holds the labels out of sight under its own id and releases only that hold; a late screenshot can no longer bring the labels back while another is being taken.

## M9 fixes from phase 6: what a review decision applies to

Found while recording the README media: an agent's footnote reference written right next to a
pending change from outside AMark became part of that change. Rejecting the outside change also
removed the agent's reference; accepting it accepted the agent's text with it, under the outside
change's "Not approved" label. A decision applied to text the user had not been shown as part of it.

The rule since round 2 of these fixes: **a decision changes exactly what the user saw and chose,
never less and never more, and never changes who a remaining change is attributed to.** Where AMark
cannot prove who did what, it shows one change with all its writers ("mixed"), as before.

What a decision applies to now:

- **Edits of different writers are split only where the record proves it.** The provenance record
  (`review/lanes.ts`) keeps, with every removal, the baseline text it removed (a replacement records
  its removal too). `computeChanges` reads the current text back into the baseline from that record:
  baseline characters, removals and each writer's new text. Only when that gives the baseline exactly
  are the edits of different writers (you, outside AMark, and each agent edit with its own reason)
  separate changes, each with exactly its own old and new text, so accepting or rejecting one leaves
  the other's text and writer as they are. Otherwise (a record stored before the removed text was
  kept, or one that no longer matches) nothing is split: the changes are the diff's, each with all
  the writers in its range. When a writer replaces another writer's whole replacement, the removal
  goes with the later writer. Whether a change is cosmetic (hidden) is decided on the whole edit
  before it is split, so a punctuation-only piece is never hidden while the piece beside it removes
  words.
- **A footnote is decided whole, only when that is certain** (`review/footnotes.ts`, from the parsed
  baseline and text, so a `[^x]` in a code block is no footnote). A change that adds a footnote
  reference and a change that adds its definition are decided together only when: one writer made
  both (the same agent edit, not just "an agent"); the label is nowhere in the baseline; every
  reference to and definition of the label lies whole inside these changes (another writer's words in
  the definition, or another reference elsewhere, and they are not paired); and the changes that come
  along are nothing but references or nothing but definitions. So accepting a typo fix next to an old
  reference never accepts another edit's definition, and two references to one new note are decided
  with their definition, all three, so none is left without the other.
- **The extra decision is shown before it is made.** The card says "Also decides A7: the other half
  of its footnote", and its buttons are named "Accept A1 and A7"; selecting the change frames its
  partner too (dashed). The Undo offer names both ("Accepted A1 and A7"); Accept block, Accept and
  Reject of what the bar showed name what they took along and count it. The agent's `list_changes`
  gives `decided_with`, `accept_change` / `reject_change` answer with both ids, and a rejection proposed
  in `propose` mode names both.
- **Decisions are applied exactly.** Several changes are applied right to left, and at one place
  (two insertions, or an insertion beside a replacement) the later one first, so the baseline after
  Accept block is the text that was shown. A rejection settles the record change by change (the
  restored text is the baseline's, the other changes keep their writers) instead of attributing the
  whole step by a diff. An audit rejection decides the whole set once and uses it for the commit, the
  uncommitted fallback, the ledger and the count.
- **Damaged records**: stored lanes are checked entry by entry; a bad entry is dropped, the rest kept.

Tests: `review/round2.test.ts`, `review/writers.test.ts`, `review/service.test.ts` ("M9 fixes from
phase 6, 1", "… round 2 …"), `review/auditService.test.ts` ("… round 2, C10 …"),
`review/formattedPlugin.test.ts` ("M9 fixes from phase 6, round 2").

### Round 3: two rules, checked by a fuzz run

Round 3 states the rule above as two invariants and checks them with a property test
(`review/fuzz.test.ts`, which writes random sessions of you, outside AMark and two agent edits, and
keeps the truth character by character beside the record) and with the reproductions of the reviews
(`review/round3.test.ts`):

- **R1, fail closed on authorship.** No text is labelled You unless the record proves you wrote it.
  A change the record cannot prove (an older record without the removed text, one that no longer
  fits the text, or text whose lane is `unknown`) is shown as "Writer not known" with every writer
  its range holds, and the agent tools mark it `writer_not_known`. Text an editor's own Undo or Redo
  puts back, and text an Undo of a decision restores when the record of what happened since is lost,
  is recorded as `unknown`: it can be anyone's.
- **R2, a decision touches only its own change.** After one Accept or Reject (with the other half of
  its footnote), every other change keeps its writer, its old text and its new text. A removal
  records the lanes of other writers' pending text it took out (`took`), so a deletion inside
  someone else's text leaves a trace and the result is both of theirs; a coarse rewrite is cut
  around another writer's text it kept whole; each removal belongs to exactly one change and is
  settled only by it.
- **What was decided is what was shown.** Every decision carries fingerprints of the changes the
  user (or the agent, from `list_changes`) saw: writer, place, old and new text. When the list has
  changed meanwhile, the decision is refused ("changed while you were deciding") instead of being
  applied to something else. This holds for a card, Accept block, Accept and Reject of what the bar
  showed, the agent tools and the audit rejection; the audit's uncommitted fallback re-checks the set
  and reports the number of changes it really rejected.
- **A decision never leaves half a footnote.** Pairing needs the same agent edit: every agent edit
  has its own id, and a plain `agent` lane (no edit id) never pairs. Where a decision would still
  leave a reference without its definition or a definition without a reference, it is refused, and
  the message names the change to decide with it. *(Replaced in round 4: footnotes warn, never
  refuse; rename pairing is gone. See below.)*
- **The extra decision is said in words before the click**: the card's buttons read "Accept A1 and
  A7" / "Reject A1 and A7", Accept block reads "Accept block with A7", and an audit rejection's notice
  says "Rejected A1 with A7 (the other half of its footnote)".

Tests: `review/round3.test.ts`, `review/fuzz.test.ts` (1,500 sessions in the suite; 2,000,000 run
once for this round), `review/service.test.ts` ("round 3"), `review/auditService.test.ts` ("round 3"),
`editor/undoOrigin.test.ts`, `bridge/policyGate.test.ts`.

### Round 4: simpler, and footnotes never lock you out

- **Footnotes warn, never refuse.** A reference without its definition is a flaw in the text, not a
  danger, so it never stops a decision. Reject is applied and says what it left behind ("[^a] now
  has no definition", "the definition of [^a] now has nothing referring to it"), in the toast, the
  Undo offer and the agent's answer ("Note: …"). Accept is applied too, with the same words about the
  accepted text; where accepting other changes as well would make the footnote whole, the card offers
  that as its own button ("Accept A1 and A2"). Accept block, Accept and Reject of what the bar showed,
  Reject all and the audit rejection warn the same way. Only a reference and a definition added by the
  same agent edit are still decided together (as before). A footnote label renamed by one edit is no
  longer paired (it paired an unrelated `Bad` → `Good` on the same line). `[^x]` in inline code or a
  code block is no footnote.
- **Nothing that changes words is hidden.** A difference is cosmetic only when the sequence of
  words and numbers is the same, sentence punctuation included: joining or splitting words or
  numbers (`not able` → `notable`, `10-20` → `1020`, `5 000` → `5000`) and a sign on a number
  (`500` → `-500`, `100` → `>100`, `A-B` → `A+B`) are shown. Changed list or heading markers are shown.
- **R1 needs proof for insertions too**: a change the record does not prove (here, an insertion
  over a record that does not read back) is "Writer not known" even when it removes nothing.
- **One writer's edit is shown whole, as the record holds it.** The display no longer re-diffs an
  edit into smaller pieces and rewrites the record to match, so what is decided is the record's own
  piece and nothing has to be rewritten. Both diffs anchor on lines and words that occur once on
  each side before a character diff, so a big rewrite keeps an untouched paragraph its own writer's.
- **What was decided is what was shown, also for Reject all and the agent.** Reject all checks the
  changes against the list captured when its dialog opened, footnote partners included. An agent
  change id names the `list_changes` call it came from (`ch3-ab12@s7`), so a second chat listing the
  same document cannot change what the first one's ids mean; an id from an unknown list is refused.
  The audit fallback matches identical fingerprints one to one, in order, and rejects nothing when
  the numbers differ.
- **An editor Undo or Redo back to a text already seen** (with the same baseline) gets the record
  that text had, so your own typing undone and typed again stays yours, and an agent edit redone is
  the agent's. Undo back to the baseline leaves no changes. Any other text an Undo puts back stays
  "Writer not known".
- **R2 is checked by replay** (`review/invariants.ts`): each change is the operation of one writer
  (full writer key) on the baseline; after a decision, the remaining operations must be the ones
  before it without the decided ones, in the same order, however they are cut. A punctuation mark
  moved to another change, words reordered or text passed to another agent call are caught (the
  previous check, which compared letters, missed all three).

Tests: `review/round4.test.ts`, `review/service.test.ts` ("round 4"), `bridge/policyGate.test.ts`
("round 4"), `review/fuzz.test.ts` (now with joined and split words, numbers and signs; 1,000,000
sessions run once for this round).

### Round 5: never show less than main

The rule of this round: **anything main listed is listed.** Where in doubt, the conservative choice.

- **Only spacing and pure formatting are hidden.** Round 4 counted the characters it knew to matter;
  round 5 counts every character but spacing, except a short list of formatting marks: `*` and `_`
  used as emphasis, backticks, link brackets `[` `]`, and the mark that starts a line (bullet,
  number, heading, quote), which is compared on its own, on the first line too. Invisible and
  direction characters (zero-width space, word joiner, soft hyphen, RLO / PDF, U+FEFF, U+034F) are
  never spacing. `~~` and `|` count. Nothing in or beside code (inline, fenced or indented) is hidden.
  And main's own rule (`normalizeCosmetic`) must agree as well, so no difference main showed can be
  hidden. Of the 102 cases of the re-check (Fable), the branch hides only `**not**` → `not` and the
  three known limits below; main hid 38 of them, and none that main showed is hidden.
- **An Undo gives back a record only when it is sure.** The editor's Undo / Redo back to a text gets
  the record that text had only within one baseline generation (every change of the baseline starts
  a new one: accept, Accept all, a baseline set or brought back, an audit refresh, the Undo of an
  accept), and only when that text was only ever seen with one record. Agent text rejected and then
  typed by you, then both undone, is "Writer not known", not yours. About 20 MB of texts are kept
  per document.
- **An agent's change id must name its list.** A bare id (`ch3-ab12`), or one of a list AMark no
  longer keeps (200 lists), is refused with "Call list_changes again". Lists are named by random
  tokens, so another chat cannot guess or reuse one. The tool's description no longer promises ids
  valid until the document changes.
- **A long rewrite stays one change per paragraph.** The record's diff compares lines first and
  words inside each changed block (main and the branch both give 3, 12, 48 and 96 changes for 3, 12,
  48 and 96 rewritten paragraphs; the branch gave 1 for 48). A large change that is mostly the same
  text says its few changed words on the card ("In words: removes “not”"); an agent call's insertion
  right where another call removed text is compared with that text. This is display only: what is
  decided is still the change as recorded.
- **"Accept A1 and A2" only takes footnote halves along.** It is offered only when every other
  change it takes is nothing but references or definitions (a definition's own line); the card says
  before the click what it also accepts, and selecting the change frames those too. A renamed label
  (`[^old]` → `[^new]` in both places) warns and offers the joint accept: a change's labels are read
  from the footnote marks it is in, not from a `[^` in its text.
- **Every agent answer says what a footnote is left with**: `accept_all`, `reject_all` and the
  descriptions of proposed rejections too ("[^n] would then have no definition").

**Known limits** (also in `docs/STATUS.md`): splitting or joining paragraphs, and a no-break or
ideographic space swapped for a space, are spacing and stay hidden, as on main. The approval card
of `accept_change` does not name the change (as on main). A removal that takes another writer's
text stays one change of both (fail closed).

Tests: `review/round5.test.ts`, `review/service.test.ts` ("round 5"), `review/formattedPlugin.test.ts`
("round 5"), `bridge/policyGate.test.ts` ("round 5"), `mcp::registry::tests::list_changes_promises_no_plain_ids`,
`review/fuzz.test.ts` (with symbols, quotes, invisible and direction characters).

### Round 6: two simple rules in place of heuristics

Round 5 still hid an agent's meaning where its list of formatting marks guessed wrong (a nested
bullet joined into a minus sign, `Free shipping*`, `__init__`, `items[0]`, `- [ ] paid`, a link
made or unlinked, a fence holding `~~~literal`), and an Undo could still give agent text to you
when the cache had only your record of that text. Round 6 replaces both heuristics with rules.

- **Rule C: a change by anyone but you is never hidden.** Agent, outside, Writer not known and mixed
  changes are hidden only when they differ in spaces or tabs at the ends of lines and in nothing
  else: the same line breaks, the same indents, every other character the same, and no hard line
  break (two spaces before a line that goes on) made or removed. The round-5 judgement of spacing
  and formatting applies only to a change the record proves is yours alone, where it hides the
  noise of your own editing and of saving. Of the 110 cases of the round-5 re-check (Fable), an
  agent's version of every one is shown (main hid 81). The fuzz run checks it against the truth:
  any hidden change another writer had a hand in must differ only in that spacing.
- **Rule U: an editor Undo or Redo never gives text to you.** The record an Undo brings back (a
  text seen before in the same baseline generation, with one record only) has every part that was
  yours turned into Writer not known; text equal to the baseline has no changes; anything else it
  puts back is Writer not known. Undoing and redoing your own typing therefore shows Writer not
  known; that is the price of never showing an agent's text as yours (agent `Claim.` with the
  baseline set away and back, or with its record pushed out of the cache, then typed again by you
  and undone twice).
- **A large change says how it differs from the baseline.** Every insertion or replacement of 60
  characters or more by anyone but you lists the differences between the baseline and the text,
  cut as main cuts them, that overlap or touch it ("Against the baseline: removes not"), however
  many agent calls removed and put back the text. More than 12 are counted ("Differs from the
  baseline in N places; the first 12"); text equal to the baseline says so; never nothing. Each
  piece is its own marked element (no quotes the agent's text could close), cut after 40
  characters with how many more there were.
- **"Accept A1 and A2" counts only real definitions.** A `[^q]:` in a sentence or a heading is a
  reference, not a definition (a definition starts its line, indented three spaces at most), so it
  offers no joint accept; the card names the other half's writer ("Also accepts A2 (Agent)").

Tests: `review/round6.test.ts`, `review/service.test.ts` ("round 6"), `review/fuzz.test.ts` (rule C
against the truth).

### Round 7: never You for text you did not type; In words never omits, never overstates

Rule C trusts what the record proves is yours, so every way text reached the record as yours
without your typing it was closed. Where who wrote something cannot be told, it is Writer not
known.

- **A restore is not yours.** An agent's `restore_version` is that call's own edit; a restore by you
  (a version or a git commit's text) is Writer not known (or, when the record holds that very text
  in this baseline generation, the writers it proves, never You). Edit, save a version, reject all,
  restore: the agent's text comes back as the agent's, shown.
- **An agent's insertion at the cursor in the Formatted view is the agent's**: the editor reports it
  at once, under the agent's lane, and your typing before it is reported first as yours.
- **Text that changed while the review loaded is Writer not known.**
- **The Undo of a decision** gives your text back as yours only when nothing was written since the
  decision; otherwise what it would give to you is Writer not known (an agent took your sentence out
  and put it back: not yours).
- **The Undo offer of a citation** puts text back as Writer not known, or as its proven writer.
- **In words lists every difference** (12 at first, "Show all N" for the rest, in the card), also for
  a change under 60 characters whenever the differences around it are more than the change itself
  (a paragraph put back in short pieces), and on a selected row of a grouped card. It **never names
  another writer's text**: only the change's own and the baseline's characters (another's are "…").
  Direction and invisible characters are shown as `⟨U+XXXX⟩`, each side isolated (`unicode-bidi:
  isolate`), so an agent's text cannot turn the card's words around.
- **"Accept A1 and A2" counts only a definition the Markdown parser finds** (not one in an HTML
  comment or a fence).

**Known limits** (as on main, not worse): the Formatted editor re-serialises structure an agent
wrote when you type beside it (a `[Terms]: url` definition inlined into a link, `---` under a
paragraph making a heading, `www.` autolinked), recorded as your keystroke; pasted text is the
paster's; an agent's trailing spaces in a fence's info string or a table row are hidden (spacing at
line ends, rule C); a paragraph moved elsewhere is one long piece in In words.

- **Final check:** "nothing written since" is decided by a per-document write counter, not by
  comparing states, so an agent that brings the record back to exactly how the decision left it
  (take your sentence out, put it back, `accept_all`) still makes the Undo give Writer not known. A
  `[^x]` inside an HTML comment is no footnote mark (no joint accept, no warning).
  In words never clips the old side (baseline text), so a word replaced across two agent calls is
  still named; a lone carriage return ends a footnote definition's line; blank-looking characters
  (Hangul fillers, Braille blank, variation selectors, control characters) are escaped too.

Tests: `review/round7.test.ts`, `review/round7Formatted.test.ts`, `review/service.test.ts` ("round
7"), `bridge/policyGate.test.ts` ("round 7").
