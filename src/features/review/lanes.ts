/**
 * Provenance ("lanes") of the current text relative to the baseline: which characters were typed
 * in the app, written from outside (incoming) or by the agent. Stored as run lengths over the raw
 * current text, plus "tombstones" that remember who deleted text (a deletion has no characters).
 */
import { diffSeq, editHunks, type Hunk } from "./diff";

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
/**
 * `unknown`: text put back by the editor's own Undo or Redo. The record does not know who wrote what
 * an undo restores (it can be text from outside, or an agent's), so it is never shown as yours (R1;
 * round 3, item 8).
 */
export type Lane = "base" | "app" | "incoming" | "agent" | "unknown" | CommitLane | AgentLane;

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

/**
 * The writer a lane stands for when changes are split: you, outside AMark (a commit too), and each
 * agent edit on its own (its reason is its own). The baseline's text ("") belongs to nobody.
 */
export function writerKey(l: Lane): string {
  if (l === "base") return "";
  if (l === "incoming" || isCommitLane(l)) return "incoming";
  return l;
}

export interface Run {
  len: number;
  lane: Lane;
}
export interface Tomb {
  pos: number;
  lane: Lane;
  /**
   * The baseline text this removal took out (in baseline order; only the baseline's own characters,
   * not text another writer had added since). With it the record proves, character by character,
   * how the current text came from the baseline (see `computeChanges`). Absent in records stored
   * before it was kept: such a record proves nothing.
   */
  text?: string;
  /**
   * Text other writers had added (still pending, not the baseline's) that this removal took out
   * with it: their lanes. Such a removal proves who removed what, but not where one writer's part
   * ends and the other's begins, so the edit it is in is shown as written by both (R1: never only
   * one of them). `text` is then "" when no baseline text was removed.
   */
  took?: Lane[];
}
/**
 * Runs over the current raw text, and the removals. Every removal of baseline text is a tombstone,
 * also the one a replacement makes (at the start of its new text). Tombstones are kept sorted by
 * position; at one position their order is the order of their text in the baseline.
 */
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

/** The runs with [from, to) replaced by `insLen` characters of `lane`. */
function spliceRuns(runs: readonly Run[], from: number, to: number, insLen: number, lane: Lane): Run[] {
  const out: Run[] = [];
  let pos = 0;
  let inserted = false;
  const insert = () => {
    if (!inserted) {
      if (insLen > 0) out.push({ len: insLen, lane });
      inserted = true;
    }
  };
  for (const r of runs) {
    const a = pos;
    const b = pos + r.len;
    pos = b;
    if (b <= from) out.push({ ...r });
    else if (a >= to) {
      insert();
      out.push({ ...r });
    } else {
      if (a < from) out.push({ len: from - a, lane: r.lane });
      insert();
      if (b > to) out.push({ len: b - to, lane: r.lane });
    }
  }
  insert();
  return normalize(out);
}

/** The lane of a writer's text that starts at `from` and ends by `to` (one run), else null. */
function replacedAt(runs: readonly Run[], from: number, to: number): Lane | null {
  if (to <= from) return null;
  let pos = 0;
  for (const r of runs) {
    if (pos === from) return r.lane !== "base" && pos + r.len <= to ? r.lane : null;
    if (pos > from) return null;
    pos += r.len;
  }
  return null;
}

function mergeTook(a: Lane[] | undefined, b: Lane[] | undefined): Lane[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort();
}

/** Joins tombstones of one writer that stand together at one position (their texts follow each other). */
function joinTombs(tombs: Tomb[]): Tomb[] {
  const out: Tomb[] = [];
  for (const t of tombs) {
    const last = out[out.length - 1];
    if (last && last.pos === t.pos && last.lane === t.lane) {
      const j: Tomb = { pos: t.pos, lane: t.lane };
      if (last.text !== undefined && t.text !== undefined) j.text = last.text + t.text;
      const took = mergeTook(last.took, t.took);
      if (took) j.took = took;
      out[out.length - 1] = j;
    } else out.push({ ...t });
  }
  return out;
}

/**
 * Replace [from, to) by `insLen` characters of `lane`. `prev` is the text before the edit: the
 * baseline characters removed are recorded with the removal (without it, they are not known).
 *
 * Tombstones before the range (and at its start) stay, those at its end and after it move with the
 * text. Tombstones inside it: a writer's edit keeps them, at the start, in their baseline order
 * between its own removed characters; a restore (lane `base`) drops them, the text it puts back is
 * what they had removed.
 *
 * Text another writer had added and this edit removes is recorded too (`took`): the removal is then
 * both of theirs (R1). Only a writer's own pending text goes without a trace (it takes back what it
 * wrote), and only then does its edit take over the removal its text had replaced.
 */
