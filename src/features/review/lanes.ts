/**
 * Provenance ("lanes") of the current text relative to the baseline: which characters were typed
 * in the app, written from outside (incoming) or by the agent. Stored as run lengths over the raw
 * current text, plus "tombstones" that remember who deleted text (a deletion has no characters).
 */
import { editHunks } from "./diff";

/**
 * Audit mode (M5a) attributes text to git commits: `c:<hash>` is text last written by that commit,
 * `uncommitted` is text that is on disk but in no commit. For the review's origin labels both count
 * as written from outside (see `originFromLanes`).
 */
export type CommitLane = `c:${string}` | "uncommitted";
/**
 * `a:<id>`: text an agent edit wrote that has a reason (`edit_document` / `insert_text` with
 * `reason`); the id keys the reason in AMark's database. Plain `agent` is an edit without one.
 */
export type AgentLane = `a:${string}`;
export type Lane = "base" | "app" | "incoming" | "agent" | CommitLane | AgentLane;

export function isAgentLane(l: Lane): boolean {
  return l === "agent" || l.startsWith("a:");
}

/** The reason ids of the agent edits among `lanes` (in no particular order). */
export function agentEditIds(lanes: Iterable<Lane>): string[] {
  const out: string[] = [];
  for (const l of lanes) if (l.startsWith("a:")) out.push(l.slice(2));
  return out;
}

export function isCommitLane(l: Lane): l is CommitLane {
  return l === "uncommitted" || l.startsWith("c:");
}

export interface Run {
  len: number;
  lane: Lane;
}
export interface Tomb {
  pos: number;
  lane: Lane;
}
export interface Lanes {
  runs: Run[];
  tombs: Tomb[];
}

export function lanesInit(length: number): Lanes {
  return { runs: length > 0 ? [{ len: length, lane: "base" }] : [], tombs: [] };
}

export function lanesLength(l: Lanes): number {
  return l.runs.reduce((n, r) => n + r.len, 0);
}

function normalize(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const r of runs) {
    if (r.len <= 0) continue;
    const last = out[out.length - 1];
    if (last && last.lane === r.lane) last.len += r.len;
    else out.push({ ...r });
  }
  return out;
}

/** Replace [from, to) by `insLen` characters of `lane`. */
export function applyEdit(l: Lanes, from: number, to: number, insLen: number, lane: Lane): Lanes {
  const runs: Run[] = [];
  let pos = 0;
  let inserted = false;
  const insert = () => {
    if (!inserted) {
      if (insLen > 0) runs.push({ len: insLen, lane });
      inserted = true;
    }
  };
  for (const r of l.runs) {
    const a = pos;
    const b = pos + r.len;
    pos = b;
    if (b <= from) runs.push({ ...r });
    else if (a >= to) {
      insert();
      runs.push({ ...r });
    } else {
      if (a < from) runs.push({ len: from - a, lane: r.lane });
      insert();
      if (b > to) runs.push({ len: b - to, lane: r.lane });
    }
  }
  insert();
  const removed = to - from;
  const delta = insLen - removed;
  let tombs: Tomb[] = l.tombs.map((t) => {
    if (t.pos <= from) return t;
    if (t.pos >= to) return { ...t, pos: t.pos + delta };
    return { ...t, pos: from };
  });
  // Existing tombstones strictly inside a replaced range collapse to its start; text restored or
  // re-typed there makes them meaningless, drop them when the edit is a restore (lane base).
  if (lane === "base") tombs = tombs.filter((t) => !(t.pos >= from && t.pos <= from + insLen));
  else if (insLen === 0 && removed > 0) tombs.push({ pos: from, lane });
  return { runs: normalize(runs), tombs: dedupeTombs(tombs) };
}

