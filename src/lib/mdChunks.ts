/**
 * Large Markdown documents are parsed in chunks, with a cache per chunk, so an edit re-parses only
 * the chunk it touched (a full remark parse of a 5 MB document takes seconds, and the comment
 * markers, the review and the outline need one after every edit).
 *
 * A chunk boundary is a blank line outside fenced code, math blocks and HTML blocks (tracked with
 * CommonMark's rules, containers included: see `BlockScanner`), followed by a line that is not
 * indented (so indented code and list continuations stay whole). What a chunk parse sees can differ from a whole-document parse only for constructs that
 * span such a boundary: a loose list is parsed as several lists (no effect on code, headings or
 * markers) and link reference definitions are per chunk (no effect on those either). Documents
 * below `CHUNK_FROM` are always parsed whole.
 */
import { hasMarker, OPEN_OR_REPLY_TOKEN } from "../features/comments/markerGrammar";

export const CHUNK_FROM = 128 * 1024;
/** Boundaries are content-defined (a hash of the line after the blank line), so an edit moves at
 * most the boundaries next to it and every other chunk keeps its text, and its cache entry. */
const MIN = 8 * 1024;
const MAX = 64 * 1024;

function lineHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < Math.min(s.length, 48); i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export interface Chunk {
  from: number;
  to: number;
  /** 0-based line number of the chunk's first line in the document. */
  line: number;
}

// ---- block structure, as far as chunk boundaries need it ----
//
// A line-by-line CommonMark block scanner (with the GFM / math flow constructs the editor's parser
// adds): block quotes and list items as containers, and the leaf blocks whose content can hold a
// blank line followed by a line at the margin: fenced code, math blocks (`$$`) and HTML blocks.
// Fences follow CommonMark: an opening or closing fence is indented at most 3 spaces relative to
// its container, a closing fence is at least as long as the opening one and has nothing after it,
// a backtick fence's info string has no backtick, and a fence (or HTML block) inside a block quote
// or list item ends when that container ends.

interface Container {
  quote: boolean;
  /** List item: columns its content is indented by, relative to the parent container. */
  width: number;
}

type Leaf =
  | { kind: "fence"; ch: string; len: number }
  | { kind: "html"; end: RegExp | null }
  | { kind: "para" }
  | null;

/** Tabs to spaces at 4-column stops (only the structure is read from the result). */
function expandTabs(l: string): string {
  if (!l.includes("\t")) return l;
  let out = "";
  for (const c of l) out += c === "\t" ? " ".repeat(4 - (out.length % 4)) : c;
  return out;
}

function indentAt(l: string, pos: number): number {
  let i = pos;
  while (l[i] === " ") i++;
  return i - pos;
}

const THEMATIC = /^ {0,3}([-*_])(?:[ ]*\1){2,}[ ]*$/;
const ATX = /^ {0,3}#{1,6}(?:[ ]|$)/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,}|\${2,})(.*)$/;
const HTML_START: Array<[RegExp, RegExp | null]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [
    /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i,
    null,
  ],
];
/** HTML block type 7: one complete open or closing tag alone on its line (cannot interrupt a paragraph). */
const HTML_7 = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^"'=<>`\s]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)\s*$/;

function fenceOpen(rest: string): { ch: string; len: number } | null {
  const m = FENCE_OPEN.exec(rest);
  if (!m) return null;
  const run = m[1]!;
  if (run[0] === "`" && m[2]!.includes("`")) return null;
  if (run[0] === "$" && m[2]!.includes("$")) return null;
  return { ch: run[0]!, len: run.length };
}

function fenceCloses(rest: string, f: { ch: string; len: number }): boolean {
  const ind = indentAt(rest, 0);
  if (ind > 3) return false;
  let i = ind;
  while (rest[i] === f.ch) i++;
  return i - ind >= f.len && rest.slice(i).trim() === "";
}

/** A list item marker at `pos` (after at most 3 spaces of indentation, already skipped). */
function listItem(l: string, pos: number): { width: number; empty: boolean; ordered: number | null } | null {
  const m = /^(?:([-*+])|(\d{1,9})[.)])( *)(.*)$/.exec(l.slice(pos));
  if (!m) return null;
  const marker = m[1] ? 1 : m[2]!.length + 1;
  const spaces = m[3]!.length;
  const content = m[4]!;
  if (spaces === 0 && content !== "") return null;
  const empty = content.trim() === "";
  const pad = empty || spaces > 4 ? 1 : spaces;
  return { width: marker + pad, empty, ordered: m[2] ? Number(m[2]) : null };
}

/** Would `rest` start a block that can interrupt a paragraph (so it is no lazy continuation)? */
function interrupts(rest: string, siblingItem: boolean): boolean {
  const ind = indentAt(rest, 0);
  if (ind > 3 || rest.trim() === "") return ind <= 3;
  if (rest[ind] === ">" || ATX.test(rest) || THEMATIC.test(rest) || fenceOpen(rest)) return true;
  if (HTML_START.some(([open]) => open.test(rest))) return true;
  const li = listItem(rest, ind);
  return !!li && (siblingItem || (!li.empty && (li.ordered === null || li.ordered === 1)));
}

