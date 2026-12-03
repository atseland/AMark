/**
 * Text diff: lines first (cheap, anchors the big picture), then words inside the changed line
 * blocks. Results are character ranges, so callers can map them back to documents.
 *
 * `tokenize` is the word/space/punctuation tokeniser; callers that want comment markers to be
 * atomic strip them first (see changes.ts) so a marker can never be cut in half.
 */

import { COMMENT_TOKEN } from "../comments/markerGrammar";

export interface Hunk {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

// A comment marker is one token: it can never be split by a word diff or a merge.
const TOKEN_RE = new RegExp(COMMENT_TOKEN + String.raw`|\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]`, "gu");

export function tokenize(s: string): string[] {
  return s.match(TOKEN_RE) ?? [];
}

export function splitLines(s: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", start)) {
    out.push(s.slice(start, i + 1));
    start = i + 1;
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

interface Edit {
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

/**
 * Myers O(ND) diff over arrays of strings. Returns changed index ranges, or null when the edit
 * distance exceeds `maxD` (caller falls back to a coarse replace).
 */
export function diffSeq(a: string[], b: string[], maxD = 2000): Edit[] | null {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [{ aFrom: pre, aTo: pre + n, bFrom: pre, bTo: pre + m }];

  const max = Math.min(n + m, maxD);
  const offset = max + 1;
  const trace: Int32Array[] = [];
  let v = new Int32Array(2 * max + 3);
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!;
      else x = v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[pre + x] === b[pre + y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(v);
    v = next;
  }
  if (found < 0) return null;

  // Backtrack.
  const edits: Array<{ x: number; y: number; kind: "del" | "ins" }> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d]!;
    const k = x - y;
    const down = k === -d || (k !== d && prev[offset + k - 1]! < prev[offset + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > (down ? prevX : prevX + 1) && y > (down ? prevY + 1 : prevY)) {
      x--;
      y--;
    }
    if (down) edits.push({ x: prevX, y: prevY, kind: "ins" });
    else edits.push({ x: prevX, y: prevY, kind: "del" });
    x = prevX;
    y = prevY;
  }
  edits.reverse();
  // Merge consecutive single-element edits into ranges.
  const out: Edit[] = [];
  for (const e of edits) {
    const last = out[out.length - 1];
    const aFrom = pre + e.x;
    const bFrom = pre + e.y;
    const aTo = aFrom + (e.kind === "del" ? 1 : 0);
    const bTo = bFrom + (e.kind === "ins" ? 1 : 0);
    if (last && last.aTo === aFrom && last.bTo === bFrom) {
      last.aTo = aTo;
      last.bTo = bTo;
    } else out.push({ aFrom, aTo, bFrom, bTo });
  }
  return out;
}

/**
 * {@link diffSeq} that never gives up on the whole: when the edit distance is over the budget, the
 * sequences are cut at the items that occur once in each and keep their order (the longest such
 * run), and the stretches between them are diffed on their own (a stretch over the budget is one
 * replacement). So two large edits far apart never take the untouched part between them along.
 */
export function diffSeqAnchored(a: string[], b: string[], maxD = 2000): Edit[] {
  const whole = diffSeq(a, b, maxD);
  if (whole) return whole;
  const count = (xs: string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  const ca = count(a);
  const cb = count(b);
  const atB = new Map<string, number>();
  b.forEach((x, j) => cb.get(x) === 1 && atB.set(x, j));
  const pairs: Array<[number, number]> = [];
  a.forEach((x, i) => {
    if (ca.get(x) === 1 && atB.has(x)) pairs.push([i, atB.get(x)!]);
  });
  // Longest run of pairs increasing in b (patience sorting).
  const tails: number[] = [];
  const prev: number[] = [];
  pairs.forEach(([, j], k) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < j) lo = mid + 1;
      else hi = mid;
    }
    prev[k] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = k;
  });
  const anchors: Array<[number, number]> = [];
  for (let k = tails.length ? tails[tails.length - 1]! : -1; k >= 0; k = prev[k]!) anchors.unshift(pairs[k]!);
  const out: Edit[] = [];
  let pa = 0;
  let pb = 0;
  for (const [i, j] of [...anchors, [a.length, b.length] as [number, number]]) {
    if (i > pa || j > pb) {
      const sub = diffSeq(a.slice(pa, i), b.slice(pb, j), maxD) ?? [{ aFrom: 0, aTo: i - pa, bFrom: 0, bTo: j - pb }];
      for (const e of sub) out.push({ aFrom: pa + e.aFrom, aTo: pa + e.aTo, bFrom: pb + e.bFrom, bTo: pb + e.bTo });
    }
    pa = i + 1;
    pb = j + 1;
  }
  return out;
}

