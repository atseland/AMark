/**
 * The numbering of a review (M9), pure. Every item of a file's review gets a tag (`A3` agent, `Y1`
 * you, `O6` outside AMark, `C1` comment, `P1` proposal) that stays its own for as long as the
 * review lasts: accepting `A2` does not turn `A3` into `A2`, and an Undo brings `A2` back as `A2`.
 *
 * Changes share one sequence (the letter says who wrote them), comments and proposals have one each.
 * The ledger also remembers what was decided, which is where "1 of 10 decided" comes from.
 *
 * A review lasts while the file has something to decide (a change, a proposal or a conflict). Once
 * everything is decided the ledger is closed: new items then start a new review at 1, unless they
 * are the ones just decided coming back (an Undo).
 */

export type Letter = "A" | "Y" | "O" | "C" | "P" | "X";
export type EntryKind = "change" | "comment" | "proposal" | "conflict";
export type EntryState = "open" | "decided" | "gone";

export interface Entry {
  kind: EntryKind;
  letter: Letter;
  /** 0 for a conflict (it has no number). */
  n: number;
  state: EntryState;
  /** What identifies it besides its text: a proposal's id, a comment's key, a conflict's time. */
  key: string;
  oldText: string;
  newText: string;
  /** Where it was last seen in the current text. */
  pos: number;
  /** When it was first seen (ms since the epoch). */
  at: number;
  /**
   * This occurrence's own identity, kept for as long as the entry is: two changes with the same text
   * (the same word replaced in two paragraphs) are two items, and what hangs on one (its Ask thread)
   * must not show on the other.
   */
  uid: string;
  /**
   * A change: where its old text starts in the baseline when last seen. Text typed elsewhere moves
   * `pos` but not this, so it tells two identical edits apart (round 2, 5).
   */
  base?: number;
}

/** Decided items whose entries were dropped from a long review's stored history, counted so the totals stay. */
export interface History {
  decided: number;
  by: { A: number; Y: number; O: number; P: number };
}

export interface Ledger {
  change: number;
  comment: number;
  proposal: number;
  closed: boolean;
  entries: Entry[];
  /** See {@link History}; absent while nothing was dropped. */
  history?: History;
}

export interface LedgerInput {
  /** The id the caller knows the item by now (change ids move with the text). */
  id: string;
  kind: EntryKind;
  letter: Letter;
  key: string;
  oldText: string;
  newText: string;
  pos: number;
  /** A change: where its old text starts in the baseline (see {@link Entry.base}). */
  base?: number;
  /** The letter is what commits say (audit mode): it corrects one given before they were read. */
  committed?: boolean;
}

export const emptyLedger = (): Ledger => ({ change: 0, comment: 0, proposal: 0, closed: false, entries: [] });

export const decidable = (kind: EntryKind): boolean => kind !== "comment";

/** An entry that was retired matches a new item only this close to where it was. */
const NEAR = 600;
/** Long texts are compared and kept by their start. */
const TEXT_KEPT = 2000;
const cut = (s: string) => s.slice(0, TEXT_KEPT);

/** The kind and number are unique within a review, and the time tells reviews apart. */
const uidOf = (kind: EntryKind, n: number, at: number) => `${kind[0]}${n}-${at.toString(36)}`;

export const tagOf = (e: Pick<Entry, "letter" | "n" | "kind">): string => (e.kind === "conflict" ? "conflict" : `${e.letter}${e.n}`);

/** Is `input` the entry edited further (typing inside a change grows its text)? */
function grew(e: Entry, input: LedgerInput): boolean {
  const near = Math.abs(e.pos - input.pos);
  if (near > 200) return false;
  if (e.oldText !== "" && e.oldText === input.oldText) return true;
  if (e.newText && input.newText && (input.newText.includes(e.newText) || e.newText.includes(input.newText))) return true;
  return near <= 2;
}

const sameText = (e: Pick<Entry, "oldText" | "newText">, i: Pick<LedgerInput, "oldText" | "newText">) => e.oldText === i.oldText && e.newText === i.newText;

