# README media

Records `docs/media/demo.gif` and the screenshots `review.png`, `comments.png`, `consent.png` and
`sources.png` from the real app, with made-up content and a scripted stand-in for the agent. No
model, account or real agent program is involved.

## Run

```sh
pnpm install
npx vite build && (cd src-tauri && cargo build --features tauri/custom-protocol)
python3 scripts/media/record.py                      # all scenes, into docs/media/
python3 scripts/media/record.py demo review          # only these
python3 scripts/media/record.py --out DIR --work DIR # look first; keep profiles and frames
```

Needs macOS with `python3`, `swiftc` (Xcode command line tools), `ffmpeg` with `drawtext` (the demo
only), and Screen Recording permission for the terminal (`screencapture`). Port 8080 must be free
(`--port` changes it; the number shows in the pictures). Paths may not contain spaces. All five
scenes take about three minutes.

The pictures are 1440×900 on a 1x display. On a Retina display the screenshots come out at twice
that; the demo is scaled to the same size either way.

You can keep working while it runs. The app is started only through `scripts/verify-run.sh`
(background mode, its own `HOME`) and driven only by in-app steps; pictures are of AMark's own
window (`screencapture -l <id>`). Keep it that way: see `CLAUDE.md`.

## How it works

Every scene gets a fresh profile with a light theme and a 1440×900 window, a fresh copy of
`sample/` as a git repository, and the stubs in place of `claude`, `codex` and `gemini`. A local
web server serves `pages/`. `$PAGES` in a scene's JSON files stands for its address.

| File | What it is |
|---|---|
| `record.py` | Runs the scenes and takes the pictures |
| `make_gif.py` | Frames and captions to the GIF; prints length, size and the timing table. Can be run again on a kept work folder: `python3 scripts/media/make_gif.py <work>/demo <out.gif>` |
| `stub_agent.py` | The stand-in `claude`: says and does what the scene's `agent.json` lists, through AMark's own tools |
| `other_agent.sh` | Stand-in for the other two programs (version only) |
| `helpers.js` | In-page helpers the steps call (`AMARK_EVAL`) |
| `window_id.swift` | The window number of the started app, for `screencapture -l` |
| `sample/`, `variants/` | The made-up Acme project, and the files some scenes start from |
| `pages/` | The made-up web pages |
| `scenes/<name>/steps.json` | What the "user" does (`AMARK_BROWSER_SCRIPT`, see `src-tauri/src/browser/debug.rs`) |
| `scenes/<name>/agent.json` | The agent's turns |
| `scenes/<name>/scene.json` | Time limit, and files replaced in the sample project |
| `scenes/demo/captions.json` | The captions of the demo |

A `note` step talks to `record.py`: `record-start`, `record-stop`, `caption` (`id`), `shot`
(`name`; a shot named like its scene is the picture that gets published), `outside` (`file`, `old`,
`new`: a write by another program), `flag` (`name`: lets an agent turn waiting on it continue) and
`end`.

`record.py` stops with the failing step if the UI has changed under the scripts. Look at the
pictures after every run: a scene can pass and still look wrong.

## Things to know

- In a background run `user_key` types into inputs and text areas but not into the Formatted
  editor; `typeAfter` in `helpers.js` types there.
- The sample files are laid out for the pictures. In `variants/retrieval-comments.md` the last
  comment stands in a paragraph on purpose: anchored at the start of a list item there, the threads
  of two other sections folded into one card.