/** What differs between two texts: both without the start and end they share. */
export function core(a: string, b: string): [string, string] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  return [a.slice(p, a.length - q), b.slice(p, b.length - q)];
}

export function offsets(parts: string[]): number[] {
  const o: number[] = [0];
  for (const p of parts) o.push(o[o.length - 1]! + p.length);
  return o;
}

/**
 * Word-level diff of two strings. When the edit distance is huge, the words that occur once on each
 * side anchor it ({@link diffSeqAnchored}): only a stretch between two anchors can become one coarse
 * hunk, never the whole text (round 4, item 5).
 */
export function diffWords(a: string, b: string): Hunk[] {
  if (a === b) return [];
  const ta = tokenize(a);
  const tb = tokenize(b);
  const edits = diffSeqAnchored(ta, tb);
  const oa = offsets(ta);
  const ob = offsets(tb);
  return edits.map((e) => ({ aFrom: oa[e.aFrom]!, aTo: oa[e.aTo]!, bFrom: ob[e.bFrom]!, bTo: ob[e.bTo]! }));
}

function similar(a: string, b: string): boolean {
  const ta = new Set(tokenize(a).filter((t) => t.trim() !== ""));
  const tb = new Set(tokenize(b).filter((t) => t.trim() !== ""));
  if (ta.size === 0 || tb.size === 0) return false;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / (ta.size + tb.size - common) >= 0.34;
}

/**
 * A block of changed lines: pair lines by position and word-diff the similar pairs; unpaired lines are
 * whole insertions or deletions (a word diff across lines would happily align a stray "." with a
 * later one and produce odd hunks).
 */
function refineBlock(a: string, b: string): Hunk[] {
  const la = splitLines(a);
  const lb = splitLines(b);
  if (la.length === 1 && lb.length === 1) return diffWords(a, b);
  const oa = offsets(la);
  const ob = offsets(lb);
  const k = Math.min(la.length, lb.length);
  const out: Hunk[] = [];
  for (let i = 0; i < k; i++) {
    const pa = a.slice(oa[i], oa[i + 1]);
    const pb = b.slice(ob[i], ob[i + 1]);
    if (similar(pa, pb)) {
      for (const h of diffWords(pa, pb)) out.push({ aFrom: oa[i]! + h.aFrom, aTo: oa[i]! + h.aTo, bFrom: ob[i]! + h.bFrom, bTo: ob[i]! + h.bTo });
    } else {
      const h = withoutCommonEnds(pa, pb);
      if (h) out.push({ aFrom: oa[i]! + h.aFrom, aTo: oa[i]! + h.aTo, bFrom: ob[i]! + h.bFrom, bTo: ob[i]! + h.bTo });
    }
  }
  if (la.length > k) out.push({ aFrom: oa[k]!, aTo: a.length, bFrom: b.length, bTo: b.length });
  if (lb.length > k) out.push({ aFrom: a.length, aTo: a.length, bFrom: ob[k]!, bTo: b.length });
  return out;
}

/**
 * A line rewritten as a whole, without the tokens both versions start and end with: the list bullet,
 * the heading marks, the final full stop and the line break stay out of the change (a struck "- " or
 * ⏎ claims a removal of syntax that is still there).
 */
function withoutCommonEnds(a: string, b: string): Hunk | null {
  const ta = tokenize(a);
  const tb = tokenize(b);
  let pre = 0;
  while (pre < ta.length && pre < tb.length && ta[pre] === tb[pre]) pre++;
  let suf = 0;
  while (suf < ta.length - pre && suf < tb.length - pre && ta[ta.length - 1 - suf] === tb[tb.length - 1 - suf]) suf++;
  const oa = offsets(ta);
  const ob = offsets(tb);
  const h = { aFrom: oa[pre]!, aTo: oa[ta.length - suf]!, bFrom: ob[pre]!, bTo: ob[tb.length - suf]! };
  // Tokens cover the whole line only when the tokeniser took every character (it always does).
  if (oa[ta.length] !== a.length || ob[tb.length] !== b.length) return { aFrom: 0, aTo: a.length, bFrom: 0, bTo: b.length };
  return h.aFrom === h.aTo && h.bFrom === h.bTo ? null : h;
}

