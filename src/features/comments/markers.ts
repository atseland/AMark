/**
 * In-file comment markers (their names: ./markerGrammar).
 *
 *   <!--amark: {"author":"Ann","time":"2026-01-01T10:00:00Z"}@@body-->anchored<!--amark-end-->
 *   <!--amark: {"author":..,"time":..}@@body--><!--amark-reply: {..}@@reply-->anchored<!--amark-end-->
 *   <!--amark: short anonymous body-->anchored<!--amark-end-->
 *
 * Body line breaks are the two characters `\n`, a backslash is `\\`. Anything that does not match the
 * grammar (no closing `-->` on the same line, orphan reply, unclosed open marker...) is plain HTML and
 * left alone. Pure functions only: this module knows nothing about the editors.
 *
 * Lossy corner: a body containing `-->` would end the HTML comment early, so the writer turns it into
 * `-- >`. Author names are written with `<`, `>` and `@` JSON-escaped for the same reason.
 */

import { parseMarkdown } from "../editor/fidelity";
import { indexChunks, type CodeRange } from "../../lib/mdChunks";
import { COMMENT_END, commentOpen, commentReply, END_COMMENT, hasMarker, OPEN_OR_REPLY } from "./markerGrammar";

export type MarkerKind = "open" | "reply" | "end";

/** A recognised marker. `from`/`to` are in whatever coordinate system the scanner worked in. */
export interface Marker {
  kind: MarkerKind;
  from: number;
  to: number;
  author?: string;
  time?: string;
  body: string;
}

export interface CommentEntry {
  author?: string;
  time?: string;
  body: string;
}

export interface Reply extends CommentEntry {
  from: number;
  to: number;
}

export interface Comment extends CommentEntry {
  /** `c1`, `c2`... by position in the document. Valid until the document changes. */
  id: string;
  index: number;
  replies: Reply[];
  open: { from: number; to: number };
  end: { from: number; to: number };
  /** The anchored span: from the end of the marker group to the start of the end marker. */
  anchorFrom: number;
  anchorTo: number;
  /** Position of every marker token belonging to this comment (open, replies, end). */
  tokens: Array<{ kind: MarkerKind; from: number; to: number }>;
}

const MARKER_RE = new RegExp(OPEN_OR_REPLY, "g");
const END_RE = new RegExp(COMMENT_END, "g");

// ---- payload encoding ----

export function escapeBody(body: string): string {
  return body
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/-->/g, "-- >");
}

export function unescapeBody(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length) {
      const n = s[i + 1]!;
      if (n === "n") {
        out += "\n";
        i++;
        continue;
      }
      if (n === "\\") {
        out += "\\";
        i++;
        continue;
      }
    }
    out += c;
  }
  return out;
}

