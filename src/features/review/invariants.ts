/**
 * The two rules of the review's record (M9, phase 6, rounds 3 and 4), as checks the tests and the
 * fuzz run:
 *
 * - R1, fail closed on authorship: no text is shown as yours unless the record proves you wrote it.
 * - R2, a decision touches only its own change: after accepting or rejecting one change (and the
 *   other halves of its footnotes), every other change is still there with its writer, old text and
 *   new text.
 *
 * R2 is checked by replay (round 4, item 6): every change is turned into the operation it stands for
 * (which writer removed which baseline characters, at which place, and put in which characters), in
 * one canonical form, so a change shown cut a little differently (its shared ends, a removal slid
 * along equal characters) is the same operation. The operations left after a decision must be the
 * operations before it, without the decided ones, in the same order: a punctuation mark moved from
 * one change to another, words in another order, or text passed from one agent call to another are
 * all differences.
 */
import { hiddenAs, type Change } from "./changes";
import { core } from "./diff";

export { core };

/** One writer's operation on the baseline: [from, to) of it removed and `ins` put in its place. */
export interface Op {
  writer: string;
  from: number;
  removed: string;
  ins: string;
  /** Written by you alone (rule C, round 6: only then is more than trailing spacing hidden). */
  you: boolean;
}

/** A pure removal or insertion `o` slid as far left in `frame` as equal characters allow. */
function slid(frame: string, o: Op): Op {
  let { from, removed, ins } = o;
  if (!ins) {
    while (from > 0 && removed && frame[from - 1] === removed[removed.length - 1]) {
      removed = frame[from - 1] + removed.slice(0, -1);
      from--;
    }
  } else if (!removed) {
    while (from > 0 && frame[from - 1] === ins[ins.length - 1]) {
      ins = frame[from - 1] + ins.slice(0, -1);
      from--;
    }
  }
  return { ...o, from, removed, ins };
}

/** `o` without the characters its two sides share at their ends. */
function trimmed(o: Op): Op {
  let { from, removed, ins } = o;
  while (removed && ins && removed[0] === ins[0]) {
    removed = removed.slice(1);
    ins = ins.slice(1);
    from++;
  }
  while (removed && ins && removed[removed.length - 1] === ins[ins.length - 1]) {
    removed = removed.slice(0, -1);
    ins = ins.slice(0, -1);
  }
  return { ...o, from, removed, ins };
}

/**
 * The operations of `changes` (with the cosmetic ones, `Computed.all`) on `frame`, in order, in one
 * form however the changes are cut: next operations of the same writer are one operation (from the first's start to the last's end, the text between them kept), so one writer's
 * edit shown as one change or as two is the same, and operations of spacing or formatting only are
 * left out once joined (one may stand alone and be hidden, then be part of a bigger edit). Each is
 * without the characters its two sides share at their ends, and a pure removal or insertion is slid
 * as far left as equal characters allow. `shift` gives where a change's baseline place is in
 * `frame` (after an acceptance, the baseline with the accepted changes in).
 */
export function opsOf(frame: string, changes: readonly Change[], shift: (c: Change) => number = () => 0): Op[] {
  const out: Op[] = [];
  for (const c of changes) {
    const n = shift(c);
    const o = trimmed({ writer: c.writer ?? c.origin, you: c.origin === "in-app" && !c.unproven, from: c.baseFrom + n, removed: frame.slice(c.baseFrom + n, c.baseTo + n), ins: c.newText });
    const last = out[out.length - 1];
    if (last && last.writer === o.writer && last.from + last.removed.length <= o.from) {
      const kept = frame.slice(last.from + last.removed.length, o.from);
      out[out.length - 1] = trimmed({ writer: o.writer, you: last.you && o.you, from: last.from, removed: frame.slice(last.from, o.from + o.removed.length), ins: last.ins + kept + o.ins });
    } else out.push(o);
  }
  // Hidden as computeChanges hides (rule C, round 6): yours by spacing or formatting only, judged
  // with the text around it (round 5, item 8); anyone else's by trailing spacing only.
  return out.map((o) => slid(frame, o)).filter((o) => !hiddenAs(o.you, frame, o.from, o.from + o.removed.length, frame.slice(0, o.from) + o.ins + frame.slice(o.from + o.removed.length), o.from, o.from + o.ins.length));
}

const word = (o: Op) => `${o.writer} @${o.from} ${JSON.stringify(o.removed)}→${JSON.stringify(o.ins)}`;

/**
 * R2: what differs between the operations of `before` without the `decided` ones and those of
 * `after`, in words (empty when nothing does). `verb` says what was done with the decided changes:
 * after an acceptance the baseline is `before`'s with them in, and the places after each move by
 * what it added.
 */
export function r2Problems(baseline: string, before: readonly Change[], decided: ReadonlySet<string>, verb: "accept" | "reject", afterBaseline: string, after: readonly Change[]): string[] {
  const done = before.filter((c) => decided.has(c.id));
  // The baseline the decision must give, built here from the decided changes (round 5, item 8): an
  // acceptance puts their new text in, right to left (at one place the later one first).
  const expected =
    verb === "reject"
      ? baseline
      : [...done]
          .sort((x, y) => y.baseFrom - x.baseFrom || y.curFrom - x.curFrom)
          .reduce((t, c) => t.slice(0, c.baseFrom) + c.newText + t.slice(c.baseTo), baseline);
  if (expected !== afterBaseline) return [`expected the baseline ${JSON.stringify(expected)}, got ${JSON.stringify(afterBaseline)}`];
  const shift = (c: Change) => (verb === "reject" ? 0 : done.filter((d) => d.baseTo <= c.baseFrom && !(d.baseTo === c.baseFrom && d.baseFrom === c.baseFrom && d.curFrom > c.curFrom)).reduce((n, d) => n + (d.curTo - d.curFrom) - (d.baseTo - d.baseFrom), 0));
  const want = opsOf(expected, before.filter((c) => !decided.has(c.id)), shift).map(word);
  const got = opsOf(afterBaseline, after).map(word);
  const out: string[] = [];
  const n = Math.max(want.length, got.length);
  for (let i = 0; i < n; i++) if (want[i] !== got[i]) out.push(`expected ${want[i] ?? "nothing"}, got ${got[i] ?? "nothing"}`);
  return out;
}