/**
 * Diff of two documents: line diff, refined to words inside each changed block. `merge` false keeps
 * hunks that touch apart (the review splits and joins them by who wrote them).
 */
export function diffText(a: string, b: string, merge = true): Hunk[] {
  if (a === b) return [];
  const la = splitLines(a);
  const lb = splitLines(b);
  // Lines that occur once on each side anchor a large rewrite: an untouched paragraph between two
  // rewritten ones stays out of every hunk (round 4, item 5).
  const edits = diffSeqAnchored(la, lb);
  const oa = offsets(la);
  const ob = offsets(lb);
  const out: Hunk[] = [];
  for (const e of edits) {
    const aFrom = oa[e.aFrom]!;
    const aTo = oa[e.aTo]!;
    const bFrom = ob[e.bFrom]!;
    const bTo = ob[e.bTo]!;
    if (aTo === aFrom || bTo === bFrom) {
      out.push({ aFrom, aTo, bFrom, bTo });
      continue;
    }
    for (const h of refineBlock(a.slice(aFrom, aTo), b.slice(bFrom, bTo))) {
      out.push({ aFrom: aFrom + h.aFrom, aTo: aFrom + h.aTo, bFrom: bFrom + h.bFrom, bTo: bFrom + h.bTo });
    }
  }
  return merge ? mergeAdjacent(out) : out;
}

export function mergeAdjacent(h: Hunk[]): Hunk[] {
  const out: Hunk[] = [];
  for (const x of h) {
    const last = out[out.length - 1];
    if (last && last.aTo === x.aFrom && last.bTo === x.bFrom) {
      last.aTo = x.aTo;
      last.bTo = x.bTo;
    } else out.push({ ...x });
  }
  return out;
}

/**
 * Minimal edits that turn `prev` into `next`, as ranges in `prev` plus the inserted length. Used to
 * keep per-character provenance in step with the text. Cheap for typing (one hunk).
 */
export function editHunks(prev: string, next: string): Hunk[] {
  if (prev === next) return [];
  let pre = 0;
  const max = Math.min(prev.length, next.length);
  while (pre < max && prev.charCodeAt(pre) === next.charCodeAt(pre)) pre++;
  let suf = 0;
  while (suf < max - pre && prev.charCodeAt(prev.length - 1 - suf) === next.charCodeAt(next.length - 1 - suf)) suf++;
  let aTo = prev.length - suf;
  let bTo = next.length - suf;
  // Typing (only an insertion or only a removal) is one hunk. A replacement is diffed even when it is
  // short: the provenance records it piece by piece (what was kept stays the baseline's), and that
  // record is what tells writers apart. The diff compares lines, then words inside each changed block
  // of lines ({@link blockHunks}): widen the cut to the lines it is in (the widened parts are the same
  // on both sides), or a line or word cut short on one side never matches its twin. Each hunk then gives back the characters it
  // starts and ends with on both sides, so it never claims text outside what changed.
  if (aTo === pre || bTo === pre || (aTo - pre <= 2 && bTo - pre <= 2)) return [{ aFrom: pre, aTo, bFrom: pre, bTo }];
  const from = pre === 0 ? 0 : prev.lastIndexOf("\n", pre - 1) + 1;
  const eol = prev.indexOf("\n", aTo);
  const k = Math.min(eol < 0 ? prev.length - aTo : eol + 1 - aTo, suf);
  aTo += k;
  bTo += k;
  const out: Hunk[] = [];
  const a = prev.slice(from, aTo);
  const b = next.slice(from, bTo);
  for (const h of blockHunks(a, b)) {
    let x = { aFrom: from + h.aFrom, aTo: from + h.aTo, bFrom: from + h.bFrom, bTo: from + h.bTo };
    while (x.aFrom < x.aTo && x.bFrom < x.bTo && prev.charCodeAt(x.aFrom) === next.charCodeAt(x.bFrom)) x = { ...x, aFrom: x.aFrom + 1, bFrom: x.bFrom + 1 };
    while (x.aFrom < x.aTo && x.bFrom < x.bTo && prev.charCodeAt(x.aTo - 1) === next.charCodeAt(x.bTo - 1)) x = { ...x, aTo: x.aTo - 1, bTo: x.bTo - 1 };
    if (x.aFrom < x.aTo || x.bFrom < x.bTo) out.push(x);
  }
  for (let i = 0; i < out.length; i++) out[i] = toLines(prev, next, out[i]!, i > 0 ? out[i - 1]!.aTo : 0, i + 1 < out.length ? out[i + 1]!.aFrom : prev.length);
  return out;
}

