# M9: Review in the margin (design A)

The design comes from a Claude Design session by the author, "AMark – dokument, agent og gjennomgang".

- `boards/` holds the 27 boards (static HTML that opens in a browser).
- `boards/amark.css` holds the shared vocabulary of the boards.
- `boards/canvas.json` holds the original notes, in Norwegian.
- `png/` holds a 1440×900 render of each board; A4, A8 and A9 are 1280×800.

This file is the spec: it holds the rules from the notes, translated, plus the choices made while building. Where a board and this file disagree, this file wins. Where this file says nothing, the board wins.

## Priorities (from the notes, in order)

1. **The Markdown document is always visible.** Its reading column (default 640 px; the Reading settings still apply) is never squeezed.
2. **Review and approval.**
   - Progress ("1 of 10 decided") and "Accept remaining" sit fixed above the document.
   - The margin can shrink to markers but never disappears.
3. **Browser and sources: one pane on the right** (600 px; 508 px at 1280).
   - A click on a citation opens "Captured copy" with the quote marked (A5/A6).
   - When the agent acts in a page, its request sits in that same pane, next to the page (A6/A7).
4. **Chat: one line under the document.**
   - It grows while the agent works (A2). It moves to the pane when you want the whole conversation (A16).

When space runs out, the order is:
1. Chat collapses to its one line first.
2. The file tree closes.
3. The margin becomes a 56 px strip of markers, and the selected card becomes a popover.
4. The document column is never given up.

When the Web or Sources pane opens, the tree closes and the margin becomes the strip. Today's `panelFit` order (drawer → sidebar → browser → chat) is replaced by this one.

**Widths:**

| Window width | Rail | Tree | Margin | Pane |
|---|---|---|---|---|
| 1440 | 48 | 200 | 300 | 600 |
| 1280 | 48 | 180 | 264, only the selected card expanded (A4) | 508 |
| under about 1100 | 48 | closed first | strip; selected card as a popover | — |

## Window

**Title bar (44 px).** It is a macOS overlay title bar with the traffic lights. In order, it holds:
- the document tabs, each with its save state written inline ("saved", "saving", "conflict")
- the "Waiting for you" chip, shown only when a request waits
- the panel switches, `[Sidebar] [Margin N] [Web] [Chat]`, with N the open-item count
- `Formatted | Source`
- `Export`

**Left side.** An icon rail (48 px) with Files, Search, Outline and Versions, and a 200 px side panel for the chosen one.
- **Files:** each file shows its agent mode as a tag (D/A/P/C) and its count of open items. A legend sits at the bottom ("D direct · A audit · P propose · C comment").
  - "All files | To review N" switch (A8, A18).
  - Changed files (git) with letter plus word (A18).
- **Search:** folder search. A hit inside a pending change or proposal carries that item's tag (A19).
- **Outline:** during a review, each heading shows how many items sit under it (A20).
- **Versions:** it replaces the drawer tab (A10). It holds:
  - the saved versions, with "Save version ⌘S" and an optional name
  - the file's git state and commit list
  - Blame and Full history

**The drawer is removed.**
- Versions moves to the rail.
- Review moves to the review bar and the margin.
- Sources moves to the pane.

**Above the document: at most three bars (A13).**
1. Notices. One is shown and the rest are counted ("+1 notice"). The broken-policy alert is one of them.
2. The review bar when a review is open, otherwise the formatting bar.
3. Find and replace, only while it is open.
- Front matter becomes a collapsed line inside the document.
- A blocked remote image is resolved where the image stands ("Allow host").

**Formatting bar (A14)**, shown when no review is open:
- Heading, B, I, S, `<>`, Link, Image, Comment, Cite, More
- the Agent mode menu, "D Agent: Direct", on the right

The Agent mode menu shows all four modes, each with its one-line description, and why the current mode applies.

**Review bar (A3)**, which takes the formatting bar's place during a review:
- `n / N` with ↑ and ↓
- per-author counts as tags (A 7, Y 2, O 1, C 3)
- "x of N decided" with a meter
- "Accept remaining N" (primary), "Reject all"
- the baseline button ("vs first opened"), which opens **Review options**
- the last action with Undo, at the right

During a review, formatting is reached from the selection menu, "/", the Format menu and the shortcuts.

**Review options popover (A19):**
- Compare with: First opened, This moment, Last commit, The commit before, Base branch…, A version…
- A change is: Word, Sentence or Block
- In the margin: Changes, Comments (⇧⌘C), Resolved
- Reject all…

