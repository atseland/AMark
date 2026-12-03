/**
 * AMark citations in Markdown (M5c, docs/PLAN.md "M5c Source trail"). Pure: no IPC, no DOM.
 *
 * A citation is a GFM footnote, and the footnote is the only place it lives:
 *
 *     The tool was released in 2019.[^amark-3f2a9c1d]
 *
 *     [^amark-3f2a9c1d]: [Release notes](https://example.org/notes), accessed 2026-12-02: “Version 1.0 shipped in March 2019.” <!-- amark-cite {"source":"src_0123456789abcdef"} -->
 *
 * {@link formatDefinition} writes exactly that form. Reading tolerates what people do to it by hand.
 * The Rust side (`src-tauri/src/sources/model/citations.rs`) reads the same grammar; both are tested
 * against `src-tauri/src/sources/fixtures/citations.json`. Change the three together.
 *
 * Grammar, as it is read:
 *  1. Definition line: `[^amark-<8 hex>]:` indented at most 3 spaces, optionally behind block quote
 *     markers. It does not count when its `[` is in front matter, code (fenced, indented or inline),
 *     a formula block, raw HTML or an HTML comment, as the Markdown parser reads the document.
 *  2. Continuation: following lines that are indented (4 spaces or a tab), also across blank lines,
 *     and lazy lines (not indented, no blank line before them) that start no other block. In a block
 *     quote the markers are taken off. The lines are trimmed and joined by one space. A definition
 *     longer than 64 Ki characters is no citation.
 *  3. Of all the footnote definitions of one label, as GFM matches labels (without case, so
 *     `[^AMARK-…]` and a Kelvin sign for the `k` are the same one), the first is the footnote,
 *     whatever it holds and wherever it is (a list item, another footnote); later ones never count.
 *     (A label with white space is no footnote label, so it takes nothing.)
 *  4. It is a citation only when that first one is a definition line as in rules 1 and 2, its label
 *     is written `amark-` and lowercase hex digits, and it holds an
 *     HTML comment `<!-- amark-cite {"source":"src_<16 lowercase hex>"} -->` (other keys allowed; the
 *     first such comment counts) that is neither code nor written with `\<`. Only the text in front of
 *     that comment is read, every other HTML comment in it as a space; what follows is the writer's.
 *  5. If that text starts with `[title](url "optional")` or `<scheme:url>`, that is the link.
 *  6. `accessed YYYY-MM-DD` (any case, `:` after `accessed` allowed) before the first quotation
 *     mark is the date.
 *  7. The quote runs from the first of `“ „ " «` after that to the last of `” “ " »` that no
 *     backslash escapes (an escaped one only when no other closes). It must not be empty.
 *     Title, link and date may be missing (read as empty strings).
 *  8. Title and quote are read as text: backslash escapes, character references (`&amp; &lt; &gt;
 *     &quot; &apos; &nbsp;` and numeric ones), autolinks and links; white space collapsed. The link
 *     destination has its escapes and character references read.
 *  9. Wherever rules 5 and 8 look for the `]` of a `[`, it is looked for in 8192 UTF-16 code units,
 *     both brackets included. A definition where it is not found there, with text left over, is no
 *     citation.
 * The references of a citation are the footnote references the Markdown parser reads (never text in
 * a link title, an image description, code or raw HTML).
 * Anything else, every footnote with another label included, is an ordinary footnote.
 */
import { parseMarkdown, splitFrontMatter } from "../editor/fidelity";
import { chunks, indexPart, type Chunk, type CodeRange } from "../../lib/mdChunks";
import type { Citation } from "./ipc";

export interface Range {
  from: number;
  to: number;
}

export interface ScannedCitation extends Citation {
  /** The whole definition (first line start to the end of its last line, line break excluded). */
  def: Range;
  /** The `[^label]:` token that starts the definition. */
  defLabel: Range;
  /** Every `[^label]` reference to it, in document order. */
  refs: Range[];
}