/**
 * Lines first, then words inside each block of changed lines (round 5, item 4): the word diff's
 * budget is spent per block, so a call that rewrites 48 paragraphs is 48 hunks, never one. Inside a
 * block the words are compared across its lines, so joining or splitting lines stays a small edit.
 */
function blockHunks(a: string, b: string): Hunk[] {
  const la = splitLines(a);
  const lb = splitLines(b);
  const oa = offsets(la);
  const ob = offsets(lb);
  // A blank line can pair across a paragraph split ("A. B." → "A.⏎⏎New.⏎⏎B."), cutting one insertion in
  // two: a block that only adds or only removes lines joins the changed block beside it when only
  // blank lines stand between them.
  const edits: Edit[] = [];
  const blankA = (f: number, t: number) => la.slice(f, t).every((l) => l.trim() === "");
  for (const e of diffSeqAnchored(la, lb)) {
    const last = edits[edits.length - 1];
    const pure = (x: Edit) => x.aFrom === x.aTo || x.bFrom === x.bTo;
    if (last && (pure(last) || pure(e)) && blankA(last.aTo, e.aFrom) && e.aFrom - last.aTo === e.bFrom - last.bTo) {
      edits[edits.length - 1] = { aFrom: last.aFrom, aTo: e.aTo, bFrom: last.bFrom, bTo: e.bTo };
    } else edits.push({ ...e });
  }
  const out: Hunk[] = [];
  for (const e of edits) {
    const aFrom = oa[e.aFrom]!;
    const aTo = oa[e.aTo]!;
    const bFrom = ob[e.bFrom]!;
    const bTo = ob[e.bTo]!;
    if (aFrom === aTo || bFrom === bTo) {
      out.push({ aFrom, aTo, bFrom, bTo });
      continue;
    }
    for (const h of diffWords(a.slice(aFrom, aTo), b.slice(bFrom, bTo))) out.push({ aFrom: aFrom + h.aFrom, aTo: aFrom + h.aTo, bFrom: bFrom + h.bFrom, bTo: bFrom + h.bTo });
  }
  return out;
}

/**
 * A pure insertion or deletion next to text that repeats its edge can stand at several places
 * ("A.⏎" + "⏎[^n]: A note.⏎" is also "A" + ".⏎⏎[^n]: A note" + ".⏎"). Of those, the one made of
 * whole lines, else the one ending a line, else the one found: the record then holds whole
 * paragraphs, as the review shows them. Never past the hunks beside it (`lo`, `hi` in `prev`).
 */
function toLines(prev: string, next: string, h: Hunk, lo: number, hi: number): Hunk {
  const ins = h.aFrom === h.aTo;
  if (ins === (h.bFrom === h.bTo)) return h;
  const score = (x: Hunk) => {
    const t = ins ? next.slice(x.bFrom, x.bTo) : prev.slice(x.aFrom, x.aTo);
    return (t.endsWith("\n") ? 2 : 0) + (x.aFrom === 0 || prev[x.aFrom - 1] === "\n" ? 1 : 0);
  };
  const step = (x: Hunk, d: 1 | -1): Hunk | null => {
    if (ins) {
      // `next` holds the text at [bFrom, bTo); `prev[aFrom]` follows it.
      if (d > 0 ? x.aFrom >= hi || prev[x.aFrom] !== next[x.bFrom] : x.aFrom <= lo || prev[x.aFrom - 1] !== next[x.bTo - 1]) return null;
    } else if (d > 0 ? x.aTo >= hi || prev[x.aFrom] !== prev[x.aTo] : x.aFrom <= lo || prev[x.aFrom - 1] !== prev[x.aTo - 1]) return null;
    return { aFrom: x.aFrom + d, aTo: x.aTo + d, bFrom: x.bFrom + d, bTo: x.bTo + d };
  };
  let best = h;
  let bestScore = score(h);
  for (const d of [1, -1] as const) {
    for (let x = step(h, d); x; x = step(x, d)) {
      const sc = score(x);
      if (sc > bestScore) [best, bestScore] = [x, sc];
    }
  }
  return best;
}
