#!/bin/sh
# Run the debug app for verification without touching the user's session:
# its own HOME (no real ~/.claude, ~/.codex, ~/.gemini, no real app data), a second instance
# allowed, and AMARK_BACKGROUND=1 so it never becomes the active app or covers other windows.
# Drive it only through AMARK_EVAL / AMARK_BROWSER_SCRIPT (in-app events), never OS input
# (osascript "System Events", cliclick, CGEvent posting) and never `activate` / `on_top`.
#
# Usage: scripts/verify-run.sh <profile dir> <seconds> [KEY=VALUE ...] [-- <files to open>]
#   e.g. scripts/verify-run.sh "$SCRATCH/profile" 25 AMARK_BROWSER_SCRIPT="$SCRATCH/steps.json"
# Build first: npx vite build && (cd src-tauri && cargo build --features tauri/custom-protocol)
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN=${AMARK_BIN:-$ROOT/src-tauri/target/debug/amark}
PROFILE=$1; SECS=$2; shift 2
mkdir -p "$PROFILE"
ENVV=""
while [ $# -gt 0 ] && [ "$1" != "--" ]; do ENVV="$ENVV $1"; shift; done
[ "${1:-}" = "--" ] && shift
# shellcheck disable=SC2086
env HOME="$PROFILE" CFFIXED_USER_HOME="$PROFILE" AMARK_BACKGROUND=1 AMARK_MULTI_INSTANCE=1 $ENVV "$BIN" "$@" >"$PROFILE/app.log" 2>&1 &
PID=$!
sleep "$SECS"
kill "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true
echo "log: $PROFILE/app.log"
