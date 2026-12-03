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

export function offsets(parts: string[]): number[] {
  const o: number[] = [0];
  for (const p of parts) o.push(o[o.length - 1]! + p.length);
  return o;
}

/** Word-level diff of two strings (coarse single hunk if the edit distance is huge). */
export function diffWords(a: string, b: string): Hunk[] {
  if (a === b) return [];
  const ta = tokenize(a);
  const tb = tokenize(b);
  const edits = diffSeq(ta, tb);
  if (!edits) return [{ aFrom: 0, aTo: a.length, bFrom: 0, bTo: b.length }];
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
    } else out.push({ aFrom: oa[i]!, aTo: oa[i + 1]!, bFrom: ob[i]!, bTo: ob[i + 1]! });
  }
  if (la.length > k) out.push({ aFrom: oa[k]!, aTo: a.length, bFrom: b.length, bTo: b.length });
  if (lb.length > k) out.push({ aFrom: a.length, aTo: a.length, bFrom: ob[k]!, bTo: b.length });
  return out;
}

/** Diff of two documents: line diff, refined to words inside each changed block. */
export function diffText(a: string, b: string): Hunk[] {
  if (a === b) return [];
  const la = splitLines(a);
  const lb = splitLines(b);
  const edits = diffSeq(la, lb);
  if (!edits) return diffWords(a, b);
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
  return mergeAdjacent(out);
}

function mergeAdjacent(h: Hunk[]): Hunk[] {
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
  const aTo = prev.length - suf;
  const bTo = next.length - suf;
  if (aTo - pre <= 48 && bTo - pre <= 48) return [{ aFrom: pre, aTo, bFrom: pre, bTo }];
  return diffText(prev.slice(pre, aTo), next.slice(pre, bTo)).map((h) => ({
    aFrom: pre + h.aFrom,
    aTo: pre + h.aTo,
    bFrom: pre + h.bFrom,
    bTo: pre + h.bTo,
  }));
}