export function applyEdit(l: Lanes, from: number, to: number, insLen: number, lane: Lane, prev?: string, inserted?: string): Lanes {
  const runs = spliceRuns(l.runs, from, to, insLen, lane);
  const delta = insLen - (to - from);
  const key = writerKey(lane);
  // The writer whose replacement is taken out whole: its text starts at `from` (with its tombstone
  // there) and ends inside the range. Its removal goes with this edit when it is the same writer's,
  // or is put back by a restore. Another writer's stays theirs.
  const whole = replacedAt(l.runs, from, to);
  const replaced = whole !== null && (lane === "base" || writerKey(whole) === key) ? whole : null;
  const before: Tomb[] = [];
  const after: Tomb[] = [];
  const inside = new Map<number, Tomb[]>();
  const removed: Tomb[] = [];
  const add = (lane: Lane, text: string | undefined, took?: Lane[]) => {
    if (text === "" && !took?.length) return;
    const last = removed[removed.length - 1];
    if (last && last.lane === lane) {
      if (last.text === undefined || text === undefined) delete last.text;
      else last.text += text;
      const t = mergeTook(last.took, took);
      if (t) last.took = t;
    } else {
      const t: Tomb = { pos: from, lane };
      if (text !== undefined) t.text = text;
      if (took?.length) t.took = [...took];
      removed.push(t);
    }
  };
  let restored = false;
  // Another writer's removal between two of the replaced writer's at `from` keeps its place between
  // them: the removals stay in baseline order.
  let inReplaced = false;
  for (const t of l.tombs) {
    if (t.pos === from && replaced !== null && t.lane === replaced) {
      inReplaced = true;
      if (lane !== "base") add(lane, t.text, t.took);
    } else if (t.pos === from && inReplaced && lane !== "base") {
      removed.push({ ...t });
    } else if (t.pos === from && lane === "base" && !restored && inserted !== undefined && t.text !== undefined && t.text === inserted && from === to && !t.took) {
      // A restore that puts back exactly what this deletion removed.
      restored = true;
    } else if (t.pos <= from) before.push(t);
    else if (t.pos >= to) after.push({ ...t, pos: t.pos + delta });
    else inside.set(t.pos, [...(inside.get(t.pos) ?? []), t]);
  }
  const took = new Set<Lane>();
  let pos = 0;
  for (const r of l.runs) {
    const a = Math.max(pos, from);
    const b = Math.min(pos + r.len, to);
    pos += r.len;
    for (let k = a; k < b; k++) {
      if (k > from) for (const t of inside.get(k) ?? []) if (lane !== "base") add(t.lane, t.text, t.took);
      if (lane === "base") continue;
      if (r.lane === "base") add(lane, prev === undefined ? undefined : prev[k]);
      else if (writerKey(r.lane) !== key) took.add(r.lane);
    }
    if (pos >= to) break;
  }
  if (took.size) {
    const mine = removed.find((t) => t.lane === lane);
    if (mine) mine.took = mergeTook(mine.took, [...took]);
    else removed.push({ pos: from, lane, ...(prev === undefined ? {} : { text: "" }), took: [...took].sort() });
  }
  return { runs, tombs: joinTombs([...before, ...removed, ...after]) };
}

/** Update provenance for a text change prev -> next attributed to `lane`. */
export function applyTextChange(l: Lanes, prev: string, next: string, lane: Lane): Lanes {
  let out = l;
  if (lanesLength(out) !== prev.length) out = lanesInit(prev.length);
  const key = writerKey(lane);
  const hunks = editHunks(prev, next).flatMap((h) => (lane === "base" ? [h] : anchorOthers(out.runs, prev, next, h, key)));
  for (const h of [...hunks].reverse()) {
    out = applyEdit(out, h.aFrom, h.aTo, h.bTo - h.bFrom, lane, prev, next.slice(h.bFrom, h.bTo));
  }
  return out;
}

/** Context a kept stretch of another writer's text needs on each side to count as kept. */
const ANCHOR_CONTEXT = 2;
const ANCHOR_BUDGET = 20000;

/**
 * A coarse hunk (a word, a line, a rewrite) can hold another writer's pending text that this edit
 * did not touch ("abcXdef" → "AbcXdeF" around Outside's X). A character diff of the hunk finds it
 * again; where a stretch of the other writer's text is kept whole, with at least two kept characters
 * on each side (else it may as well be new text that happens to look the same), the hunk is cut
 * around it and the stretch keeps its writer. Anything else stays in the hunk, and removing it is
 * recorded as taking the other writer's text (both of theirs).
 */
