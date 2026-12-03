---
owner: platform
status: draft
---

# Retrieval spec

Rules for how agents fetch project context.

## Requirements

- Agents should try to keep context small.
- Chunks are <!--amark: {"author":"Sam","time":"2026-12-01T10:00:00Z"}@@Where does 800 come from?--><!--amark-reply: {"author":"Claude","time":"2026-12-01T10:00:00Z"}@@No source yet. Measure before keeping it.-->800 tokens<!--amark-end--> with 100 overlap.

## Loading

Agents should read the spec index first, load only the specs that match the task, and should not load specs for other areas.

## Precedence

When two specs disagree, <!--amark: {"author":"Claude","time":"2026-12-01T10:00:00Z"}@@Newer by commit date or by file date? An agent cannot tell from the text.-->the newer one wins<!--amark-end-->.

## Open questions

Still open: <!--amark: {"author":"Sam","time":"2026-12-01T10:00:00Z"}@@Platform owns it, but evals reads it every day.-->who approves changes to this file<!--amark-end-->?