const MARKER = "[^amark-";
/** Every spelling of the prefix GFM takes for `amark` (rule 3): any case, U+212A (Kelvin) for `k`. */
const ANY_PREFIX = "[aA][mM][aA][rR][kK\u212A]";
const ANY_MARKER_RE = new RegExp(`\\[\\^${ANY_PREFIX}-`);
const LABEL = `${ANY_PREFIX}-[0-9a-fA-F]{8}`;
const OWN_LABEL_RE = /^amark-[0-9a-f]{8}$/;
const MENTION_RE = new RegExp(`\\[\\^(${LABEL})\\]`, "g");
const DEF_LINE_RE = new RegExp(`^((?: {0,3}> ?)*) {0,3}(\\[\\^(${LABEL})\\]:)[ \\t]*([\\s\\S]*)$`);
const SOURCE_ID_RE = /^src_[0-9a-f]{16}$/;
const CITE_COMMENT_RE = /^<!--\s*amark-cite\s+(\{[\s\S]*\})\s*-->$/;
const MAX_DEFINITION = 64 * 1024;
/** Links nested deeper than this inside a title or quote stay literal. */
const MAX_NESTING = 16;
/** Rule 9: how far the `]` of a `[` is looked for, in UTF-16 code units, both brackets included. */
const MAX_BRACKET = 8 * 1024;
/** Longest title {@link formatDefinition} writes (escaping at most doubles it: well within rule 9). */
const MAX_TITLE = 1000;

/** A footnote label as GFM matches labels. */
const labelKey = (label: string) => label.replace(/[\t\n\r ]+/g, " ").trim().toLowerCase().toUpperCase().toLowerCase();