class BlockScanner {
  private stack: Container[] = [];
  private leaf: Leaf = null;

  /** No fence, math or HTML block is open (at any depth; one in a container would end at the next
   * line at the margin, but staying out of it costs nothing). */
  get settled(): boolean {
    return this.leaf === null || this.leaf.kind === "para";
  }

  line(raw: string): void {
    const l = expandTabs(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    let pos = 0;
    let matched = 0;
    for (const c of this.stack) {
      const ind = indentAt(l, pos);
      if (c.quote) {
        if (ind > 3 || l[pos + ind] !== ">") break;
        pos += ind + 1;
        if (l[pos] === " ") pos++;
      } else if (l.slice(pos).trim() !== "") {
        if (ind < c.width) break;
        pos += c.width;
      }
      matched++;
    }
    let rest = l.slice(pos);
    const all = matched === this.stack.length;
    const leaf = this.leaf;
    if (leaf && leaf.kind === "fence") {
      if (all) {
        if (fenceCloses(rest, leaf)) this.leaf = null;
        return;
      }
      this.leaf = null; // its container ended
    } else if (leaf && leaf.kind === "html") {
      if (all) {
        if (leaf.end === null ? rest.trim() === "" : leaf.end.test(rest)) this.leaf = null;
        return;
      }
      this.leaf = null;
    }
    if (!all) {
      const sibling = !this.stack[matched]!.quote;
      if (this.leaf?.kind === "para" && rest.trim() !== "" && !interrupts(rest, sibling)) return; // lazy continuation
      this.stack.length = matched;
      this.leaf = null;
    }
    // new containers
    for (;;) {
      const ind = indentAt(rest, 0);
      if (ind > 3) break;
      if (rest[ind] === ">") {
        this.stack.push({ quote: true, width: 0 });
        this.leaf = null;
        rest = rest.slice(ind + 1);
        if (rest[0] === " ") rest = rest.slice(1);
        continue;
      }
      if (THEMATIC.test(rest)) break;
      const li = listItem(rest, ind);
      if (!li) break;
      if (this.leaf?.kind === "para" && (li.empty || (li.ordered !== null && li.ordered !== 1))) break;
      this.stack.push({ quote: false, width: ind + li.width });
      this.leaf = null;
      rest = rest.slice(ind + li.width);
      if (li.empty) return;
    }
    // the leaf this line starts or continues
    const ind = indentAt(rest, 0);
    if (rest.trim() === "") {
      this.leaf = null;
      return;
    }
    if (ind > 3) return; // indented code, or paragraph continuation
    const f = fenceOpen(rest);
    if (f) {
      this.leaf = { kind: "fence", ...f };
      return;
    }
    for (const [open, end] of HTML_START) {
      if (!open.test(rest)) continue;
      const after = rest.slice(rest.indexOf("<") + 2);
      this.leaf = end && end.test(after) ? null : { kind: "html", end };
      return;
    }
    if (this.leaf?.kind !== "para" && HTML_7.test(rest)) {
      this.leaf = { kind: "html", end: null };
      return;
    }
    if (ATX.test(rest) || THEMATIC.test(rest)) {
      this.leaf = null;
      return;
    }
    if (this.leaf?.kind === "para" && /^ {0,3}(?:=+|-+)[ ]*$/.test(rest)) {
      this.leaf = null; // setext underline
      return;
    }
    this.leaf = { kind: "para" };
  }
}

export function chunks(text: string): Chunk[] {
  if (text.length < CHUNK_FROM) return [{ from: 0, to: text.length, line: 0 }];
  const out: Chunk[] = [];
  let start = 0;
  let startLine = 0;
  let line = 0;
  const scan = new BlockScanner();
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl + 1;
    const l = text.slice(pos, nl < 0 ? text.length : nl);
    scan.line(l);
    line++;
    pos = end;
    // A boundary after a blank line, when the next line starts at the margin: every container
    // ends there (a block quote at the blank line, a list item at the unindented line), so only a
    // fence, math or HTML block at the top level could continue, and those are tracked.
    if (pos - start >= MIN && l.trim() === "" && scan.settled && pos < text.length && !/^[ \t]/.test(text.slice(pos, pos + 1)) && (pos - start >= MAX || lineHash(text.slice(pos, pos + 48)) % 8 === 0)) {
      out.push({ from: start, to: pos, line: startLine });
      start = pos;
      startLine = line;
    }
  }
  if (start < text.length || out.length === 0) out.push({ from: start, to: text.length, line: startLine });
  return out;
}