function dedupeTombs(t: Tomb[]): Tomb[] {
  const seen = new Set<string>();
  return t.filter((x) => {
    const k = `${x.pos}:${x.lane}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Update provenance for a text change prev -> next attributed to `lane`. */
export function applyTextChange(l: Lanes, prev: string, next: string, lane: Lane): Lanes {
  let out = l;
  if (lanesLength(out) !== prev.length) out = lanesInit(prev.length);
  const hunks = editHunks(prev, next);
  for (const h of [...hunks].reverse()) {
    out = applyEdit(out, h.aFrom, h.aTo, h.bTo - h.bFrom, lane);
  }
  return out;
}

/**
 * Lanes for `curText` that bring back an earlier moment's attribution without rewriting what
 * happened since (an Undo): text that is the same as in `wasText` gets its lanes from `was`, text
 * written or removed since gets them from `cur` (the lanes of `curText` now). So an outside write
 * between an action and its Undo stays "outside" (A6).
 */
export function carryLanes(was: Lanes, wasText: string, cur: Lanes, curText: string): Lanes {
  let out = lanesLength(was) === wasText.length ? was : lanesInit(wasText.length);
  if (lanesLength(cur) !== curText.length) return applyTextChange(out, wasText, curText, "app");
  for (const h of [...editHunks(wasText, curText)].reverse()) {
    // Take the old text out without a trace, then put in the new text run by run with its own lanes.
    out = applyEdit(out, h.aFrom, h.aTo, 0, "base");
    let pos = 0;
    let at = h.aFrom;
    for (const r of cur.runs) {
      const a = Math.max(pos, h.bFrom);
      const b = Math.min(pos + r.len, h.bTo);
      pos += r.len;
      if (b <= a) continue;
      out = applyEdit(out, at, at, b - a, r.lane);
      at += b - a;
    }
    const tombs = cur.tombs.filter((t) => t.pos >= h.bFrom && t.pos <= h.bTo).map((t) => ({ pos: h.aFrom + (t.pos - h.bFrom), lane: t.lane }));
    if (tombs.length) out = { ...out, tombs: dedupeTombs([...out.tombs, ...tombs]) };
  }
  return out;
}

/**
 * Lanes present in [from, to] (inclusive of tombstones touching the range). `slide` widens the
 * tombstone match for a pure deletion: when the deleted text sits next to equal text ("jul. X." ->
 * "jul."), the cut can be placed at several equivalent positions, and the diff that recorded the
 * tombstone need not have chosen the same one as the diff that found the change.
 */
export function lanesIn(l: Lanes, from: number, to: number, slide?: { from: number; to: number }): Set<Lane> {
  const set = new Set<Lane>();
  let pos = 0;
  for (const r of l.runs) {
    const a = pos;
    const b = pos + r.len;
    pos = b;
    if (b > from && a < to) set.add(r.lane);
  }
  const tf = Math.min(from, slide?.from ?? from);
  const tt = Math.max(to, slide?.to ?? to);
  for (const t of l.tombs) if (t.pos >= tf && t.pos <= tt) set.add(t.lane);
  return set;
}

/** Everything reverts to the baseline lane (after accept all / set baseline). */
export function lanesReset(length: number): Lanes {
  return lanesInit(length);
}

export function serializeLanes(l: Lanes): string {
  return JSON.stringify({ r: l.runs.map((r) => [r.len, r.lane]), t: l.tombs.map((t) => [t.pos, t.lane]) });
}

export function parseLanes(s: string | null | undefined, expectedLength: number): Lanes {
  if (!s) return lanesInit(expectedLength);
  try {
    const j = JSON.parse(s) as { r?: Array<[number, Lane]>; t?: Array<[number, Lane]> };
    const runs = (j.r ?? []).map(([len, lane]) => ({ len, lane }));
    const tombs = (j.t ?? []).map(([pos, lane]) => ({ pos, lane }));
    const out = { runs, tombs };
    return lanesLength(out) === expectedLength ? out : lanesInit(expectedLength);
  } catch {
    return lanesInit(expectedLength);
  }
}