// ---- reading Markdown text back ----

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const PUNCT = /[!-/:-@[-`{-~]/;

const NONE = -1;
const TOO_LONG = -2;

/**
 * Position of the `]` matching the `[` at `open` (escapes and nesting honoured), {@link NONE} when
 * the text ends without one, {@link TOO_LONG} when the limit of rule 9 is reached first.
 */
function closingBracket(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (i - open >= MAX_BRACKET) return TOO_LONG;
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  return s.length - open > MAX_BRACKET ? TOO_LONG : NONE;
}

/** The character reference at `s[i]` (an `&`), if there is one. */
function referenceAt(s: string, i: number): { char: string; length: number } | null {
  const m = /^&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]+));/.exec(s.slice(i, i + 12));
  if (!m) return null;
  const code = m[1] ? Number(m[1]) : m[2] ? parseInt(m[2], 16) : NaN;
  const valid = Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  const char = m[3] ? (Object.hasOwn(ENTITIES, m[3]) ? ENTITIES[m[3]] : undefined) : valid ? String.fromCodePoint(code) : undefined;
  return char === undefined ? null : { char, length: m[0].length };
}

/** A link destination (and optional title) starting at `(`; returns the unescaped URL and the position after `)`. */
function destination(s: string, at: number): { url: string; end: number } | null {
  if (s[at] !== "(") return null;
  let i = at + 1;
  while (s[i] === " " || s[i] === "\t") i++;
  let url = "";
  /** Reads one character of the destination (an escape or a character reference counts as one). */
  const take = () => {
    if (s[i] === "\\" && PUNCT.test(s[i + 1] ?? "")) {
      url += s[++i];
      return;
    }
    const ref = s[i] === "&" ? referenceAt(s, i) : null;
    if (ref) {
      url += ref.char;
      i += ref.length - 1;
    } else url += s[i];
  };
  if (s[i] === "<") {
    for (i++; i < s.length && s[i] !== ">"; i++) take();
    if (s[i] !== ">") return null;
    i++;
  } else {
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (c === " " || c === "\t") break;
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
      take();
    }
  }
  while (s[i] === " " || s[i] === "\t") i++;
  const q = s[i];
  if (q === '"' || q === "'") {
    for (i++; i < s.length && s[i] !== q; i++) if (s[i] === "\\") i++;
    i++;
    while (s[i] === " " || s[i] === "\t") i++;
  }
  return s[i] === ")" ? { url, end: i + 1 } : null;
}

const AUTOLINK_RE = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;

/** Inline Markdown as plain text: escapes, character references, autolinks and links. Null: rule 9. */
export function unescapeInline(s: string, nesting = 0): string | null {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && PUNCT.test(s[i + 1] ?? "")) {
      out += s[++i];
      continue;
    }
    if (c === "<") {
      const m = AUTOLINK_RE.exec(s.slice(i));
      if (m) {
        out += m[1];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === "[" && nesting < MAX_NESTING) {
      const close = closingBracket(s, i);
      if (close === TOO_LONG) return null;
      const d = close > 0 ? destination(s, close + 1) : null;
      if (d) {
        const inner = unescapeInline(s.slice(i + 1, close), nesting + 1);
        if (inner === null) return null;
        out += inner;
        i = d.end - 1;
        continue;
      }
    }
    if (c === "&") {
      const ref = referenceAt(s, i);
      if (ref) {
        out += ref.char;
        i += ref.length - 1;
        continue;
      }
    }
    out += c;
  }
  return out;
}

function escapedAt(text: string, pos: number): boolean {
  let n = 0;
  while (pos - n - 1 >= 0 && text[pos - n - 1] === "\\") n++;
  return n % 2 === 1;
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** The `source` of an `amark-cite` comment, or "" when `comment` is not one. */
function citedSource(comment: string): string {
  const m = CITE_COMMENT_RE.exec(comment);
  if (!m) return "";
  try {
    const v = JSON.parse(m[1]!) as { source?: unknown } | null;
    return typeof v?.source === "string" && SOURCE_ID_RE.test(v.source) ? v.source : "";
  } catch {
    return ""; // not our comment after all
  }
}

/** Is `html` the `amark-cite` comment naming the source `id`, and nothing else? */
export const isCiteComment = (html: string, id: string): boolean => citedSource(html.trim()) === id;

/** The text in front of the first `amark-cite` comment (other comments as spaces) and its source. */
function upToCitation(body: string, inCode: (pos: number) => boolean): { text: string; source: string } | null {
  let text = "";
  let copied = 0;
  for (let at = body.indexOf("<!--"); at >= 0; at = body.indexOf("<!--", at)) {
    if (inCode(at) || escapedAt(body, at)) {
      at += 4;
      continue;
    }
    const end = body.indexOf("-->", at + 4);
    if (end < 0) break;
    text += body.slice(copied, at);
    const source = citedSource(body.slice(at, end + 3));
    if (source) return { text, source };
    text += " ";
    copied = at = end + 3;
  }
  return null;
}

/**
 * The fields of one definition's body (continuation lines already joined), or null when it is no
 * citation (rules 4 to 9). `inCode` says whether a position of `body` is code in the document.
 */
export function parseDefinitionBody(body: string, inCode: (pos: number) => boolean = () => false): Omit<Citation, "label"> | null {
  if (body.length > MAX_DEFINITION) return null;
  const read = upToCitation(body, inCode);
  if (!read) return null;
  let rest = read.text.trim();
  let title = "";
  let url = "";
  if (rest.startsWith("[")) {
    const close = closingBracket(rest, 0);
    if (close === TOO_LONG) return null;
    const d = close > 0 ? destination(rest, close + 1) : null;
    if (d) {
      const read = unescapeInline(rest.slice(1, close));
      if (read === null) return null;
      title = collapse(read);
      url = d.url;
      rest = rest.slice(d.end);
    }
  } else {
    const m = AUTOLINK_RE.exec(rest);
    if (m) {
      url = m[1]!;
      rest = rest.slice(m[0].length);
    }
  }
  let accessed = "";
  const firstMark = rest.search(/[“„"«]/);
  const date = /\baccessed\b[ \t]*:?[ \t]*([0-9]{4}-[0-9]{2}-[0-9]{2})/i.exec(rest);
  if (date && (firstMark < 0 || date.index < firstMark)) {
    accessed = date[1]!;
    rest = rest.slice(date.index + date[0].length);
  }
  const open = rest.search(/[“„"«]/);
  if (open < 0) return null;
  let close = -1;
  let escaped = -1;
  for (let i = rest.length - 1; i > open; i--) {
    if (!"”“\"»".includes(rest[i]!)) continue;
    if (!escapedAt(rest, i)) {
      close = i;
      break;
    }
    if (escaped < 0) escaped = i;
  }
  // `\"` closes too when nothing else does (an editor that escaped the straight quotes).
  if (close < 0) close = escaped;
  if (close <= open) return null;
  let inner = rest.slice(open + 1, close);
  if (escapedAt(rest, close)) inner = inner.slice(0, -1);
  const quote = collapse(unescapeInline(inner) ?? "");
  if (!quote) return null;
  return { source_id: read.source, quote, url, title, accessed };
}

// ---- where citations may be ----

interface Line {
  from: number;
  /** End without the line break. */
  to: number;
  text: string;
}

function linesOf(text: string, from: number, to: number): Line[] {
  const out: Line[] = [];
  let pos = from;
  while (pos < to) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 || nl >= to ? to : nl;
    let stop = end;
    if (stop > pos && text[stop - 1] === "\r") stop--;
    out.push({ from: pos, to: stop, text: text.slice(pos, stop) });
    pos = end + 1;
  }
  return out;
}

