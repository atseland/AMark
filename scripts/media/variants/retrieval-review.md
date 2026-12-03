---
owner: platform
status: draft
---

# Retrieval spec

Rules for how agents fetch project context.

## Requirements

- Agents should try to keep context small.
- Chunks are <!--amark: {"author":"Sam","time":"2026-12-01T10:00:00Z"}@@Where does 800 come from?--><!--amark-reply: {"author":"Claude","time":"2026-12-01T10:00:00Z"}@@No source yet. It has been in the spec since the first draft.-->800 tokens<!--amark-end--> with 100 overlap.

## Loading

Agents should read the spec index first, load only the specs that match the task, and should not load specs for other areas.

## Precedence

When two specs disagree, the newer one wins.

## Open questions

- Who approves changes to this file?