function anchorOthers(runs: readonly Run[], prev: string, next: string, h: Hunk, key: string): Hunk[] {
  if (h.aTo <= h.aFrom || h.bTo <= h.bFrom) return [h];
  const spans: Array<[number, number]> = [];
  let pos = 0;
  for (const r of runs) {
    const a = Math.max(pos, h.aFrom);
    const b = Math.min(pos + r.len, h.aTo);
    pos += r.len;
    if (b > a && r.lane !== "base" && writerKey(r.lane) !== key) {
      const last = spans[spans.length - 1];
      if (last && last[1] === a) last[1] = b;
      else spans.push([a, b]);
    }
    if (pos >= h.aTo) break;
  }
  if (!spans.length || h.aTo - h.aFrom + (h.bTo - h.bFrom) > ANCHOR_BUDGET) return [h];
  const ea = [...prev.slice(h.aFrom, h.aTo)];
  const eb = [...next.slice(h.bFrom, h.bTo)];
  // Code units, not code points: offsets below are string offsets.
  if (ea.length !== h.aTo - h.aFrom || eb.length !== h.bTo - h.bFrom) return [h];
  const edits = diffSeq(ea, eb);
  if (!edits) return [h];
  // The kept stretches: [aFrom, aTo) of prev equal to [bFrom, ...) of next.
  const kept: Array<{ a: number; b: number; len: number }> = [];
  let x = 0;
  let y = 0;
  for (const e of [...edits, { aFrom: ea.length, aTo: ea.length, bFrom: eb.length, bTo: eb.length }]) {
    if (e.aFrom > x) kept.push({ a: h.aFrom + x, b: h.bFrom + y, len: e.aFrom - x });
    x = e.aTo;
    y = e.bTo;
  }
  const anchors: Array<{ a: number; b: number; len: number }> = [];
  for (const [s, e] of spans) {
    const k = kept.find((q) => q.a + ANCHOR_CONTEXT <= s && e + ANCHOR_CONTEXT <= q.a + q.len);
    if (k) anchors.push({ a: s, b: k.b + (s - k.a), len: e - s });
  }
  if (!anchors.length) return [h];
  const out: Hunk[] = [];
  let a0 = h.aFrom;
  let b0 = h.bFrom;
  const cut = (aTo: number, bTo: number) => {
    let f = { aFrom: a0, aTo, bFrom: b0, bTo };
    while (f.aFrom < f.aTo && f.bFrom < f.bTo && prev.charCodeAt(f.aFrom) === next.charCodeAt(f.bFrom)) f = { ...f, aFrom: f.aFrom + 1, bFrom: f.bFrom + 1 };
    while (f.aFrom < f.aTo && f.bFrom < f.bTo && prev.charCodeAt(f.aTo - 1) === next.charCodeAt(f.bTo - 1)) f = { ...f, aTo: f.aTo - 1, bTo: f.bTo - 1 };
    if (f.aFrom < f.aTo || f.bFrom < f.bTo) out.push(f);
  };
  for (const an of anchors) {
    cut(an.a, an.b);
    a0 = an.a + an.len;
    b0 = an.b + an.len;
  }
  cut(h.aTo, h.bTo);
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
  // A record that does not fit its text says nothing about who wrote what changed since (R1).
  if (lanesLength(cur) !== curText.length) return applyTextChange(out, wasText, curText, "unknown");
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
    const tombs = cur.tombs.filter((t) => t.pos >= h.bFrom && t.pos <= h.bTo).map((t) => ({ ...t, pos: h.aFrom + (t.pos - h.bFrom) }));
    if (tombs.length) out = { ...out, tombs: sortTombs(dedupeTombs([...out.tombs, ...tombs])) };
  }
  return out;
}