/**
 * Open changes with the same text (the same word replaced in two places) are told apart by where
 * they are in the baseline, then by their order, which no edit elsewhere changes; never by the
 * nearest current position, which text typed above both makes the other one's (round 2, 5). When
 * that cannot settle it, an input is left `unsure`: it gets an entry (and identity) of its own rather
 * than another occurrence's, whose Ask thread would show on it.
 */
function matchTwins(entries: Entry[], inputs: LedgerInput[], out: Map<number, number>, taken: Set<number>, unsure: Set<number>): void {
  const groups = new Map<string, { e: number[]; i: number[]; decided: number[] }>();
  const keyOf = (x: { oldText: string; newText: string }) => JSON.stringify([x.oldText, x.newText]);
  entries.forEach((e, k) => {
    if (e.kind !== "change" || (e.state !== "open" && e.state !== "decided")) return;
    const g = groups.get(keyOf(e)) ?? { e: [], i: [], decided: [] };
    (e.state === "open" ? g.e : g.decided).push(k);
    groups.set(keyOf(e), g);
  });
  inputs.forEach((input, k) => {
    if (input.kind !== "change") return;
    groups.get(keyOf(input))?.i.push(k);
  });
  for (const g of groups.values()) {
    if (g.e.length + g.i.length <= 2) continue; // one and one (or fewer): nothing to tell apart
    // (Decided entries only join the count's other side: an Undo brings one back next to an open twin.)
    const link = (i: number, e: number) => {
      out.set(i, e);
      taken.add(e);
    };
    // The same place in the baseline, where that names exactly one of each.
    for (const i of g.i) {
      const b = inputs[i]!.base;
      if (b === undefined) continue;
      const hits = g.e.filter((e) => !taken.has(e) && entries[e]!.base === b);
      const rivals = g.i.filter((j) => inputs[j]!.base === b);
      if (hits.length === 1 && rivals.length === 1) link(i, hits[0]!);
    }
    // A decided one coming back (an Undo) at the one place in the baseline it had: its own entry, so
    // it keeps its tag and its Ask thread (final re-check, 5).
    for (const i of g.i) {
      const b = inputs[i]!.base;
      if (out.has(i) || b === undefined) continue;
      const hits = g.decided.filter((e) => !taken.has(e) && entries[e]!.base === b);
      const rivals = g.i.filter((j) => !out.has(j) && inputs[j]!.base === b);
      if (hits.length === 1 && rivals.length === 1) link(i, hits[0]!);
    }
    const restE = g.e.filter((e) => !taken.has(e)).sort((a, b) => entries[a]!.pos - entries[b]!.pos);
    const restI = g.i.filter((i) => !out.has(i)).sort((a, b) => inputs[a]!.pos - inputs[b]!.pos);
    // As many as before: in their order.
    if (restE.length === restI.length) restI.forEach((i, k) => link(i, restE[k]!));
    else for (const i of restI) unsure.add(i);
  }
}