/** A small cache of per-chunk results keyed by the chunk's text (an LRU on insertion order). */
export class ChunkCache<T> {
  private map = new Map<string, T>();
  constructor(private readonly max = 600) {}
  get(key: string, make: () => T): T {
    const hit = this.map.get(key);
    if (hit !== undefined) {
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    const v = make();
    this.map.set(key, v);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    return v;
  }
}

// ---- one parse per chunk for the comment scanner and the outline ----

export interface CodeRange {
  from: number;
  to: number;
  /** Fenced or indented code block (else an inline code span). */
  block: boolean;
}

export interface RawHeading {
  level: number;
  /** What a reader sees (image alternative text included). */
  text: string;
  /** What the slug is made from (no image text). */
  slugSource: string;
  /** 1-based line within the parsed text. */
  line: number;
}

/** A footnote definition or reference as the parser reads one. */
export interface FootnoteNode {
  definition: boolean;
  /** The label as GFM matches labels (case folded). */
  id: string;
  from: number;
  to: number;
}

export interface ChunkIndex {
  code: CodeRange[];
  /** A reference is only read as one when the parsed text also holds a definition of its label. */
  footnotes: FootnoteNode[];
  /** What is not Markdown text: code, raw HTML (comments included) and formulas. */
  opaque: Array<{ from: number; to: number }>;
  headings: RawHeading[];
}

interface Inline {
  type: string;
  value?: string;
  alt?: string | null;
  children?: Inline[];
}

/** What a reader sees of a heading. HTML (comment markers, tags) is not text; an image's alternative text is only wanted in the outline. */
export function plainText(node: Inline, images: boolean): string {
  if (node.type === "html") return "";
  if (node.type === "break") return " ";
  if (node.type === "image" || node.type === "imageReference") return images ? (node.alt ?? "") : "";
  if (node.value !== undefined) return node.value;
  return (node.children ?? []).map((c) => plainText(c, images)).join("");
}

type Parse = (text: string) => unknown;

const PAYLOAD_MARKERS = new RegExp(OPEN_OR_REPLY_TOKEN, "g");

/** Code ranges and headings of one piece of Markdown (offsets and lines relative to it). */
export function indexMarkdown(text: string, parse: Parse): ChunkIndex {
  // Backticks and tildes inside marker payloads (a comment body with `code`) must not pair with
  // ones in the text and swallow the marker: they are blanked out for this parse (same length).
  const neutral = hasMarker(text) ? text.replace(PAYLOAD_MARKERS, (m) => m.replace(/[`~]/g, " ")) : text;
  const code: CodeRange[] = [];
  const opaque: ChunkIndex["opaque"] = [];
  const headings: RawHeading[] = [];
  const footnotes: FootnoteNode[] = [];
  type N = { type: string; identifier?: string; depth?: number; position?: { start: { offset?: number; line: number }; end: { offset?: number } }; children?: unknown[] };
  const walk = (n: N): void => {
    if (n.type === "code" || n.type === "inlineCode") {
      const a = n.position?.start.offset;
      const b = n.position?.end.offset;
      if (a !== undefined && b !== undefined) {
        code.push({ from: a, to: b, block: n.type === "code" });
        opaque.push({ from: a, to: b });
      }
      return;
    }
    if (n.type === "html" || n.type === "math" || n.type === "inlineMath") {
      const a = n.position?.start.offset;
      const b = n.position?.end.offset;
      if (a !== undefined && b !== undefined) opaque.push({ from: a, to: b });
    }
    if (n.type === "footnoteDefinition" || n.type === "footnoteReference") {
      const a = n.position?.start.offset;
      const b = n.position?.end.offset;
      if (a !== undefined && b !== undefined) footnotes.push({ definition: n.type === "footnoteDefinition", id: n.identifier ?? "", from: a, to: b });
    }
    if (n.type === "heading" && n.position) {
      headings.push({
        level: n.depth ?? 1,
        text: plainText(n as Inline, true).replace(/\s+/g, " ").trim(),
        slugSource: plainText(n as Inline, false).replace(/\s*\n\s*/g, " "),
        line: n.position.start.line,
      });
    }
    for (const c of n.children ?? []) walk(c as N);
  };
  walk(parse(neutral) as N);
  return { code, opaque, headings, footnotes };
}

const indexCache = new ChunkCache<ChunkIndex>();

/** The (cached) index of one chunk's text, for scanners that only care about some of the chunks. */
export function indexPart(part: string, parse: Parse): ChunkIndex {
  return indexCache.get(part, () => indexMarkdown(part, parse));
}

/** Per-chunk index of a whole document, offsets and lines made absolute. */
export function indexChunks(text: string, parse: Parse): Array<{ chunk: Chunk; index: ChunkIndex }> {
  return chunks(text).map((chunk) => {
    const part = chunk.from === 0 && chunk.to === text.length ? text : text.slice(chunk.from, chunk.to);
    return { chunk, index: indexCache.get(part, () => indexMarkdown(part, parse)) };
  });
}