function inRanges(ranges: Range[], pos: number): Range | undefined {
  let lo = 0;
  let hi = ranges.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid]!.from <= pos) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at >= 0 && pos < ranges[at]!.to ? ranges[at] : undefined;
}

/** HTML comments of a chunk that are not literal text in code (offsets relative to the chunk). */
function commentRanges(part: string, code: CodeRange[]): Range[] {
  const out: Range[] = [];
  let pos = 0;
  for (;;) {
    const from = part.indexOf("<!--", pos);
    if (from < 0) return out;
    const masked = inRanges(code, from);
    if (masked || escapedAt(part, from)) {
      pos = masked ? masked.to : from + 4;
      continue;
    }
    const end = part.indexOf("-->", from + 4);
    if (end < 0) return out;
    out.push({ from, to: end + 3 });
    pos = end + 3;
  }
}

/** Does `line` end the definition above it (when it is not indented)? */
const BLOCK_START = /^ {0,3}(?:\[\^[^\]]+\]:|\[[^\]]+\]:|#{1,6}(?:\s|$)|>|```|~~~|<|\||(?:[-*+]|\d{1,9}[.)])\s|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|=+[ \t]*$)/;

/** A piece of a definition's joined body: where it starts there, and in the chunk. */
interface Segment {
  at: number;
  from: number;
}

interface Found {
  defs: Array<{ label: string; def: Range; defLabel: Range; body: string; inCode: (pos: number) => boolean }>;
  /** By {@link labelKey}: where the first footnote definition the parser reads starts (rule 3). */
  owners: Map<string, number>;
  refs: Array<{ key: string; range: Range }>;
}

/**
 * The footnote references of a chunk, offsets relative to it. GFM reads `[^x]` as a reference only
 * when `x` is defined, so definitions that are in other chunks are stood in for in front of the
 * chunk (and closed off by a comment, so that the chunk reads as it did).
 */
function referencesOf(part: string, defined: Set<string>): Array<{ id: string; from: number; to: number }> {
  const missing = new Set<string>();
  for (const m of part.matchAll(MENTION_RE)) {
    const key = labelKey(m[1]!);
    if (!defined.has(key)) missing.add(key);
  }
  const stubs = missing.size ? [...missing].map((k) => `[^${k}]: x\n`).join("") + "\n<!---->\n\n" : "";
  return indexPart(stubs + part, parseMarkdown)
    .footnotes.filter((f) => !f.definition && f.from >= stubs.length)
    .map((f) => ({ id: f.id, from: f.from - stubs.length, to: f.to - stubs.length }));
}

function scanChunk(text: string, chunk: Chunk, bodyStart: number, found: Found): void {
  const from = Math.max(chunk.from, bodyStart);
  const part = text.slice(from, chunk.to);
  if (!ANY_MARKER_RE.test(part)) return;
  const index = indexPart(part, parseMarkdown);
  const code = index.code.slice().sort((a, b) => a.from - b.from);
  const opaque = index.opaque.slice().sort((a, b) => a.from - b.from);
  const defined = new Set<string>();
  for (const f of index.footnotes) {
    if (!f.definition) continue;
    const key = labelKey(f.id);
    defined.add(key);
    const at = from + Math.max(part.indexOf("[^", f.from), f.from);
    if (!found.owners.has(key) || at < found.owners.get(key)!) found.owners.set(key, at);
  }
  const lines = linesOf(text, from, chunk.to);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!ANY_MARKER_RE.test(l.text)) continue;
    const m = DEF_LINE_RE.exec(l.text);
    if (!m) continue;
    const at = l.from + l.text.indexOf(m[2]!);
    if (inRanges(opaque, at - from)) continue;
    const quotePrefix = m[1]!;
    let body = "";
    const segments: Segment[] = [];
    /** Adds the end of line `line` that `piece` is, trimmed. */
    const add = (line: Line, piece: string) => {
      if (body.length > MAX_DEFINITION) return;
      if (segments.length) body += " ";
      segments.push({ at: body.length, from: line.to - piece.trimStart().length - from });
      body += piece.trim();
    };
    add(l, m[4]!);
    let end = l.to;
    let blank = false;
    for (let j = i + 1; j < lines.length; j++) {
      let t = lines[j]!.text;
      if (quotePrefix) {
        const p = /^(?: {0,3}> ?)+/.exec(t);
        if (p) t = t.slice(p[0].length);
        else if (blank || t.trim() === "") break;
      }
      if (t.trim() === "") {
        blank = true;
        continue;
      }
      const indented = /^(?: {4}|\t)/.test(t);
      if (blank ? !indented : !indented && BLOCK_START.test(t)) break;
      blank = false;
      add(lines[j]!, t);
      end = lines[j]!.to;
    }
    const inCode = (pos: number) => {
      let s = segments[0]!;
      for (const x of segments) if (x.at <= pos) s = x;
      return !!inRanges(code, s.from + pos - s.at);
    };
    found.defs.push({ label: m[3]!, def: { from: l.from, to: end }, defLabel: { from: at, to: at + m[2]!.length }, body, inCode });
  }
  for (const r of referencesOf(part, defined)) found.refs.push({ key: labelKey(r.id), range: { from: from + r.from, to: from + r.to } });
}

