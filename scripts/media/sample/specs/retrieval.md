---
owner: platform
status: draft
---

# Retrieval spec

Rules for how agents fetch project context.

## Requirements

- Agents should try to keep context small.
- Chunks are 800 tokens with 100 overlap.

## Loading

Agents should read the spec index first, load only the specs that match the task, and should not load specs for other areas.

## Precedence

When two specs disagree, the newer one wins.