function jsonSafe(json: string): string {
  return json.replace(/[<>@]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Decode `{"author","time"}@@body` or a bare anonymous body. */
export function decodePayload(payload: string): CommentEntry {
  if (payload.startsWith("{")) {
    const at = payload.indexOf("@@");
    if (at > 0) {
      try {
        const meta: unknown = JSON.parse(payload.slice(0, at));
        if (meta && typeof meta === "object" && !Array.isArray(meta)) {
          const m = meta as Record<string, unknown>;
          return {
            author: typeof m.author === "string" ? m.author : undefined,
            time: typeof m.time === "string" ? m.time : undefined,
            body: unescapeBody(payload.slice(at + 2)),
          };
        }
      } catch {
        /* not JSON: anonymous */
      }
    }
  }
  return { body: unescapeBody(payload) };
}

export function encodePayload(e: CommentEntry): string {
  if (e.author === undefined && e.time === undefined) return escapeBody(e.body);
  const meta: Record<string, string> = {};
  meta.author = e.author ?? "";
  meta.time = e.time ?? "";
  return `${jsonSafe(JSON.stringify(meta))}@@${escapeBody(e.body)}`;
}

export function openMarker(e: CommentEntry): string {
  return commentOpen(encodePayload(e));
}
export function replyMarker(e: CommentEntry): string {
  return commentReply(encodePayload(e));
}
export const endMarker = (): string => END_COMMENT;

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---- scanning ----

const maskCache = new Map<string, CodeRange[]>();

/**
 * Ranges where markers are not markers: fenced code, indented code and inline code spans, taken from
 * a real Markdown parse (CommonMark + GFM) so every flavour of code is covered (tilde fences,
 * longer closing fences, indented blocks, multi-line code spans...). Large documents are parsed per
 * chunk with a cache (lib/mdChunks). Cached per text.
 */
function codeRanges(text: string): CodeRange[] {
  const hit = maskCache.get(text);
  if (hit) return hit;
  const out: CodeRange[] = [];
  for (const { chunk, index } of indexChunks(text, parseMarkdown)) for (const r of index.code) out.push({ from: r.from + chunk.from, to: r.to + chunk.from, block: r.block });
  maskCache.set(text, out);
  if (maskCache.size > 6) maskCache.delete(maskCache.keys().next().value as string);
  return out;
}

function maskedRanges(text: string): Array<[number, number]> {
  return codeRanges(text).map((c) => [c.from, c.to]);
}

/**
 * Moves the ends of a new comment's anchor out of code, where a marker would be literal text (the
 * comment would be lost and the code changed). An end inside an inline code span moves to the span's
 * edge (the comment covers the whole span). A code block's lines can hold no marker at all (a marker
 * in front of a fence turns it into text): an anchor that starts in a block starts after it, one
 * that ends in a block ends before it, at the end of the preceding line; an anchor that would then
 * be empty covers the whole block.
 */
export function snapOutOfCode(raw: string, from: number, to: number): Span {
  if (!/[`~]|^(?: {4}|\t)/m.test(raw)) return { from, to };
  let a = Math.min(from, to);
  let b = Math.max(from, to);
  for (const c of codeRanges(raw)) {
    if (!c.block) {
      if (a > c.from && a < c.to) a = c.from;
      if (b > c.from && b < c.to) b = c.to;
      continue;
    }
    let lineStart = c.from;
    while (lineStart > 0 && raw[lineStart - 1] !== "\n") lineStart--;
    const after = raw[c.to] === "\n" ? c.to + 1 : raw.startsWith("\r\n", c.to) ? c.to + 2 : c.to;
    // A block on the first line has no line before it to hold the open marker: the comment then
    // starts after the block.
    const before = lineStart > 0 ? lineStart - 1 : after;
    const startsIn = a >= lineStart && a <= c.to;
    const endsIn = b >= lineStart && b <= c.to;
    if (startsIn && endsIn) {
      // Both ends in the block: the comment covers the whole block.
      a = before;
      b = after;
      continue;
    }
    if (startsIn) a = a === lineStart ? before : after;
    if (endsIn) b = b === c.to ? after : before;
  }
  if (b < a) b = a;
  return { from: a, to: b };
}

/** Find every marker in raw text. */
export function scanMarkers(text: string): Marker[] {
  if (!hasMarker(text)) return [];
  const masks = maskedRanges(text).sort((x, y) => x[0] - y[0]);
  // Code ranges do not overlap: binary search for the last one starting at or before `i`.
  const inMask = (i: number) => {
    let lo = 0;
    let hi = masks.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (masks[mid]![0] <= i) {
        at = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return at >= 0 && i < masks[at]![1];
  };
  const found: Marker[] = [];
  let m: RegExpExecArray | null;
  MARKER_RE.lastIndex = 0;
  while ((m = MARKER_RE.exec(text))) {
    if (inMask(m.index)) continue;
    const e = decodePayload(m[2]!);
    found.push({ kind: m[1] ? "reply" : "open", from: m.index, to: m.index + m[0].length, ...e });
  }
  END_RE.lastIndex = 0;
  while ((m = END_RE.exec(text))) {
    if (inMask(m.index)) continue;
    found.push({ kind: "end", from: m.index, to: m.index + m[0].length, body: "" });
  }
  return found.sort((a, b) => a.from - b.from);
}

/**
 * Pair markers into comments. Markers are matched like brackets (an end closes the innermost open
 * comment). A reply counts only directly after its open marker or an earlier reply (whitespace
 * allowed). Orphans are ignored.
 */
export function pairMarkers(markers: Marker[], text?: string): Comment[] {
  interface Open {
    open: Marker;
    replies: Marker[];
    lastTo: number;
  }
  const stack: Open[] = [];
  const done: Comment[] = [];
  for (const mk of markers) {
    if (mk.kind === "open") {
      stack.push({ open: mk, replies: [], lastTo: mk.to });
    } else if (mk.kind === "reply") {
      const top = stack[stack.length - 1];
      if (!top) continue;
      const gap = text !== undefined ? text.slice(top.lastTo, mk.from) : "";
      if (text !== undefined ? gap.trim() === "" : mk.from === top.lastTo) {
        top.replies.push(mk);
        top.lastTo = mk.to;
      }
    } else {
      const top = stack.pop();
      if (!top) continue;
      const first = top.open;
      done.push({
        id: "",
        index: 0,
        author: first.author,
        time: first.time,
        body: first.body,
        replies: top.replies.map((r) => ({ author: r.author, time: r.time, body: r.body, from: r.from, to: r.to })),
        open: { from: first.from, to: first.to },
        end: { from: mk.from, to: mk.to },
        anchorFrom: top.lastTo,
        anchorTo: mk.from,
        tokens: [
          { kind: "open", from: first.from, to: first.to },
          ...top.replies.map((r) => ({ kind: "reply" as const, from: r.from, to: r.to })),
          { kind: "end", from: mk.from, to: mk.to },
        ],
      });
    }
  }
  done.sort((a, b) => a.open.from - b.open.from);
  done.forEach((c, i) => {
    c.index = i;
    c.id = `c${i + 1}`;
  });
  return done;
}

export function parseComments(text: string): Comment[] {
  return pairMarkers(scanMarkers(text), text);
}

/** All marker ranges that belong to a well-formed comment, sorted. */
export function markerRanges(comments: Comment[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const c of comments) for (const t of c.tokens) out.push([t.from, t.to]);
  return out.sort((a, b) => a[0] - b[0]);
}

// ---- visible text (markers removed) ----

export interface VisibleText {
  text: string;
  /** rawIndex[i] = raw offset of visible char i; rawIndex[text.length] = raw length. */
  rawIndex: number[];
}

export function visibleText(raw: string, comments: Comment[] = parseComments(raw)): VisibleText {
  const ranges = markerRanges(comments);
  if (ranges.length === 0) {
    const rawIndex = new Array<number>(raw.length + 1);
    for (let i = 0; i <= raw.length; i++) rawIndex[i] = i;
    return { text: raw, rawIndex };
  }
  const rawIndex: number[] = [];
  const parts: string[] = [];
  let pos = 0;
  const push = (to: number) => {
    if (to <= pos) return;
    parts.push(raw.slice(pos, to));
    for (; pos < to; pos++) rawIndex.push(pos);
  };
  for (const [a, b] of ranges) {
    push(a);
    pos = Math.max(pos, b);
  }
  push(raw.length);
  rawIndex.push(raw.length);
  return { text: parts.join(""), rawIndex };
}

export function stripMarkers(raw: string): string {
  return visibleText(raw).text;
}

/** Raw range of the `occurrence`-th (1-based) match of `needle` in the marker-free text. */
export function findAnchor(raw: string, needle: string, occurrence = 1): { from: number; to: number; count: number } | null {
  if (!needle) return null;
  const v = visibleText(raw);
  const starts: number[] = [];
  for (let i = v.text.indexOf(needle); i >= 0; i = v.text.indexOf(needle, i + 1)) starts.push(i);
  const at = starts[occurrence - 1];
  if (at === undefined) return null;
  return { from: v.rawIndex[at]!, to: v.rawIndex[at + needle.length - 1]! + 1, count: starts.length };
}

// ---- edit planning (coordinate-system agnostic) ----

/** An edit to the marker layer. `at` is a position in the caller's coordinate system. */
export type MarkerOp =
  | { type: "insert"; at: number; marker: string; kind: MarkerKind }
  | { type: "delete"; from: number; to: number; kind: MarkerKind };

export interface Span {
  from: number;
  to: number;
}

/**
 * Clamp a new anchor so it nests properly with existing comments: crossing (partially overlapping)
 * ranges cannot be written in this grammar, so the new range is cut back to fit inside the comment
 * that one of its ends falls into.
 */
export function fitAnchor(comments: Array<{ anchorFrom: number; anchorTo: number }>, from: number, to: number): Span {
  let a = from;
  let b = to;
  for (let pass = 0; pass < 4; pass++) {
    for (const c of comments) {
      const aIn = a > c.anchorFrom && a < c.anchorTo;
      const bIn = b > c.anchorFrom && b < c.anchorTo;
      if (aIn && !bIn) b = Math.min(b, c.anchorTo);
      else if (bIn && !aIn) a = Math.max(a, c.anchorFrom);
    }
  }
  return { from: a, to: Math.max(a, b) };
}

/** Ops to add a comment around [from, to). Existing markers inside are left untouched. */
export function planAdd(comments: Comment[], from: number, to: number, entry: CommentEntry): { ops: MarkerOp[]; span: Span } {
  const fitted = fitAnchor(comments, from, to);
  return {
    span: fitted,
    ops: [
      { type: "insert", at: fitted.to, marker: endMarker(), kind: "end" },
      { type: "insert", at: fitted.from, marker: openMarker(entry), kind: "open" },
    ],
  };
}

export function planReply(c: Comment, entry: CommentEntry): MarkerOp[] {
  const last = c.replies.length ? c.replies[c.replies.length - 1]!.to : c.open.to;
  return [{ type: "insert", at: last, marker: replyMarker(entry), kind: "reply" }];
}

/** Remove the whole thread (open, replies, end) but keep the anchored text. */
export function planDelete(c: Comment): MarkerOp[] {
  return c.tokens.map((t) => ({ type: "delete" as const, from: t.from, to: t.to, kind: t.kind })).reverse();
}

/** The order to apply ops one by one: larger positions first (so the others stay valid), ties as given. */
export const backToFront = (ops: MarkerOp[]): MarkerOp[] => {
  const at = (o: MarkerOp) => (o.type === "insert" ? o.at : o.from);
  return [...ops].sort((a, b) => at(b) - at(a));
};

/** Apply ops to a raw string. */
export function applyOps(raw: string, ops: MarkerOp[]): string {
  let out = raw;
  for (const o of backToFront(ops)) {
    out = o.type === "insert" ? out.slice(0, o.at) + o.marker + out.slice(o.at) : out.slice(0, o.from) + out.slice(o.to);
  }
  return out;
}

/** Snap a raw offset out of the middle of a marker (to the marker's start or end, whichever is nearer). */
export function snapOutOfMarkers(ranges: Array<[number, number]>, pos: number): number {
  for (const [a, b] of ranges) {
    if (pos > a && pos < b) return pos - a < b - pos ? a : b;
  }
  return pos;
}

// ---- document-level helpers used by the agent tools and tests ----

export function addCommentRaw(raw: string, from: number, to: number, entry: CommentEntry): { text: string; span: Span } {
  const comments = parseComments(raw);
  const ranges = markerRanges(comments);
  const safe = snapOutOfCode(raw, snapOutOfMarkers(ranges, from), snapOutOfMarkers(ranges, to));
  const { ops, span } = planAdd(comments, safe.from, safe.to, entry);
  return { text: applyOps(raw, ops), span };
}

export function addReplyRaw(raw: string, id: string, entry: CommentEntry): string {
  const c = parseComments(raw).find((x) => x.id === id);
  if (!c) throw new Error(`No comment ${id}.`);
  return applyOps(raw, planReply(c, entry));
}

export function deleteCommentRaw(raw: string, id: string): string {
  const c = parseComments(raw).find((x) => x.id === id);
  if (!c) throw new Error(`No comment ${id}.`);
  return applyOps(raw, planDelete(c));
}

/** Short context around a raw range, markers removed. */
export function contextAround(raw: string, from: number, to: number, radius = 40): string {
  const v = visibleText(raw);
  const vi = (raw: number) => {
    let lo = 0;
    let hi = v.rawIndex.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (v.rawIndex[mid]! < raw) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const a = vi(from);
  const b = vi(to);
  const s = Math.max(0, a - radius);
  const e = Math.min(v.text.length, b + radius);
  return (s > 0 ? "…" : "") + v.text.slice(s, e).replace(/\n/g, "⏎") + (e < v.text.length ? "…" : "");
}