const cache = new Map<string, ScannedCitation[]>();

/** Every citation of a document, in the order of their definitions, with their positions. */
export function scanCitations(text: string): ScannedCitation[] {
  if (!text.includes(MARKER)) return [];
  const hit = cache.get(text);
  if (hit) return hit;
  const bodyStart = text.length - splitFrontMatter(text).body.length;
  const found: Found = { defs: [], owners: new Map(), refs: [] };
  // Large documents: only the chunks that mention a citation are parsed, and each parse is cached
  // (chunk boundaries never fall inside code or an HTML block, see lib/mdChunks).
  for (const chunk of chunks(text)) scanChunk(text, chunk, bodyStart, found);
  const seen = new Set<string>();
  const out: ScannedCitation[] = [];
  for (const d of found.defs) {
    const key = labelKey(d.label);
    if (seen.has(key)) continue;
    seen.add(key);
    // Rule 3: a definition the parser reads in front of this one takes the label.
    if ((found.owners.get(key) ?? d.defLabel.from) < d.defLabel.from) continue;
    const fields = OWN_LABEL_RE.test(d.label) ? parseDefinitionBody(d.body, d.inCode) : null;
    if (!fields) continue;
    const refs = found.refs.filter((r) => r.key === key).map((r) => r.range);
    out.push({ label: d.label, ...fields, def: d.def, defLabel: d.defLabel, refs: refs.sort((a, b) => a.from - b.from) });
  }
  cache.set(text, out);
  if (cache.size > 8) cache.delete(cache.keys().next().value as string);
  return out;
}

/** The citations of a document (the contract's shape, no positions). */
export function parseCitations(text: string): Citation[] {
  return scanCitations(text).map((c) => ({ label: c.label, source_id: c.source_id, quote: c.quote, url: c.url, title: c.title, accessed: c.accessed }));
}

/** Citations `next` has that `base` does not (by source and quote): what a proposal would add. */
export function addedCitations(base: string, next: string): Array<{ source_id: string; quote: string }> {
  const had = new Set(scanCitations(base).map((c) => `${c.source_id}\n${c.quote}`));
  return scanCitations(next)
    .filter((c) => !had.has(`${c.source_id}\n${c.quote}`))
    .map((c) => ({ source_id: c.source_id, quote: c.quote }));
}

// ---- writing ----

