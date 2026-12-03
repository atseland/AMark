# AMark status

## Current state

Milestones M0–M8 are done:

- **M0–M4**: the editor (Formatted and Source views over one document, in-file comments, versions, baseline review with provenance, outside-write merge, search, outline, export, images, Mermaid/KaTeX, front matter, git, the `amark` CLI and stdio MCP), the native browser panel (M1) and the agent chat with the in-app MCP server, consent cards and the UI bridge (M2).
- **M5**: per-file agent edit policies (`.amark/policy.toml`: direct, audit, propose, comment) with git-based audit review, proposals approved only in the UI, a decision log, the outside-write banner, and `amark init` / `check` / `hook pre-tool` for Claude Code (M5a, M5b); the source trail: captured pages, a deterministic quote check, citation footnotes, a source viewer and re-checks (M5c).
- **M6**: completion, hardening, a security audit with the threat model in `docs/SECURITY.md`, and review fixes.
- **M7**: UI/UX (palette, reading settings, panel layout, consent cards, keyboard and menus, review and sources polish), followed by fix rounds after three re-audits and an independent review.
- **M8 (more agents), done**: agents run behind a provider interface; each chat records its agent and consent path. Offered: Claude Code, Codex (`codex app-server`, tested with 0.172; runs read-only and asks AMark about every command) and, **experimental**, Gemini CLI (0.72, through a generic Agent Client Protocol client; sandboxed away from AMark's data and started with AMark's admin-tier policy). One consent rule for all three: a command in AMark's read-only tier and a web search run without a card, everything else asks; AMark's server asks about AMark's tools for Codex and Gemini. Every agent is closed off from AMark's private data and from the other agents' homes and sign-in files; `amark check` inside a sandbox reads only a per-chat copy of that project's approval records. Seventeen parity scenarios give the same transcripts for stub `claude`, `codex` and `gemini` (incl. a lost conversation and an oversized message, said in the same words for every agent). Real runs: Codex with the author's account; Gemini against a scripted model only. Reviewed by GPT-6.2 Astra; its nine findings are fixed ("Review fixes (M8) security" and "robustness" in `docs/DEVLOG.md`). Known differences: Gemini's model hears a declined call's reason one message later; a Gemini card ends after 9 minutes (others 12 hours); a Codex patch with one refused file is not applied at all.
- Comments use `<!--amark: …-->` markers.

Release build: `pnpm tauri build` gives `src-tauri/target/release/bundle/macos/AMark.app` (contains `Contents/MacOS/amark-cli`) and `bundle/dmg/AMark_0.1.0_aarch64.dmg`; published releases are signed with a Developer ID and notarised.

Checklist of the core editor features (done = ✓, partial = ~, not done = ✗; P0 = must have, P1 = should have, P2 = later):

| # | Feature | State | Note |
| --- | --- | --- | --- |
| P0 1 | `.md` open/edit/save, comments and changes in the file | ✓ | Atomic writes, autosave never overwrites a changed file |
| P0 2 | Formatted + Source sharing one document, lossless round trip | ✓ | Fidelity layer keeps untouched blocks byte for byte |
| P0 3 | Baseline + review (incoming vs in-app, accept/reject, next/prev, list) | ✓ | Plus agent origin |
| P0 4 | Anchored comments and replies in the file | ✓ | Cards rail only when needed; popover in narrow panes |
| P0 5 | Watcher + three-way merge, overwritten text kept, one undo step | ✓ | |
| P0 6 | Saved versions, read-only view, restore | ✓ | |
| P0 7 | Folder tree, recents, tabs, drafts, save, drag-drop, Finder open | ✓ | Tab reordering by drag / keys (M6 S1); drop inserts at the drop point |
| P0 8 | Find/replace, folder text search, fuzzy file names | ✓ | |
| P0 9 | Export .docx with comments/tracked changes, PDF | ~ | Needs pandoc/typst; comment formatting and marker authorship since M6 S2; not opened in Word itself |
| P0 10 | Settings, themes, zoom, OS spell check | ✓ | Review settings UI (M6 S1); spell check is the webview default |
| P0 11 | Core shortcuts | ~ | No new-window shortcut (single window) |
| P1 12 | Images paste-to-folder, relative links | ✓ | `amark-img://` scheme with a folder scope |
| P1 13 | Mermaid + KaTeX | ✓ | Mermaid rasterised to PNG for PDF/HTML/DOCX export (see M4a); maths via pandoc |
| P1 14 | Excalidraw | ✗ | |
| P1 15 | CLI + `mcp` stdio | ✓ | Plus `cp`, `mv` (carry history), `readme` (M6 S2) and the M5 policy commands |
| P1 16 | Git (versions as commits, changed files, base branch) | ✓ | History, changed files (with renames), git baseline, stage / commit / blame of the current file (M6 S2) |
| P1 17 | Multiple windows and split panes | ✗ | Geometry persists; one window, one editor pane |
| P1 18 | Focus/typewriter, outline depth, heading anchors | ✓ | Heading anchor links (M6 S1) |
| P1 19 | Front matter | ✓ | |
| P1 20 | Update check | ✗ | |
| P2 | `.mdh` bundles, crash reporter, localisation, Windows/Linux | ✗ | |

Known gaps in one place: one window / one editor pane, no Excalidraw, no auto-update, browser input falls back to synthetic events in the cases listed under M6 S3 in `docs/DEVLOG.md`, real key chords not exercised by automation (see each milestone's "Not verified" in `docs/DEVLOG.md`). Raw HTML in a document: kept for HTML export after ammonia sanitising, dropped by the docx/typst writers (see the final round in `docs/DEVLOG.md`). Source trail (M5c): only a page's main-document text is captured (no frames, shadow trees, PDFs or canvases); pages that differ between visits read as changed; stored captures are never pruned; citation export to PDF is not run (no typst here); no real `claude` session has used the source tools yet; the two citation parsers can disagree on constructed raw-HTML or formula-block cases (see "M5c Integration" in `docs/DEVLOG.md`).

The milestone log (what each step built, how it was verified, what was found in review and fixed) is in [`docs/DEVLOG.md`](DEVLOG.md); the design is in [`docs/PLAN.md`](PLAN.md), the threat model in [`docs/SECURITY.md`](SECURITY.md).