function dedupeTombs(t: Tomb[]): Tomb[] {
  const seen = new Set<string>();
  return t.filter((x) => {
    const k = `${x.pos}:${x.lane}:${x.text ?? "\u0000"}:${x.took?.join(",") ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Stable sort by position (the order at one position is the baseline order). */
function sortTombs(t: Tomb[]): Tomb[] {
  return t.map((x, i) => [x, i] as const).sort((a, b) => a[0].pos - b[0].pos || a[1] - b[1]).map(([x]) => x);
}

/**
 * The lanes after a decided change's text was settled: its range [from, to) of the current text now
 * holds `insLen` characters of the baseline (an accept: the same characters; a reject: the old text
 * put back), and its own removals (`owns`) are gone, wherever the record has them (a removal can sit
 * a little apart from where the change is shown: "b w" removed, shown as "wb "). Any other removal
 * stays: one inside the range moves to its start, one at its end comes after the text put back.
 */
export function settleLanes(l: Lanes, from: number, to: number, insLen: number, owns: (t: Tomb) => boolean): Lanes {
  const runs = spliceRuns(l.runs, from, to, insLen, "base");
  const delta = insLen - (to - from);
  const kept: Tomb[] = [];
  // At a deletion's place (from === to) the text put back takes the place of its own tombstones in
  // their order: other tombstones before them stay before it, those after them come after it.
  let passedOwn = false;
  for (const t of l.tombs) {
    if (owns(t)) {
      if (from === to && t.pos === from) passedOwn = true;
      continue;
    }
    if (t.pos > from && t.pos < to) kept.push({ ...t, pos: from });
    else {
      const after = t.pos > to || (t.pos === to && (from < to || passedOwn));
      kept.push(after ? { ...t, pos: t.pos + delta } : t);
    }
  }
  return { runs, tombs: sortTombs(kept) };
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
  for (const t of l.tombs) {
    if (t.pos < tf || t.pos > tt) continue;
    set.add(t.lane);
    for (const x of t.took ?? []) set.add(x);
  }
  return set;
}

/**
 * Rule U (round 6): `l` with everything it gives to you given to nobody known (`unknown`), what you
 * typed and what you removed. A record an editor Undo or Redo brings back passes through this: the
 * Undo is no proof of who wrote the text it restores.
 */
export function withoutYou(l: Lanes): Lanes {
  const un = (x: Lane): Lane => (x === "app" ? "unknown" : x);
  return {
    runs: normalize(l.runs.map((r) => ({ len: r.len, lane: un(r.lane) }))),
    tombs: l.tombs.map((t) => ({ ...t, lane: un(t.lane), ...(t.took ? { took: [...new Set(t.took.map(un))] } : {}) })),
  };
}

/** Everything reverts to the baseline lane (after accept all / set baseline). */
export function lanesReset(length: number): Lanes {
  return lanesInit(length);
}

export function serializeLanes(l: Lanes): string {
  return JSON.stringify({ r: l.runs.map((r) => [r.len, r.lane]), t: l.tombs.map((t) => (t.took?.length ? [t.pos, t.lane, t.text ?? null, t.took] : t.text === undefined ? [t.pos, t.lane] : [t.pos, t.lane, t.text])) });
}

const LANE = /^(?:base|app|incoming|agent|unknown|uncommitted|c:.+|a:.+)$/s;
const isLane = (v: unknown): v is Lane => typeof v === "string" && LANE.test(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * Stored lanes, checked entry by entry: a damaged entry is dropped, the rest is kept. When the runs
 * do not cover the text exactly, nobody's attribution can be trusted and everything is the
 * baseline's. Keys this version does not know (`p`, from a build of this branch) are ignored.
 */
export function parseLanes(s: string | null | undefined, expectedLength: number): Lanes {
  if (!s) return lanesInit(expectedLength);
  let j: unknown;
  try {
    j = JSON.parse(s);
  } catch {
    return lanesInit(expectedLength);
  }
  if (!j || typeof j !== "object") return lanesInit(expectedLength);
  const { r, t } = j as { r?: unknown; t?: unknown };
  const runs: Run[] = (Array.isArray(r) ? r : []).flatMap((x: unknown) => (Array.isArray(x) && isCount(x[0]) && x[0] > 0 && isLane(x[1]) ? [{ len: x[0], lane: x[1] }] : []));
  if (runs.reduce((n, x) => n + x.len, 0) !== expectedLength) return lanesInit(expectedLength);
  const tombs: Tomb[] = (Array.isArray(t) ? t : []).flatMap((x: unknown) => {
    if (!Array.isArray(x) || !isCount(x[0]) || x[0] > expectedLength || !isLane(x[1]) || x[1] === "base") return [];
    if (x.length > 2 && typeof x[2] !== "string" && !(x[2] === null && x.length > 3)) return [];
    if (x.length > 3 && !(Array.isArray(x[3]) && x[3].length > 0 && x[3].every((y: unknown) => isLane(y) && y !== "base"))) return [];
    const tomb: Tomb = { pos: x[0], lane: x[1] };
    if (typeof x[2] === "string") tomb.text = x[2];
    if (x.length > 3) tomb.took = [...new Set(x[3] as Lane[])].sort();
    return [tomb];
  });
  return { runs: normalize(runs), tombs: sortTombs(tombs) };
}
