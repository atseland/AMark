/**
 * Three-way merge of text (base = last synced disk content, ours = editor text, theirs = new disk
 * content). Line level first; a cluster of conflicting lines is retried at word level. Comment
 * markers are single tokens, so the merge never cuts one in half. No conflict markers: a conflict
 * is reported and the caller keeps its own text.
 */
import { diffSeq, offsets, splitLines, tokenize } from "./diff";

export type Merge = { ok: true; text: string } | { ok: false };

type Resolver = ((base: string, ours: string, theirs: string) => string | null) | null;

interface E {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

/**
 * Both sides inserted the same thing next to each other, but the diff attached it to a replacement
 * on one side (`alpha beta` -> ours `ALPHA shared beta` is "replace alpha by `ALPHA shared`", theirs
 * `alpha shared beta` is "insert ` shared` after alpha"). Applying both would write the insertion
 * twice, so a pure insertion that the neighbouring replacement of the other side already ends or
 * starts with is dropped.
 */
function dropSharedInsertions(base: string[], A: E[], ownA: string[], B: E[], ownB: string[]): [E[], E[]] {
  const pure = (x: E) => x.aFrom === x.aTo;
  const tokens = (x: E, side: string[]) => side.slice(x.bFrom, x.bTo);
  const covered = (ins: E, insSide: string[], by: E[], bySide: string[]): boolean => {
    const t = tokens(ins, insSide);
    if (t.length === 0) return false;
    return by.some((r) => {
      if (pure(r)) return false;
      const rt = tokens(r, bySide);
      if (rt.length < t.length) return false;
      if (ins.aFrom === r.aTo && t.every((x, k) => rt[rt.length - t.length + k] === x)) return true;
      if (ins.aFrom === r.aFrom && t.every((x, k) => rt[k] === x)) return true;
      return false;
    });
  };
  // The same insertion can be aligned differently by the diff (`_ shared` vs `shared _`): slide pure
  // insertions as far left as the text allows so equal insertions get equal coordinates.
  const slide = (edits: E[], side: string[]): E[] =>
    edits.map((x, k) => {
      if (!pure(x)) return x;
      let { aFrom, bFrom, bTo } = x;
      const floor = k > 0 ? edits[k - 1]!.aTo : 0;
      while (aFrom > floor && bFrom > 0 && base[aFrom - 1] === side[bTo - 1] && side[bFrom - 1] === base[aFrom - 1]) {
        aFrom--;
        bFrom--;
        bTo--;
      }
      return { aFrom, aTo: aFrom, bFrom, bTo };
    });
  const SA = slide(A, ownA);
  const SB = slide(B, ownB);
  return [SA.filter((x) => !(pure(x) && covered(x, ownA, SB, ownB))), SB.filter((x) => !(pure(x) && covered(x, ownB, SA, ownA)))];
}

function merge3Seq(base: string[], ours: string[], theirs: string[], resolve: Resolver): string[] | null {
  const A0 = diffSeq(base, ours);
  const B0 = diffSeq(base, theirs);
  if (!A0 || !B0) return null;
  const [A, B] = dropSharedInsertions(base, A0, ours, B0, theirs);
  const out: string[] = [];
  const pushAll = (arr: string[]) => {
    for (const x of arr) out.push(x);
  };
  let pos = 0;
  let i = 0;
  let j = 0;
  const repl = (edits: E[], side: string[], s: number, e: number): string[] => {
    const r: string[] = [];
    let p = s;
    for (const x of edits) {
      for (const t of base.slice(p, x.aFrom)) r.push(t);
      for (const t of side.slice(x.bFrom, x.bTo)) r.push(t);
      p = x.aTo;
    }
    for (const t of base.slice(p, e)) r.push(t);
    return r;
  };
  while (i < A.length || j < B.length) {
    const a = A[i];
    const b = B[j];
    let first: E;
    if (a && (!b || a.aFrom < b.aFrom || (a.aFrom === b.aFrom && a.aTo === a.aFrom))) first = a;
    else first = b!;
    pushAll(base.slice(pos, first.aFrom));
    const s = first.aFrom;
    let e = first.aTo;
    const ae: E[] = [];
    const be: E[] = [];
    let ia = i;
    let ib = j;
    if (first === a) ae.push(A[ia++]!);
    else be.push(B[ib++]!);
    const overlaps = (x: E | undefined) => !!x && (x.aFrom < e || (x.aFrom === e && x.aTo === x.aFrom && s === e));
    for (;;) {
      const xa = A[ia];
      const xb = B[ib];
      if (overlaps(xa)) {
        ae.push(xa!);
        e = Math.max(e, xa!.aTo);
        ia++;
      } else if (overlaps(xb)) {
        be.push(xb!);
        e = Math.max(e, xb!.aTo);
        ib++;
      } else break;
    }
    i = ia;
    j = ib;
    if (ae.length && !be.length) pushAll(repl(ae, ours, s, e));
    else if (be.length && !ae.length) pushAll(repl(be, theirs, s, e));
    else {
      const o = repl(ae, ours, s, e);
      const t = repl(be, theirs, s, e);
      if (o.join("") === t.join("")) pushAll(o);
      else {
        const merged = resolve ? resolve(base.slice(s, e).join(""), o.join(""), t.join("")) : null;
        if (merged === null) return null;
        out.push(merged);
      }
    }
    pos = e;
  }
  pushAll(base.slice(pos));
  return out;
}

export function merge3Words(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  const r = merge3Seq(tokenize(base), tokenize(ours), tokenize(theirs), null);
  return r ? r.join("") : null;
}

export function merge3(base: string, ours: string, theirs: string): Merge {
  if (ours === theirs) return { ok: true, text: ours };
  if (base === ours) return { ok: true, text: theirs };
  if (base === theirs) return { ok: true, text: ours };
  const r = merge3Seq(splitLines(base), splitLines(ours), splitLines(theirs), merge3Words);
  return r ? { ok: true, text: r.join("") } : { ok: false };
}

/** Hunks of `prev -> next` in `next` coordinates, used to mark merged-in ranges as incoming. */
export { offsets };