**Status bar (26 px)**, left to right:
- the file path
- `Mode: <Mode> (<why>)`
- a context item, such as tokens, sources summary, a review summary across files, `Ln, Col` in Source, or HEAD and the last reviewed commit in Audit
- `Agent: idle | working · 1 request | done | stopped, <reason>`

**Toasts** sit at the bottom right of the document column, above the agent line, and never over the web page. Errors stay until dismissed.

**Dialogs (A22)** sit centred over the window, with the rest dimmed. Export is the model. Every dialog uses the shared `Dialog` frame, which traps focus, closes on Esc and returns focus. That includes Insert image and Paste front matter, which do not use it today.

## The margin (A3, A7, A9, A11, A12)

The margin works like inline review in a pull request: the change, its reason and Accept/Reject stand at the line.

**Cards.** One card per change, comment thread or proposal, aligned with its text. Cards reuse CommentGutter's alignment code, which today places comment cards in a 284 px margin.
- A card has a tag (`A3` agent, `Y1` you, `O6` outside AMark, `C1` comment, `P1` proposal), a short title ("Replaced rule"), Accept and Reject, and the reason.
- The selected card is expanded and outlined. Its primary button shows its shortcut (`Accept ⌥⌘A`).
- **Ask the agent about a change.** The selected card has a one-line field, "Ask about A3".
  - The question and the agent's answer stay in the card as a small thread.
  - They also appear in the chat transcript as normal, with the change attached.
- **Stacks (A7).** Three or more changes in one block merge into one stack card, titled with the block's name ("Requirements · item 2", "5 changes").
  - Each row has a tick and a cross, and only the selected row is expanded.
  - "Accept block" takes the whole stack.
  - The block gets a bar on its left edge.
  - A card never moves more than one block away from its text.
- **Proposals (A9).** A proposal is drawn dashed in the text, with the label "proposed, not in the file".
  - Accept writes the file.
  - Reject has a field for the reason that goes to the agent.
- **Outside AMark:** the card shows "Not approved · <source and time>".
- **Conflict card:** shows both versions, "On disk" and "Yours · kept until you choose", with "Use the version on disk" and "Keep my version". The text you don't keep is saved in Versions.
- **Related items in other files:** the card shows "Related: P1 in evals.md · Open". This applies to changes from the same agent turn.
- **Footer:** "Below: 4 changes, 2 comments" (a button that scrolls), and "Next file ⌥⌘]" when other files have open items.
- **New comment (A19):** it is written in the margin at the text.
  - Buttons: Comment ⌘↵, Cancel Esc, and "Also ask the agent".
  - The note says it is stored in the file as an `<!--amark: …-->` marker.

**In the text.** Each change keeps its colour wash and underline style, and also gets an inline tag (`A3`). The tag is a focusable button that selects the card, and its accessible name says the author and the kind of change. This removes the colour-only problem.
- Underline styles, as in the boards: **You = solid, Agent = dotted, Outside AMark = dashed**. This swaps today's agent and outside styles.
- Removed text is struck through.
- Comments get a wavy underline plus their tag, so they are no longer shown by colour only.

**Source view (A12).** The same margin, with cards keyed to line numbers (`L12`). Comment markers in the file are shown muted. This is new: today the margin exists only in Formatted view.

**Viewing an old version (A10).**
- The version opens in the document's place, read-only, with the differences marked.
- The bar reads: "Viewing “Before agent run” · 08:02 · read only", with Restore this, Compare with this in review, and "Back to document (Esc)".
- The margin pauses and says why: "10 pending changes and 3 comments … come back when you leave this version".
- The view takes focus, and Esc leaves it.

**Audit mode (A11).** The same margin and bar, with:
- one extra bar above: "A Audit mode · 2 new commits since you last reviewed · <authors>" and "Mark everything committed as reviewed"
- the commit and author on each card ("3f2a91c · indexer-agent with Claude")
- at the top of the margin, a small list of the commits since the last review
- the note "Reject reverts the text and commits the revert"

**Propose mode (A9).** One extra bar: "P Propose mode · The file holds only approved text. Rule: …". The "Changed outside AMark — not approved" bar waits for the conflict, as today.