/** Page text as inline Markdown: one line, nothing in it read as syntax. */
export function escapeInline(s: string): string {
  return collapse(s)
    .replace(/[\\`*_[\]~$]/g, "\\$&")
    .replace(/<(?=[A-Za-z!/?])/g, "\\<")
    .replace(/&(?=#?\w+;)/g, "\\&");
}

function balancedParens(s: string): boolean {
  let depth = 0;
  for (const c of s) {
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/** A URL as a link destination that needs no `<…>` and no escapes. */
export function encodeUrl(url: string): string {
  let out = url.replace(/[\p{Cc} <>\\"]/gu, (c) => encodeURIComponent(c));
  if (!balancedParens(out)) out = out.replace(/\(/g, "%28").replace(/\)/g, "%29");
  // `&amp;` in an address is part of it, not a character reference.
  return out.replace(/&(?=#?\w+;)/g, "\\&");
}

export function formatReference(label: string): string {
  return `[^${label}]`;
}

/** `s` as link text: one line, no longer than the reader takes (rule 9). */
function linkText(s: string): string {
  const one = collapse(s);
  if (one.length <= MAX_TITLE) return escapeInline(one);
  return escapeInline(one.slice(0, MAX_TITLE).replace(/[\uD800-\uDBFF]$/, "")) + "…";
}

export function formatDefinition(c: Citation): string {
  const title = linkText(c.title) || linkText(c.url) || c.source_id;
  const link = c.url ? `[${title}](${encodeUrl(c.url)})` : title;
  return `[^${c.label}]: ${link}, accessed ${c.accessed}: “${escapeInline(c.quote)}” <!-- amark-cite {"source":"${c.source_id}"} -->`;
}

function randomHex8(): string {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A label no footnote of `text` uses. */
export function newLabel(text: string, random: () => string = randomHex8): string {
  const lower = text.toLowerCase();
  for (let i = 0; i < 1000; i++) {
    const label = `amark-${random()}`;
    if (!lower.includes(`[^${label.toLowerCase()}]`)) return label;
  }
  throw new Error("could not find a free citation label");
}

/** Where the reference goes: right after a piece of the text, at the end of a 1-based line, or at an offset (the user's cursor). */
export type Place = { afterText: string } | { line: number } | { at: number };

/** One replacement of `text.slice(from, to)`; offsets into the document the insertion was made on. */
export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** `edits` (in order, apart) turn the old document into `text` and touch nothing else. */
export type InsertResult = { ok: true; text: string; label: string; line: number; edits: TextEdit[] } | { ok: false; error: string };

const fail = (error: string): InsertResult => ({ ok: false, error });

interface Node {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Node[];
}

/** The chunk of `text` around `pos`, never reaching into the front matter. */
function partAt(text: string, pos: number, bodyStart: number): { from: number; part: string } {
  const all = chunks(text);
  const c = all.find((x) => pos >= x.from && pos < x.to) ?? all[all.length - 1]!;
  const from = Math.max(c.from, bodyStart);
  return { from, part: text.slice(from, Math.max(c.to, from)) };
}

/** Every node of the parsed chunk whose source range holds `pos`, outermost first. */
function nodesAt(part: string, pos: number): Array<{ type: string; from: number; to: number }> {
  const out: Array<{ type: string; from: number; to: number }> = [];
  const walk = (n: Node) => {
    const from = n.position?.start.offset;
    const to = n.position?.end.offset;
    if (n.type !== "root") {
      if (from === undefined || to === undefined || pos < from || pos > to) return;
      out.push({ type: n.type, from, to });
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(parseMarkdown(part) as unknown as Node);
  return out;
}

/** Inline constructs a reference must not land inside: it goes right after them. */
const ATOMIC = new Set(["inlineCode", "inlineMath", "link", "linkReference", "image", "imageReference", "footnoteReference", "html"]);

/** Blocks that take no reference at all. */
const CLOSED: Record<string, string> = {
  code: "a code block",
  math: "a formula block",
  footnoteDefinition: "a footnote definition",
  definition: "a link definition",
  yaml: "front matter",
  thematicBreak: "a horizontal rule",
};

/**
 * Where a reference asked for at `pos` actually goes, or why it cannot go there. `pos` is a position
 * between two characters of the line it belongs to.
 */
function settle(text: string, pos: number, bodyStart: number): { pos: number } | { error: string } {
  if (pos <= bodyStart) return { error: "the front matter or the very start of the document" };
  let at = pos;
  for (let round = 0; round < 8; round++) {
    const { from, part } = partAt(text, at - 1, bodyStart);
    const rel = at - from;
    const nodes = nodesAt(part, rel);
    for (const n of nodes) {
      // Strictly inside the block, or at its very end (a position after its last character).
      if (CLOSED[n.type] && rel > n.from) return { error: CLOSED[n.type]! };
      if (n.type === "html" && rel > n.from && /^<(?!!--)/.test(part.slice(n.from, n.to)) && part.slice(n.from, n.to).includes("\n")) return { error: "a block of raw HTML" };
    }
    const comment = commentRanges(part, indexPart(part, parseMarkdown).code).find((c) => rel > c.from && rel < c.to);
    const atomic = nodes.find((n) => ATOMIC.has(n.type) && rel > n.from && rel < n.to);
    const move = comment?.to ?? atomic?.to;
    if (move === undefined) break;
    at = from + move;
  }
  let slashes = 0;
  while (text[at - slashes - 1] === "\\") slashes++;
  if (slashes % 2 === 1) at--;
  return { pos: at };
}

function lineNumber(text: string, pos: number): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < pos; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

const MAX_CANDIDATES = 40;

function positionAfterText(text: string, afterText: string, bodyStart: number): { pos: number } | { error: string } {
  let needle = text.includes("\r\n") ? afterText.replace(/\r?\n/g, "\r\n") : afterText.replace(/\r\n/g, "\n");
  needle = needle.replace(/\s+$/, "");
  if (!needle) return { error: "after_text must not be empty." };
  const hits: number[] = [];
  const refused: string[] = [];
  let looked = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    if (i < bodyStart) continue;
    // Each candidate costs a parse of its surroundings: a needle this common is no use anyway.
    if (++looked > MAX_CANDIDATES) return { error: `after_text occurs more than ${MAX_CANDIDATES} times. Include more of the text before it to make it unique, or give line instead.` };
    // Text that only occurs in a footnote definition (a citation's own quote) is not a place to cite.
    const r = settle(text, i + needle.length, bodyStart);
    if ("pos" in r) hits.push(r.pos);
    else refused.push(r.error);
    if (hits.length > 20) break;
  }
  if (hits.length === 0) {
    return {
      error: refused.length
        ? `after_text only occurs in places that cannot take a footnote reference (${[...new Set(refused)].join(", ")}). Choose text in a paragraph, list item, heading or table cell.`
        : "after_text was not found in the document. It must match the Markdown exactly, including punctuation and formatting characters. Read the document again (read_document) and copy the text from there.",
    };
  }
  if (hits.length > 1) {
    return { error: `after_text occurs ${hits.length > 20 ? "more than 20" : hits.length} times (lines ${hits.slice(0, 6).map((p) => lineNumber(text, p)).join(", ")}${hits.length > 6 ? ", …" : ""}). Include more of the text before it to make it unique, or give line instead.` };
  }
  return { pos: hits[0]! };
}

function positionAtLine(text: string, line: number, bodyStart: number): { pos: number } | { error: string } {
  const lines = linesOf(text, 0, text.length);
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return { error: `line must be between 1 and ${lines.length}.` };
  const l = lines[line - 1]!;
  if (l.from < bodyStart) return { error: `line ${line} is in the front matter; choose a line of text.` };
  let content = l.text.replace(/[ \t]+$/, "");
  if (!content.trim()) return { error: `line ${line} is empty; give the line that makes the claim.` };
  if (/^[ \t]*(?:```|~~~|\$\$)/.test(content)) return { error: `line ${line} opens or closes a block; give a line of text.` };
  if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(content) || /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-*:?[ \t]*)*$/.test(content)) return { error: `line ${line} is a rule or underline, not text.` };
  // A closed ATX heading and a table row end in syntax: the reference goes in front of it.
  if (/^ {0,3}#{1,6}[ \t]/.test(content)) content = content.replace(/[ \t]+#+$/, "");
  const row = nodesAt(partAt(text, l.from, bodyStart).part, l.from + content.length - partAt(text, l.from, bodyStart).from).some((n) => n.type === "tableRow" || n.type === "table");
  if (row && content.endsWith("|") && !content.endsWith("\\|")) content = content.slice(0, -1).replace(/[ \t]+$/, "");
  const r = settle(text, l.from + content.length, bodyStart);
  return "pos" in r ? r : { error: `line ${line} is part of ${r.error}; give a line of text.` };
}

