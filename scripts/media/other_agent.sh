#!/bin/sh
# Stands in for `codex` and `gemini` during a recording, so that no real one on this machine is
# ever started: it only answers `--version`.
[ "${1:-}" = "--version" ] && { echo "0.0.0 (stand-in, not used)"; exit 0; }
exit 1
