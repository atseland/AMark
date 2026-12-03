/**
 * What waits for review in files that are not open: their stored review state and the file on disk
 * give the same list of changes, numbered by the same ledger, as opening them would. Pure.
 */
import type { PendingRow } from "../../lib/ipc";
import type { Proposal } from "../proposals/ipc";
import { computeChanges, type Change, type Granularity } from "./changes";
import { ledgerInputs, reviewItems, type ConflictState, type ReviewItem } from "./items";
import { assign, parseLedger, tally, type Tally } from "./ledger";
import { applyTextChange, parseLanes } from "./lanes";

export interface FileReview {
  path: string;
  text: string;
  changes: Change[];
  items: ReviewItem[];
  tally: Tally;
}

function conflictOf(json: string | null): ConflictState | null {
  if (!json) return null;
  try {
    const c = JSON.parse(json) as ConflictState;
    return typeof c.theirs === "string" ? c : null;
  } catch {
    return null;
  }
}

/** A file's review from what is stored of it (`row` null: only proposals, e.g. a file never opened). */
export function reviewOfFile(path: string, row: PendingRow | null, proposals: readonly Proposal[], granularity: Granularity, now: number): FileReview {
  let text = row?.current ?? proposals[0]?.base_text ?? "";
  let changes: Change[] = [];
  if (row) {
    const disk = row.disk_text ?? row.current;
    let lanes = parseLanes(row.lanes, disk.length);
    // What changed while AMark was not looking came from outside.
    if (disk !== row.current) lanes = applyTextChange(lanes, disk, row.current, "incoming");
    changes = computeChanges({
      baseline: row.content,
      current: row.current,
      granularity,
      lanes,
    }).changes;
    text = row.current;
  }
  const sources = { text, changes, proposals, conflict: conflictOf(row?.conflict ?? null) };
  const assigned = assign(parseLedger(row?.ledger), ledgerInputs(sources).inputs, now);
  return { path, text, changes, items: reviewItems(sources, assigned.byId), tally: tally(assigned.ledger) };
}