function positionAtOffset(text: string, at: number, bodyStart: number): { pos: number } | { error: string } {
  let pos = Math.min(Math.max(at, 0), text.length);
  // Behind the words, not behind the space or line break after them.
  while (pos > bodyStart && /[ \t\r\n]/.test(text[pos - 1]!)) pos--;
  const r = settle(text, pos, bodyStart);
  return "pos" in r ? r : { error: `A citation cannot go here: it is ${r.error}. Put the cursor behind the sentence you are citing.` };
}

/**
 * `text` with the footnote of citation `label` rewritten to cite another capture: the reference
 * stays where it is, and what the user wrote behind the footnote stays too.
 */
export function retargetCitation(text: string, label: string, citation: Omit<Citation, "label">): { ok: true; text: string } | { ok: false; error: string } {
  const old = scanCitations(text).find((c) => c.label === label);
  if (!old) return { ok: false, error: "That citation is not in the text any more." };
  const quote = collapse(citation.quote);
  if (!quote) return { ok: false, error: "The quote is empty." };
  if (!SOURCE_ID_RE.test(citation.source_id)) return { ok: false, error: `"${citation.source_id}" is not a source id (src_ + 16 hex characters).` };
  const def = text.slice(old.defLabel.from, old.def.to);
  const comment = /<!--\s*amark-cite\s+\{[\s\S]*?\}\s*-->/.exec(def);
  const tail = comment ? def.slice(comment.index + comment[0].length) : "";
  const next = text.slice(0, old.defLabel.from) + formatDefinition({ ...citation, label, quote }) + tail + text.slice(old.def.to);
  const made = scanCitations(next).find((c) => c.label === label);
  if (!made || made.source_id !== citation.source_id || made.refs.length !== old.refs.length) {
    return { ok: false, error: "This footnote could not be rewritten safely. Edit it in the Source view." };
  }
  return { ok: true, text: next };
}