function matchEntries(entries: Entry[], inputs: LedgerInput[]): Map<number, number> {
  const taken = new Set<number>();
  const out = new Map<number, number>();
  const unsure = new Set<number>();
  matchTwins(entries, inputs, out, taken, unsure);
  const pair = (pick: (e: Entry, i: LedgerInput) => number | null) => {
    const candidates: Array<{ i: number; e: number; score: number }> = [];
    inputs.forEach((input, i) => {
      if (out.has(i) || unsure.has(i)) return;
      entries.forEach((entry, e) => {
        if (taken.has(e) || entry.kind !== input.kind) return;
        const score = pick(entry, input);
        if (score !== null) candidates.push({ i, e, score });
      });
    });
    for (const c of candidates.sort((a, b) => a.score - b.score)) {
      if (out.has(c.i) || taken.has(c.e)) continue;
      out.set(c.i, c.e);
      taken.add(c.e);
    }
  };
  const distance = (e: Entry, i: LedgerInput) => Math.abs(e.pos - i.pos);
  // The same item: a proposal and a conflict by their key, a change and a comment by their text.
  pair((e, i) => {
    if (i.kind === "proposal" || i.kind === "conflict") return e.key === i.key ? 0 : null;
    if (i.kind === "comment") return e.key === i.key ? distance(e, i) : null;
    if (!sameText(e, i)) return null;
    if (e.state === "open") return distance(e, i);
    // A decided one coming back (an Undo): the one at its place in the baseline first.
    const there = e.base !== undefined && e.base === i.base ? 0 : 1e6;
    return distance(e, i) <= NEAR ? 1e9 + there + distance(e, i) : null;
  });
  // A change whose text moved on while it stayed open.
  pair((e, i) => (i.kind === "change" && e.state === "open" && grew(e, i) ? distance(e, i) : null));
  return out;
}

export interface Assigned {
  ledger: Ledger;
  /** Input id -> its entry. */
  byId: Record<string, Entry>;
}

/**
 * Numbers `inputs` (what the file has now, in document order) against the ledger. What disappeared
 * without having been marked as decided is "gone": a change typed back, a comment resolved. A
 * proposal and a conflict only ever disappear by being decided.
 */
export function assign(ledger: Ledger, inputs: readonly LedgerInput[], now: number): Assigned {
  const list = inputs.map((i) => ({ ...i, oldText: cut(i.oldText), newText: cut(i.newText) }));
  const deciding = list.some((i) => decidable(i.kind));
  let base = ledger;
  if (ledger.closed && deciding) {
    const back = matchEntries(ledger.entries, list);
    const undo = [...back].some(([i, e]) => decidable(list[i]!.kind) && ledger.entries[e]!.state === "decided");
    // A new review: the comments keep their numbers (they are in the file), the rest starts over.
    if (!undo) base = { ...emptyLedger(), comment: ledger.comment, entries: ledger.entries.filter((e) => e.kind === "comment") };
  }
  const entries = base.entries.map((e) => ({ ...e }));
  const counters = { change: base.change, comment: base.comment, proposal: base.proposal };
  const matched = matchEntries(entries, list);
  const seen = new Set(matched.values());
  const byId: Record<string, Entry> = {};
  list.forEach((input, i) => {
    const at = matched.get(i);
    if (at !== undefined) {
      const e = entries[at]!;
      Object.assign(e, { state: "open", oldText: input.oldText, newText: input.newText, pos: input.pos, base: input.base, key: input.key, ...(input.committed ? { letter: input.letter } : {}) });
      byId[input.id] = e;
      return;
    }
    const n = input.kind === "conflict" ? 0 : ++counters[input.kind];
    const e: Entry = { kind: input.kind, letter: input.letter, n, state: "open", key: input.key, oldText: input.oldText, newText: input.newText, pos: input.pos, at: now, uid: uidOf(input.kind, n, now), ...(input.base !== undefined ? { base: input.base } : {}) };
    entries.push(e);
    seen.add(entries.length - 1);
    byId[input.id] = e;
  });
  entries.forEach((e, i) => {
    if (!seen.has(i) && e.state === "open") e.state = e.kind === "proposal" || e.kind === "conflict" ? "decided" : "gone";
  });
  const open = entries.some((e) => decidable(e.kind) && e.state === "open");
  const any = entries.some((e) => decidable(e.kind));
  return { ledger: { ...counters, closed: any && !open, entries, ...(base.history ? { history: base.history } : {}) }, byId };
}

/** Marks entries as decided by the user (before the list is computed again without them). */
export function markDecided(ledger: Ledger, which: readonly Entry[]): Ledger {
  const hit = new Set(which.map((e) => `${e.kind}:${e.n}:${e.key}`));
  return { ...ledger, entries: ledger.entries.map((e) => (hit.has(`${e.kind}:${e.n}:${e.key}`) ? { ...e, state: "decided" } : e)) };
}