**Many files (A8).**
- The Files side panel gets the "To review" view, with one card per file. Each card shows author counts, mode, how many items are decided, and notes such as "1 not approved (outside)", "Audit: 2 new commits…" or "1 conflict".
- "Next undecided file ⌥⌘]" (and ⌥⌘[ for previous). These replace today's next/previous changed git file. Git changed files stay clickable in the Files panel.
- "Accept all in file (N)" applies to one file only.

**Welcome (A18).** With no document open and a folder that has items waiting, the welcome screen shows "N specs are waiting for you": one row per file with counts and notes, plus "Start review ⌥⌘]". Then New draft, Open file…, Open folder…, and Recent.

## The agent

**The agent line (A1, A3)** sits under the document column, as wide as the column (up to 760 px).
- Idle, it holds a status ("Done · 7 changes"), the field, the agent picker (Claude / Codex / Gemini) and Send.
- **Working (A2)**, it grows to about 250 px and shows:
  - the chat title, "+" for a new chat, and the steps as chips (read …, edit A1, open github.com)
  - the last message and the agent's latest reply, with "Working…"
  - the queue ("Queued 1 · Also check Precedence · Edit · ×")
  - the field ("Follow-up (Enter queues it)"), the agent picker and Stop
  - a collapse button
- The whole conversation opens in the pane (A16). The line then says "Chat is open in the side pane · Back to one line".

**Chat in the pane (A16):**
- header: the chat title (chats list), "+", the agent and model, and "Permissions N"
- the permissions list, with Withdraw
- "This chat works in …"
- the transcript, with attachments, thinking, tool rows and errors that offer Copy command and Retry
- the queue
- the composer: Image, Browser screenshot, Selection; tokens and cost; Send

**Requests (approval cards).** Each request is shown in exactly one place:
- in the Web pane, under the page, when the request is about the page shown there (click, type, choose, key, JavaScript; A6)
- otherwise at the top of the margin (A2)
- when the margin is a strip, as a highlighted "waiting" marker that opens the card as a popover

The title-bar chip "Waiting for you" shows whenever a request waits, and jumps to it. Buttons and shortcuts stay as today:
- Allow (⌘↵)
- "Allow … until the agent finishes" (no key)
- "Always in this chat: …" (⇧⌘↵)
- Deny (Esc)

Allow is filled except on higher-risk cards.

The **countdown** (the chip's `8:12` and the card's meter) is shown only when the request expires within 15 minutes, which today means Gemini. Otherwise the card states its end time as today, and no timer is shown. This is my choice: a 12-hour countdown is noise.

**In the page.** The target element keeps its outline, and gets a small "agent wants to click" label next to it.
- Both are drawn by the injected script, so they are hints only. The consent is always the HTML card.
- The outline and the label stop animating when Reduce motion is on.

**Focus mode (A21).** Everything is hidden except the document, a slim title line, any waiting request (the chip), the count of open items, and "Leave focus F8". The status line says when typewriter mode is on.

## Browser and sources: the pane

**The pane** has one switcher at the top: `Chat | Web | Sources`. The Web and Chat switches in the title bar open it on that tenant.

**Web (A6, A15).**
- Browser tabs, each with its agent state written out (waiting / reading / acting / failed), not shown by colour alone.
- Back, forward, the address, and "Capture as source".
- Between the address bar and the page sit rows, because the page is drawn over all HTML. In order: notices ("Refused in this tab …"), "Captured as source [3] · View", the sign-in row ("Type here yourself; the agent never sees this."), the download question, and find in page.

**Sources (A17)** has three parts.

1. **Header:** "4 citations · 2 need attention", Re-check all.
2. **One card per citation.** Each of the four statuses has its own icon, its own word and its own actions:

| Status | Card content | Actions |
|---|---|---|
| verified | host and capture time | View source, Re-check |
| missing | the cited sentence | Ask agent to find a source, Pick a captured page, Remove citation |
| changed | "The quote is in your captured copy, but the live page no longer has it." | Compare copy and live page, Capture again |
| gone | "The page can't be reached. Your captured copy is kept." | View captured copy, Re-check |

3. **"Captured pages, not cited (N)":** View and Delete.

**Captured copy (A5).** It opens from a citation, from the list, or from a click or Enter on a citation mark in the document.
- Header: "[1] Title · verified · 1/2 ↑↓ ×".
- A `Captured copy | Live page` switch, the URL and Re-check.
- The page with the quote marked.
- Footer: "Quote found in captured copy. Cited once, in Precedence." with "All sources (N)" and "Re-check all".

**Cite (A14, A20).** Cite in the formatting bar and in the selection menu inserts a citation from a captured page: a picker of the captured pages, then the quote.

**Selection menu (A20)** holds B, I, S, `<>`, Link, Comment, Cite and Ask agent. "Ask agent" attaches the selection to the agent line and focuses it. The "/" menu and the block handle stay as Milkdown draws them.

## Accessibility work folded into M9

These are the gaps found on 2026-12-03 that the new surfaces must close.

**Keyboard**
- Every new control is reachable by keyboard and has a visible focus ring.
- Every inline tag, marker, strip button and card is a real button with a name.
- **Citation marks** open with Enter.
- **Links** in the document can be followed with a key (⌥Enter on a link in both views, listed in the shortcuts).
- **Panel dividers:** reset with Enter, besides double-click.
- **Web page focus:** there is a keyboard way into the web page. Enter in the address bar and "Focus page" (⌥⌘↓ while the browser has focus) give the page focus, and F6 leaves it.
- **Tabs:** they can be moved with ⌥⇧← and ⌥⇧→ on the focused tab.
- **Mouse-only actions:** hide/show comments, show raw markers, and every other command that today has a shortcut only, get a menu item.

**Screen readers**
- The streaming chat transcript is a `role="log"`. The "Working…" status is a polite live region.
- Announced when they appear or change:
  - review position ("Change 3 of 10, Agent, replaced rule")
  - conflicts, the "not approved" bar, new proposals
  - the find counter and the folder-search summary
  - download and sign-in questions
- The request card's shortcuts are given in `aria-keyshortcuts` and in the visible buttons (the boards show them as `kbd`).
- The 500 ms key guard on request cards says so ("Keys work in a moment"), or is shortened to 300 ms.
- Search toggles have real names: "Match case", "Whole word", "Regular expression".
- Inputs have labels, not only placeholders.
- `aria-pressed` and `aria-expanded` are set where a control toggles.

**Colour**
- State is never shown by colour alone. Badges for waiting or count, agent state on browser tabs, the selected row (add a left bar), git status (letter plus word for screen readers) and higher-risk cards (the word is already there; keep it) all carry a word, a shape or a bar besides their colour.
- The palette in `boards/amark.css` replaces today's tokens. Light and dark text pairs must be at least 4.5:1, and control borders at least 3:1. Check every pair with the existing `colorTokens` test.

**Text and timing**
- UI text is at least 12 px; the boards use 12 px. Tags may be 10.5 px only because they always sit next to text that says the same.
- The "window too narrow" notice pauses on hover and focus.

**Reading order:** the editor column is a `main` landmark. The margin, the pane, the rail and the status bar are labelled landmarks.

## Phases

Each phase ends with the tests passing (`npm test`, `npm run typecheck`, `cargo test` when Rust changed). It also ends with a window-only screenshot of the real app next to the board it implements, and a DEVLOG entry.

1. **Shell.**
   - The new tokens; the overlay title bar with tabs, chip slot, panel switches, view switch and Export.
   - The rail and side panel (Files with mode tags and counts, Search, Outline, Versions moved from the drawer); the status bar.
   - The margin lane with the strip, and with slots for a waiting request (top) and for cards. The existing comment cards move in, and the existing review list sits in the lane until phase 2.
   - The pane with `Chat | Web | Sources` (the existing panels move in).
   - The agent line (idle and working states).
   - The new fit rules and widths; the drawer removed; at most three bars above the document; toasts above the agent line; all dialogs on `Dialog`.
2. **Review in the margin.**
   - The review bar and Review options; tags in the text; change cards, stacks, Accept block and ask-about-a-change.
   - Proposals, conflict, outside-AMark and audit cards; the Source-view margin; the old-version view.
   - "To review", next undecided file, related items, welcome "waiting for you", outline counts and search-hit tags.
3. **Agent, browser and sources** (in parallel with 2; it owns the lane's waiting slot and the pane).
   - Request placement and the countdown rule; the title-bar chip.
   - Web rows; the in-page label with Reduce motion; keyboard into the page.
   - The Sources list with four statuses and their actions; Captured copy / Live page; Cite and the captured-page picker.
   - The selection menu's Ask agent; chat in the pane; focus mode.
4. **Hardening.** The accessibility list above; 1280 and narrow fits; dark mode; keyboard paths end to end; tests for every new rule; performance with 200 changes.
5. **Review and security.**
   - An independent review against this spec and the boards.
   - A security review of anything that moved near consent:
     - request placement and the in-page label
     - ask-about-a-change, which sends document text to the agent
     - Pick a captured page
     - the sign-in row
6. **Docs and media.** README screenshots and the demo re-made in the new layout; ARCHITECTURE, STATUS and DEVLOG updated.
