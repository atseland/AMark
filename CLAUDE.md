# Working in this repository

## Checking UI in the real app: never take the user's keyboard or screen

The author works on this machine while agents verify the app. A verification run must not
activate AMark, bring its window forward, or send OS-level input.

- Launch only through `scripts/verify-run.sh` (own `HOME`, `AMARK_BACKGROUND=1`): the app cannot
  become active, its window stays behind all others, and `activate` / `on_top` are refused.
- Drive it only with `AMARK_EVAL` (a script in the app's webview) or `AMARK_BROWSER_SCRIPT`
  (steps such as `main_js`, `command`, `user_key`, `save_main_png`; see `src-tauri/src/browser/debug.rs`).
  These are in-app events. Never use `osascript` / System Events keystrokes or clicks, `cliclick`,
  or anything that posts CGEvents: they go to whatever app the author is using.
- Pictures: `save_main_png` (the app's page) and `save_png` (a browser tab), or
  `screencapture -l <window id>` of AMark's window only. Never full-screen captures.
- Prefer unit and component tests (vitest + jsdom) for layout and behaviour; use the real app for
  what only it can show (native web view placement, real fonts, the final screenshots), batched
  into as few runs as possible.
