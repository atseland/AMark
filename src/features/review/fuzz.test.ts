/**
 * The review's record under random edits (M9, phase 6, round 3): several writers edit a text in
 * turn, and the changes the record gives are checked against what really happened, character by
 * character. The two rules (see `invariants.ts`):
 *
 * - R1: no change is shown as only yours ("in-app") when anything in it is not proven yours: text
 *   another writer typed, a baseline word another writer removed, or text you typed that another
 *   writer then cut into (and the other way round). Also after an accept is undone with an agent
 *   edit in between (`carryLanes`).
 * - R2: deciding one change (and the other halves of its footnotes) leaves every other change as it
 *   was.
 *
 * And: the record's diff replays to the new text; text a writer added is never hidden (in no change);
 * rejecting every change gives back the baseline.
 *
 * `AMARK_FUZZ_SEEDS=60000 npx vitest run src/features/review/fuzz.test.ts` runs a long session.
 */
import { describe, expect, it } from "vitest";
import { acceptWithLanes, computeChanges, rejectMany, rejectWithLanes, type Change } from "./changes";
import { editHunks } from "./diff";
import { decisionSet } from "./footnotes";
import { r2Problems } from "./invariants";
import { applyTextChange, carryLanes, lanesInit, writerKey, type Lane, type Lanes } from "./lanes";