export interface Tally {
  /** Everything of the review that is or was to be decided. */
  total: number;
  decided: number;
  open: number;
  /** Changes of the review by who wrote them, and proposals. */
  by: { A: number; Y: number; O: number; P: number };
  conflicts: number;
}

export function tally(ledger: Ledger): Tally {
  const mine = ledger.closed ? [] : ledger.entries.filter((e) => decidable(e.kind) && e.state !== "gone");
  const h = ledger.closed ? undefined : ledger.history;
  const by = { A: h?.by.A ?? 0, Y: h?.by.Y ?? 0, O: h?.by.O ?? 0, P: h?.by.P ?? 0 };
  for (const e of mine) if (e.letter in by) by[e.letter as keyof typeof by]++;
  const decided = mine.filter((e) => e.state === "decided").length + (h?.decided ?? 0);
  const total = mine.length + (h?.decided ?? 0);
  return { total, decided, open: total - decided, by, conflicts: mine.filter((e) => e.kind === "conflict" && e.state === "open").length };
}

/** How many entries a stored ledger keeps before it drops old history (decided and gone items). */
export const KEPT = 600;

/**
 * Drops the oldest history of a long review so that its stored form stays small. Only decided and
 * gone entries are dropped: an open item keeps its entry (and with it its number) however many
 * there are. What was decided is still counted, in `history`, so "x of N decided" does not move.
 */
export function prune(l: Ledger, keep = KEPT): Ledger {
  let over = l.entries.length - keep;
  if (over <= 0) return l;
  const history: History = { decided: l.history?.decided ?? 0, by: { ...(l.history?.by ?? { A: 0, Y: 0, O: 0, P: 0 }) } };
  const entries = l.entries.filter((e) => {
    if (over <= 0 || e.state === "open") return true;
    over--;
    if (e.state === "decided" && decidable(e.kind)) {
      history.decided++;
      if (e.letter in history.by) history.by[e.letter as keyof History["by"]]++;
    }
    return false;
  });
  return { ...l, entries, history };
}

export function serializeLedger(l: Ledger): string {
  const kept = prune(l);
  const entries = kept.entries.map((e) => [e.kind, e.letter, e.n, e.state, e.key, e.oldText, e.newText, e.pos, e.at, e.uid, ...(e.base !== undefined ? [e.base] : [])]);
  const h = kept.history;
  return JSON.stringify({ v: 1, c: [l.change, l.comment, l.proposal], x: l.closed, e: entries, ...(h ? { h: [h.decided, h.by.A, h.by.Y, h.by.O, h.by.P] } : {}) });
}

export function parseLedger(s: string | null | undefined): Ledger {
  if (!s) return emptyLedger();
  try {
    const j = JSON.parse(s) as { v?: number; c?: number[]; x?: boolean; e?: unknown[][]; h?: number[] };
    if (j.v !== 1 || !Array.isArray(j.e)) return emptyLedger();
    // Ledgers stored before entries had a `uid` get one from what they have (kind, number, first seen).
    const entries = j.e.map(([kind, letter, n, state, key, oldText, newText, pos, at, uid, base]) => ({ kind, letter, n, state, key, oldText, newText, pos, at, uid: typeof uid === "string" ? uid : uidOf(kind as EntryKind, n as number, at as number), ...(typeof base === "number" ? { base } : {}) }) as Entry);
    const h = Array.isArray(j.h) ? j.h.map((x) => (typeof x === "number" && x >= 0 ? x : 0)) : null;
    const history = h ? { history: { decided: h[0] ?? 0, by: { A: h[1] ?? 0, Y: h[2] ?? 0, O: h[3] ?? 0, P: h[4] ?? 0 } } } : {};
    return { change: j.c?.[0] ?? 0, comment: j.c?.[1] ?? 0, proposal: j.c?.[2] ?? 0, closed: j.x === true, entries, ...history };
  } catch {
    return emptyLedger();
  }
}