/**
 * The document with a new citation: the reference at `place`, the definition at the very end (so
 * after any footnote definitions already there), a blank line before it. Everything else keeps its
 * bytes; only blank lines at the end of the document are normalised to one final line break.
 */
export function insertCitation(text: string, citation: Omit<Citation, "label"> & { label?: string }, place: Place): InsertResult {
  const quote = collapse(citation.quote);
  if (!quote) return fail("The quote is empty.");
  if (!SOURCE_ID_RE.test(citation.source_id)) return fail(`"${citation.source_id}" is not a source id (src_ + 16 hex characters).`);
  const bodyStart = text.length - splitFrontMatter(text).body.length;
  const at = "afterText" in place ? positionAfterText(text, place.afterText, bodyStart) : "line" in place ? positionAtLine(text, place.line, bodyStart) : positionAtOffset(text, place.at, bodyStart);
  if ("error" in at) return fail(at.error);
  const label = citation.label ?? newLabel(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const definition = formatDefinition({ ...citation, label, quote });
  // `[^x](` would be read as a link whose text is `^x`.
  const gap = text[at.pos] === "(" ? " " : "";
  // A bare URL swallows a reference glued to it: then a space goes in front.
  for (const lead of ["", " "]) {
    const withRef = text.slice(0, at.pos) + lead + formatReference(label) + gap + text.slice(at.pos);
    const body = withRef.replace(/(?:\r?\n[ \t]*)+$/, "");
    const tail = eol + eol + definition + eol;
    const next = body + tail;
    const refAt = at.pos + lead.length;
    if (!isFootnoteAt(next, refAt, label, definition, bodyStart)) continue;
    const inserted = lead + formatReference(label) + gap;
    // Where the blank lines at the end of the old document start (they are replaced by `tail`).
    const end = body.length - inserted.length;
    const edits: TextEdit[] =
      end > at.pos
        ? [
            { from: at.pos, to: at.pos, insert: inserted },
            { from: end, to: text.length, insert: tail },
          ]
        : [{ from: at.pos, to: text.length, insert: inserted + tail }];
    return { ok: true, text: next, label, line: lineNumber(next, refAt), edits };
  }
  return fail("The footnote could not be added: the document seems to end inside an unclosed code block or HTML comment, or a reference would not be read at that place. Close the block, or choose another place.");
}

/** Does `next` read as the citation `label`, with a real footnote reference at `refAt`? */
function isFootnoteAt(next: string, refAt: number, label: string, definition: string, bodyStart: number): boolean {
  const made = scanCitations(next).find((c) => c.label === label);
  if (!made || !made.refs.some((r) => r.from === refAt)) return false;
  // The Markdown parser decides: the chunk holding the reference, with the definition beside it.
  const { from, part } = partAt(next, refAt, bodyStart);
  const sample = part.includes(definition) ? part : `${part}\n\n${definition}\n`;
  return nodesAt(sample, refAt - from + 1).some((n) => n.type === "footnoteReference" && n.from === refAt - from);
}