const SEEDS = Number(process.env.AMARK_FUZZ_SEEDS ?? 1500);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One character of the current text: who wrote it (`base`: the baseline's own), and its edit. */
interface Ch {
  ch: string;
  who: Lane;
  /** Index in the baseline (baseline characters). */
  bi?: number;
  /** The write that added it (others' characters). */
  group?: number;
  /** Another writer cut into the run of text this character is in (and this one is left): who. */
  cutBy?: Lane;
}

interface World {
  baseline: string;
  text: string;
  lanes: Lanes;
  g: Ch[];
  /** Baseline index → the writers that removed it (one, unless it was put back and removed again). */
  removedBy: Map<number, Lane>;
  groups: number;
  /** What was done, for the report. */
  steps: string[];
}

const SEPS = [" ", " ", " ", ". ", ".\n", "\n\n", ", ", "\n- "];
const TOKENS = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

function edit(w: World, from: number, to: number, ins: string, lane: Lane): World {
  const next = w.text.slice(0, from) + ins + w.text.slice(to);
  // The record's diff must replay to the new text.
  let replay = w.text;
  for (const h of [...editHunks(w.text, next)].reverse()) replay = replay.slice(0, h.aFrom) + next.slice(h.bFrom, h.bTo) + replay.slice(h.aTo);
  expect(replay, "editHunks replays").toBe(next);
  const removedBy = new Map(w.removedBy);
  const g0 = w.g.map((x) => ({ ...x }));
  // Letters only: each writer has its own (base: w and a-k, you: u, agent: A, outside: O, Z), while a
  // digit can be removed and typed again by another ("0" → "A0" reads as keeping the 0).
  const certain = (x: Ch) => /\p{L}/u.test(x.ch);
  for (let i = from; i < to; i++) {
    const x = g0[i]!;
    if (x.who === "base") removedBy.set(x.bi!, lane);
    // Another writer's text cut into: what is left of that run (the same writer's characters next to
    // it) was written by both. Only letters count: a space, "!" or a full stop next to equal
    // text can be read as kept or as removed and typed again, and both readings are right.
    else if (writerKey(x.who) !== writerKey(lane) && certain(x)) {
      // The same write's characters joined to the cut by letters and digits only (a comma or a space
      // between can be the baseline's own, kept: then they are not one piece of text).
      const same = (y: Ch | undefined) => !!y && y.group === x.group && certain(y);
      if (i === from) for (let j = from - 1; same(g0[j]); j--) g0[j]!.cutBy = lane;
      if (i === to - 1) for (let j = to; same(g0[j]); j++) g0[j]!.cutBy = lane;
    }
  }
  const group = w.groups + 1;
  const g = [...g0.slice(0, from), ...[...ins].map((ch): Ch => ({ ch, who: lane, group })), ...g0.slice(to)];
  const lanes = applyTextChange(w.lanes, w.text, next, lane);
  const step = `${lane}: [${from},${to}) ${JSON.stringify(w.text.slice(from, to))} → ${JSON.stringify(ins)}  runs ${JSON.stringify(lanes.runs.map((x) => [x.len, x.lane]))} tombs ${JSON.stringify(lanes.tombs.map((t) => [t.pos, t.lane, t.text, ...(t.took ? [t.took] : [])]))}`;
  return { ...w, text: next, lanes, g, removedBy, groups: group, steps: [...w.steps, step] };
}

/** R1 and "never hidden" against the truth; returns the problems, in words. */
function check(w: World, cs: Change[]): string[] {
  const out: string[] = [];
  const at = (i: number) => cs.find((c) => i >= c.curFrom && i < c.curTo);
  // Every token another writer typed (u3, A2, O1, Z9) is in a change, and never in one shown as only yours unless it is yours.
  for (const m of w.text.matchAll(/[uAOZ]\d+/g)) {
    const i = m.index!;
    const who = w.g[i]!.who;
    const c = at(i);
    if (!c) out.push(`hidden ${m[0]} (${who})`);
    else if (c.origin === "in-app" && who !== "app") out.push(`R1: ${m[0]} of ${who} shown as yours`);
  }
  // Text another writer cut into is both of theirs: never in a change shown as only yours.
  w.g.forEach((x, i) => {
    if (!x.cutBy || !/\p{L}/u.test(x.ch)) return;
    const c = at(i);
    if (c?.origin === "in-app") out.push(`R1: ${x.cutBy} cut into ${x.who}'s ${JSON.stringify(x.ch)} at ${i}, shown as yours: ${JSON.stringify([c.oldText, c.newText])}`);
  });
  // A baseline word another writer removed is never in a change shown as only yours. A word is its
  // second letter, which no other word has (every word starts with "w": which "w" went reads either way).
  for (const m of w.baseline.matchAll(/w[a-z]/g)) {
    const i = m.index! + 1;
    const a = w.removedBy.get(i);
    if (!a || a === "app") continue;
    const c = cs.find((x) => i >= x.baseFrom && i < x.baseTo);
    if (!c) out.push(`hidden removal of ${m[0]} (${a})`);
    else if (c.origin === "in-app") out.push(`R1: removal of ${m[0]} by ${a} shown as yours`);
  }
  return out;
}

function world(seed: number): { w: World; r: () => number; pick: <T>(xs: T[]) => T } {
  const r = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const nw = 4 + Math.floor(r() * 8);
  let base = "";
  // Some words are numbers (round 4: a sign before a number, or numbers joined, is a change).
  for (let i = 0; i < nw; i++) base += `${r() < 0.25 ? `${i + 1}0` : `w${String.fromCharCode(97 + i)}`}${pick(SEPS)}`;
  base = base.trimEnd() + ".\n";
  const w: World = { baseline: base, text: base, lanes: lanesInit(base.length), g: [...base].map((ch, bi) => ({ ch, who: "base", bi })), removedBy: new Map(), groups: 0, steps: [] };
  return { w, r, pick };
}

function randomEdit(w: World, r: () => number, pick: <T>(xs: T[]) => T, n: { u: number; a: number; o: number }): World {
  const k0 = r();
  const lane: Lane = k0 < 0.4 ? "app" : k0 < 0.6 ? "a:e1" : k0 < 0.8 ? "a:e2" : "incoming";
  const bounds = [0];
  for (const m of w.text.matchAll(TOKENS)) bounds.push(m.index! + m[0].length);
  if (r() < 0.15) {
    const m = meaningEdit(w, r, pick, lane);
    if (m) return m;
  }
  const charMode = r() < 0.15;
  let from = charMode ? Math.floor(r() * w.text.length) : pick(bounds);
  let to = charMode ? Math.min(w.text.length - 1, from + Math.floor(r() * 6)) : pick(bounds.filter((b) => b >= from && b <= from + 30));
  if (to >= w.text.length) to = w.text.length - 1;
  if (from > to) from = to;
  const tok = () => (lane === "app" ? `u${n.u++}` : lane === "incoming" ? `O${n.o++}` : `A${n.a++}`);
  const k = r();
  const ins = k < 0.3 ? "" : k < 0.55 ? tok() : k < 0.7 ? ` ${tok()} ` : k < 0.8 ? `${tok()}!` : k < 0.9 ? `${tok()}, ${tok()}` : `\n\n${tok()}.\n`;
  if (from === to && !ins) return w;
  return edit(w, from, to, ins, lane);
}

/** Joins two words or numbers, splits one, or puts a sign before a number (round 4, item 1). */
function meaningEdit(w: World, r: () => number, pick: <T>(xs: T[]) => T, lane: Lane): World | null {
  const t = w.text;
  const k = r();
  const at = (re: RegExp) => [...t.matchAll(re)].map((m) => m.index!);
  if (k < 0.35) {
    const xs = at(/(?<=[\p{L}\p{N}]) (?=[\p{L}\p{N}])/gu);
    if (!xs.length) return null;
    const i = pick(xs);
    return edit(w, i, i + 1, "", lane);
  }
  if (k < 0.55) {
    const xs = at(/(?<=[\p{L}\p{N}])(?=[\p{L}\p{N}])/gu);
    if (!xs.length) return null;
    const i = pick(xs);
    return edit(w, i, i, " ", lane);
  }
  if (k < 0.75) {
    // Round 5: a symbol, a quote, or an invisible or direction character in or beside a word or number.
    const xs = at(/(?<=[\p{L}\p{N}])|(?=[\p{L}\p{N}])/gu);
    if (!xs.length) return null;
    const i = pick(xs);
    return edit(w, i, i, pick(["₹", "≠", "&", "×", "°", "@", "^", "'", '"', "|", "~~", "\u200B", "\u2060", "\u00AD", "\u202E", "\uFEFF", "\u034F"]), lane);
  }
  const xs = at(/(?<![\p{L}\p{N}\-+>~])(?=\p{N})/gu);
  if (!xs.length) return null;
  const i = pick(xs);
  return edit(w, i, i, pick(["-", ">", "+", "~"]), lane);
}

/**
 * What a text says, written down here on its own (the review's `isCosmetic` must agree, round 5):
 * every character but spacing, with a bullet at the start of a line read as a bullet. Only spacing
 * (paragraph breaks too, a known limit) may be hidden.
 */
function sense(t: string): string {
  return t
    .replace(/(^|\n)[ \t]*[-*+](?=[ \t])/g, "$1•")
    .split(/\p{White_Space}+/u)
    .filter(Boolean)
    .join(" ");
}

describe("the review's record under random edits", () => {
  it(`R1, R2, replay, nothing hidden, reject all gives the baseline (${SEEDS} seeds)`, () => {
    const problems: string[] = [];
    const counts = { r2: 0, undo: 0, decisions: 0 };
    const only = process.env.AMARK_FUZZ_SEED ? Number(process.env.AMARK_FUZZ_SEED) : null;
    for (let seed = only ?? 1; seed <= (only ?? SEEDS) && problems.length < 5; seed++) {
      const { w: w0, r, pick } = world(seed);
      let w = w0;
      const n = { u: 0, a: 0, o: 0 };
      const ne = 2 + Math.floor(r() * 4);
      for (let e = 0; e < ne; e++) w = randomEdit(w, r, pick, n);
      const computed = computeChanges({ baseline: w.baseline, current: w.text, lanes: w.lanes });
      const cs = computed.changes;
      const say = (p: string) =>
        problems.push(
          `seed ${seed}: ${p}\n  base ${JSON.stringify(w.baseline)}\n  ${w.steps.join("\n  ")}\n  text ${JSON.stringify(w.text)}\n  changes ${JSON.stringify(cs.map((c) => [c.origin, c.oldText, c.newText]))}`,
        );
      for (const p of check(w, cs)) say(p);
      // Rule C (round 6): a hidden change any other writer had a hand in differs only in spacing at
      // line ends, judged here on its own: every line the same once that spacing is cut.
      for (const h of computed.all.filter((x) => x.cosmetic)) {
        // An insertion can stand at any place equal characters allow ("\n" put beside "\n"): it is
        // theirs when it is theirs at every such place.
        const places: number[] = [h.curFrom];
        if (!h.oldText) {
          const len = h.curTo - h.curFrom;
          for (let f = h.curFrom; f > 0 && w.text[f - 1] === w.text[f - 1 + len]; ) places.push(--f);
          for (let f = h.curFrom; f + len < w.text.length && w.text[f] === w.text[f + len]; ) places.push(++f);
        }
        const someoneElse = (f: number) => w.g.slice(f, f + h.curTo - h.curFrom).some((x) => x.who !== "app" && x.who !== "base");
        // A removal too: the baseline characters it took can be any run of equal ones.
        const gone: number[] = [h.baseFrom];
        if (!h.newText) {
          const len = h.baseTo - h.baseFrom;
          const b = w.baseline;
          for (let f = h.baseFrom; f > 0 && b[f - 1] === b[f - 1 + len]; ) gone.push(--f);
          for (let f = h.baseFrom; f + len < b.length && b[f] === b[f + len]; ) gone.push(++f);
        }
        const removedByOther = (f: number) => [...w.removedBy].some(([i, a]) => a !== "app" && i >= f && i < f + h.baseTo - h.baseFrom);
        const theirs = (h.newText ? places.every(someoneElse) : false) || gone.every(removedByOther);
        const cut = (t: string) => t.split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n");
        if (theirs && cut(h.oldText) !== cut(h.newText)) say(`hidden: ${JSON.stringify([h.writer, h.oldText, h.newText])}`);
      }
      // Reject all gives back the baseline (formatting-only differences are not listed).
      const all = rejectWithLanes(w.text, w.lanes, cs).text;
      if (all !== rejectMany(w.text, cs)) say("rejectWithLanes and rejectMany disagree");
      // A change of spacing or Markdown punctuation only is not listed, so it stays.
      // Joined or split words and signs on numbers are never hidden, so rejecting all puts them back too.
      if (all !== w.baseline && sense(all) !== sense(w.baseline)) say(`reject all gives ${JSON.stringify(all)}`);
      if (!cs.length) continue;
      // R2: one decision, either way, leaves the others.
      const c = pick(cs);
      const set = decisionSet(cs, [c]);
      const decided = new Set(set.map((x) => x.id));
      const rj = rejectWithLanes(w.text, w.lanes, set);
      const rjAll = computeChanges({ baseline: w.baseline, current: rj.text, lanes: rj.lanes });
      const afterReject = rjAll.changes;
      const rec = (l: Lanes, cs2: Change[]) =>
        `\n  then runs ${JSON.stringify(l.runs.map((x) => [x.len, x.lane]))} tombs ${JSON.stringify(l.tombs.map((t) => [t.pos, t.lane, t.text, ...(t.took ? [t.took] : [])]))}\n  then ${JSON.stringify(cs2.map((x) => [x.origin, x.oldText, x.newText, ...(x.unproven ? ["unproven"] : [])]))}`;
      for (const l of r2Problems(w.baseline, computed.all, decided, "reject", w.baseline, rjAll.all)) say(`R2: rejecting ${c.origin} ${JSON.stringify([c.oldText, c.newText])}: ${l}${rec(rj.lanes, afterReject)}`);
      const ac = acceptWithLanes(w.baseline, w.lanes, set);
      const acAll = computeChanges({ baseline: ac.baseline, current: w.text, lanes: ac.lanes });
      const afterAccept = acAll.changes;
      for (const l of r2Problems(w.baseline, computed.all, decided, "accept", ac.baseline, acAll.all)) say(`R2: accepting ${c.origin} ${JSON.stringify([c.oldText, c.newText])}: ${l}${rec(ac.lanes, afterAccept)}`);
      counts.decisions += 2;
      // Undo of that accept with an agent edit in between: R1 against what really happened.
      const mid: World = { ...w, baseline: ac.baseline, lanes: ac.lanes };
      const bounds = [0];
      for (const m of mid.text.matchAll(TOKENS)) bounds.push(m.index! + m[0].length);
      const from = pick(bounds);
      let to = pick(bounds.filter((x) => x >= from && x <= from + 20));
      if (to >= mid.text.length) to = Math.max(from, mid.text.length - 1);
      const ins = r() < 0.4 ? "" : r() < 0.5 ? "Z9" : " Z9 ";
      if (from === to && !ins) continue;
      // The intervening edit is recorded against the accepted baseline; the truth is kept against the old one.
      const mid2 = edit(mid, from, to, ins, "a:e9");
      const fin: World = { ...mid2, baseline: w.baseline, lanes: carryLanes(w.lanes, w.text, mid2.lanes, mid2.text) };
      const fc = computeChanges({ baseline: fin.baseline, current: fin.text, lanes: fin.lanes }).changes;
      counts.undo++;
      for (const p of check(fin, fc))
        if (p.startsWith("R1"))
          problems.push(
            `seed ${seed}: after accepting ${JSON.stringify([c.origin, c.oldText, c.newText])}, an agent edit and Undo of the accept: ${p}\n  base ${JSON.stringify(fin.baseline)}\n  ${fin.steps.join("\n  ")}\n  carried runs ${JSON.stringify(fin.lanes.runs.map((x) => [x.len, x.lane]))} tombs ${JSON.stringify(fin.lanes.tombs.map((t) => [t.pos, t.lane, t.text, ...(t.took ? [t.took] : [])]))}\n  text ${JSON.stringify(fin.text)}\n  changes ${JSON.stringify(fc.map((x) => [x.origin, x.oldText, x.newText]))}`,
          );
    }
    expect(problems.join("\n\n")).toBe("");
    if (only === null) expect(counts.decisions).toBeGreaterThan(SEEDS);
  }, 600000);
});
