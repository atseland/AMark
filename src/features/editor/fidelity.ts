/**
 * Serialisation fidelity for the Formatted view.
 *
 * Milkdown re-serialises the whole document on every edit, which rewrites style choices the author
 * made on purpose (`*em*` -> `_em_`, `*` bullets, setext headings, `~~~` fences, ...). Two measures:
 *
 *  1. {@link detectStyle} reads the document's own habits so remark-stringify writes new or changed
 *     blocks the same way.
 *  2. {@link mergeEdit} keeps the original text of every top-level block the edit did not touch. It
 *     diffs the editor's serialisation before (`known`) and after (`next`) the edit, and applies only
 *     the changed blocks (and, inside a changed block, only the changed lines) to the original text.
 *
 * Front matter is not part of the Markdown the editor sees ({@link splitFrontMatter}).
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { toString } from "mdast-util-to-string";
import type { Nodes, Parents } from "mdast";

export interface FrontMatterSplit {
  /** Front matter including its delimiters and the line break after the closing one ("" if none). */
  front: string;
  body: string;
}

const FRONT = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** A leading byte order mark belongs to `front` (kept verbatim on write); with no front matter it is returned alone as `front`. */
export function splitFrontMatter(text: string): FrontMatterSplit {
  const m = FRONT.exec(text);
  if (!m) return text.startsWith("\uFEFF") ? { front: "\uFEFF", body: text.slice(1) } : { front: "", body: text };
  return { front: m[0], body: text.slice(m[0].length) };
}

/** Options we write into remark-stringify (mdast-util-to-markdown) for one document. */
export interface StyleOptions {
  bullet?: "-" | "*" | "+";
  emphasis?: "*" | "_";
  strong?: "*" | "_";
  rule?: "-" | "*" | "_";
  ruleRepetition?: number;
  ruleSpaces?: boolean;
  fence?: "`" | "~";
  listItemIndent?: "one" | "tab" | "mixed";
  incrementListMarker?: boolean;
  setext?: boolean;
  closeAtx?: boolean;
  /** Hard line break style: backslash + newline (default) or two trailing spaces. */
  hardBreak?: "backslash" | "spaces";
}

// Maths is parsed like the editor does, so a `$$` block that contains blank lines is one block here too.
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

/** Parse Markdown (CommonMark + GFM) into an mdast tree with source positions. */
export function parseMarkdown(text: string): Parents {
  return parser.parse(text) as Parents;
}

function walk(node: Nodes, fn: (n: Nodes, parent: Parents | undefined) => void, parent?: Parents): void {
  fn(node, parent);
  if ("children" in node) for (const c of node.children) walk(c as Nodes, fn, node);
}

function majority<T extends string | boolean>(votes: T[]): T | undefined {
  if (votes.length === 0) return undefined;
  const counts = new Map<T, number>();
  for (const v of votes) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: T | undefined;
  let n = 0;
  for (const [v, c] of counts) {
    if (c > n) {
      best = v;
      n = c;
    }
  }
  return best;
}

/** Style habits of `text` (front matter already removed). Unknown aspects stay undefined. */
export function detectStyle(text: string): StyleOptions {
  const root = parseMarkdown(text);
  const em: ("*" | "_")[] = [];
  const strong: ("*" | "_")[] = [];
  const bullets: ("-" | "*" | "+")[] = [];
  const rules: string[] = [];
  const fences: ("`" | "~")[] = [];
  const indents: ("one" | "tab")[] = [];
  const setext: boolean[] = [];
  const closeAtx: boolean[] = [];
  const increments: boolean[] = [];
  const breaks: ("backslash" | "spaces")[] = [];
  walk(root, (n, parent) => {
    const s = n.position?.start.offset;
    const e = n.position?.end.offset;
    if (s === undefined || e === undefined) return;
    switch (n.type) {
      case "emphasis":
        if (text[s] === "*" || text[s] === "_") em.push(text[s]);
        break;
      case "strong":
        if (text[s] === "*" || text[s] === "_") strong.push(text[s]);
        break;
      case "list": {
        if (!n.ordered) {
          const c = text[s];
          if (c === "-" || c === "*" || c === "+") bullets.push(c);
        } else if (n.children.length >= 2) {
          const first = /^\s*(\d+)/.exec(text.slice(s, e));
          const second = /\n\s*(\d+)[.)]/.exec(text.slice(s, e));
          if (first && second) increments.push(first[1] !== second[1]);
        }
        break;
      }
      case "listItem": {
        const child = n.children[0];
        const cs = child?.position?.start.offset;
        if (child && cs !== undefined && child.position?.start.line === n.position?.start.line) {
          const gap = cs - s;
          const ordered = (parent as { ordered?: boolean | null } | undefined)?.ordered;
          // "- x" / "1. x" are 'one'; bullets padded to a tab stop ("-   x") are 'tab'.
          if (!ordered && gap >= 4) indents.push("tab");
          else if (!ordered && gap >= 2) indents.push("one");
        }
        break;
      }
      case "thematicBreak":
        rules.push(text.slice(s, e));
        break;
      case "code":
        if (text.startsWith("```", s) || text.startsWith("~~~", s)) fences.push(text[s] as "`" | "~");
        break;
      case "heading": {
        const atx = text[s] === "#";
        setext.push(!atx);
        if (atx) closeAtx.push(/[ \t]#+[ \t]*$/.test(text.slice(s, e)));
        break;
      }
      case "break":
        breaks.push(text[s] === "\\" ? "backslash" : "spaces");
        break;
      default:
    }
  });
  const out: StyleOptions = {};
  const set = <K extends keyof StyleOptions>(k: K, v: StyleOptions[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  set("emphasis", majority(em));
  set("strong", majority(strong));
  set("bullet", majority(bullets));
  set("fence", majority(fences));
  set("listItemIndent", majority(indents));
  set("setext", majority(setext));
  set("closeAtx", majority(closeAtx));
  set("incrementListMarker", majority(increments));
  set("hardBreak", majority(breaks));
  const rule = majority(rules);
  if (rule) {
    const ch = rule.replace(/[\s]/g, "")[0];
    if (ch === "-" || ch === "*" || ch === "_") out.rule = ch;
    out.ruleRepetition = Math.max(3, rule.replace(/\s/g, "").length);
    out.ruleSpaces = /\s/.test(rule);
  }
  return out;
}

/** mdast-util-to-markdown `break` handler for the two-space style. */
function spacesBreak(): string {
  return "  \n";
}

/**
 * Apply `style` to the (mutable, shared with remark-stringify) options object, resetting every key
 * the previous document may have set.
 */
export function applyStyle(options: Record<string, unknown>, style: StyleOptions): void {
  const keys = [
    "bullet",
    "emphasis",
    "strong",
    "rule",
    "ruleRepetition",
    "ruleSpaces",
    "fence",
    "listItemIndent",
    "incrementListMarker",
    "setext",
    "closeAtx",
  ] as const;
  for (const k of keys) delete options[k];
  const { hardBreak, ...rest } = style;
  Object.assign(options, rest);
  const handlers = { ...((options.handlers as Record<string, unknown> | undefined) ?? {}) };
  if (hardBreak === "spaces") handlers.break = spacesBreak;
  else delete handlers.break;
  options.handlers = handlers;
}

/* ------------------------------------------------------------------------------------------------
 * Block level merge
 * ---------------------------------------------------------------------------------------------- */

interface Block {
  start: number;
  end: number;
  type: string;
  key: string;
}

function blocksOf(text: string): Block[] {
  const out: Block[] = [];
  for (const n of parseMarkdown(text).children) {
    const start = n.position?.start.offset;
    const end = n.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    out.push({ start, end, type: n.type, key: `${n.type}:${toString(n as Nodes).replace(/\s+/g, " ").trim()}` });
  }
  return out;
}

/** Longest common subsequence of two sequences under an equality function; returns matched index pairs. */
function lcs<A, B>(a: A[], b: B[], eq: (x: A, y: B) => boolean): [number, number][] {
  const n = a.length;
  const m = b.length;
  // Trim common prefix/suffix first, the table only covers the middle.
  let pre = 0;
  while (pre < n && pre < m && eq(a[pre]!, b[pre]!)) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && eq(a[n - 1 - suf]!, b[m - 1 - suf]!)) suf++;
  const pairs: [number, number][] = [];
  for (let i = 0; i < pre; i++) pairs.push([i, i]);
  const an = n - pre - suf;
  const bn = m - pre - suf;
  if (an > 0 && bn > 0 && an * bn <= 4_000_000) {
    const w = bn + 1;
    const t = new Uint32Array((an + 1) * w);
    for (let i = an - 1; i >= 0; i--)
      for (let j = bn - 1; j >= 0; j--)
        t[i * w + j] = eq(a[pre + i]!, b[pre + j]!) ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < an && j < bn) {
      if (eq(a[pre + i]!, b[pre + j]!)) {
        pairs.push([pre + i, pre + j]);
        i++;
        j++;
      } else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++;
      else j++;
    }
  }
  for (let k = suf; k > 0; k--) pairs.push([n - k, m - k]);
  return pairs;
}

/** Map each block of `known` to the block of `orig` it came from (-1 when unknown). */
function alignBlocks(orig: Block[], known: Block[]): number[] {
  if (orig.length === known.length && orig.every((b, i) => b.type === known[i]?.type)) return known.map((_, i) => i);
  const map = known.map(() => -1);
  for (const [k, o] of lcs(known, orig, (x, y) => x.key === y.key)) map[k] = o;
  // Unmatched blocks squeezed between two matched ones with the same count on both sides pair up by position.
  let k = 0;
  while (k < known.length) {
    if (map[k]! >= 0) {
      k++;
      continue;
    }
    let k2 = k;
    while (k2 < known.length && map[k2]! < 0) k2++;
    const oFrom = k === 0 ? 0 : map[k - 1]! + 1;
    const oTo = k2 === known.length ? orig.length : map[k2]!;
    if (oTo - oFrom === k2 - k) for (let i = 0; i < k2 - k; i++) map[k + i] = oFrom + i;
    k = k2;
  }
  return map;
}

function splitLines(s: string): string[] {
  return s.split(/\r?\n/);
}

/**
 * Intentional edge whitespace written as a character reference (`&#32;`, `&#x20;`, `&nbsp;`...).
 * The serialiser leaves blanks at the edge of a block out (a stray keystroke must not be written),
 * so when the author's own source line had one at that edge and the edited line lost it, it is put
 * back: editing the text of `# &#32;Title` gives `# &#32;Titles`, not `# Titles`.
 */
const EDGE_REF = "(?:&#0*32;|&#x0*20;|&#0*160;|&#x0*a0;|&nbsp;)+";
const BLOCK_PREFIX = "[ \\t]*(?:>[ \\t]*)*(?:#{1,6}[ \\t]+|[-*+][ \\t]+(?:\\[[ xX]\\][ \\t]+)?|\\d{1,9}[.)][ \\t]+)?";
const LEAD_ORIG = new RegExp(`^(${BLOCK_PREFIX})(${EDGE_REF})`, "i");
const LEAD_NEW = new RegExp(`^(${BLOCK_PREFIX})`);
const HAS_LEAD = new RegExp(`^${BLOCK_PREFIX}${EDGE_REF}`, "i");
const TRAIL = new RegExp(`(${EDGE_REF})$`, "i");

export function keepEdgeReferences(origLine: string, newLine: string): string {
  let out = newLine;
  const lead = LEAD_ORIG.exec(origLine);
  if (lead && !HAS_LEAD.test(out)) {
    const pre = LEAD_NEW.exec(out)?.[1] ?? "";
    out = pre + lead[2] + out.slice(pre.length);
  }
  const trail = TRAIL.exec(origLine);
  if (trail && !TRAIL.test(out) && out.trim() !== "") out += trail[1];
  return out;
}

/** Replace the changed lines of `orig` (same line count as `oldK`) with those of `newK`. */
function mergeBlockText(orig: string, oldK: string, newK: string, eol: string): string {
  const o = splitLines(orig);
  const a = splitLines(oldK);
  const b = splitLines(newK);
  if (o.length !== a.length) return newK.replace(/\n/g, eol);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  let changed = b.slice(p, b.length - q);
  // Same number of lines on both sides: line k of the edit replaces line k of the author's source.
  if (changed.length === o.length - q - p) changed = changed.map((line, k) => keepEdgeReferences(o[p + k]!, line));
  const merged = [...o.slice(0, p), ...changed, ...o.slice(o.length - q)];
  return merged.join(eol);
}

/**
 * Apply the edit `known` -> `next` (both serialised by the editor) to `orig`, the document text the
 * editor was loaded from. Untouched blocks keep their original bytes.
 */
export function mergeEdit(orig: string, known: string, next: string): string {
  if (next === known) return orig;
  const eol = orig.includes("\r\n") ? "\r\n" : "\n";
  const ob = blocksOf(orig);
  const kb = blocksOf(known);
  const nb = blocksOf(next);
  const fallback = () => next.replace(/\r?\n/g, eol);
  if (kb.length === 0 && ob.length === 0) return fallback();
  const map = alignBlocks(ob, kb);

  // Hunks of the block diff known -> next, compared by exact text.
  const kt = kb.map((b) => known.slice(b.start, b.end));
  const nt = nb.map((b) => next.slice(b.start, b.end));
  const pairs = lcs(kt, nt, (x, y) => x === y);
  interface Hunk {
    k0: number;
    k1: number;
    n0: number;
    n1: number;
  }
  const hunks: Hunk[] = [];
  let ki = 0;
  let ni = 0;
  for (const [pk, pn] of [...pairs, [kt.length, nt.length] as [number, number]]) {
    if (pk > ki || pn > ni) hunks.push({ k0: ki, k1: pk, n0: ni, n1: pn });
    ki = pk + 1;
    ni = pn + 1;
  }
  if (hunks.length === 0) return orig; // only whitespace between blocks differs

  interface Patch {
    from: number;
    to: number;
    text: string;
  }
  const patches: Patch[] = [];
  const newText = (h: Hunk) => (h.n1 > h.n0 ? next.slice(nb[h.n0]!.start, nb[h.n1 - 1]!.end).replace(/\r?\n/g, eol) : "");
  for (const h of hunks) {
    const removed = h.k1 - h.k0;
    const added = h.n1 - h.n0;
    if (removed === 0) {
      // Pure insertion after the original block that precedes it.
      const prev = h.k0 === 0 ? -1 : map[h.k0 - 1]!;
      if (h.k0 > 0 && prev < 0) return fallback();
      if (prev < 0) {
        const at = ob.length > 0 ? ob[0]!.start : 0;
        patches.push({ from: at, to: at, text: newText(h) + eol + eol });
      } else {
        patches.push({ from: ob[prev]!.end, to: ob[prev]!.end, text: eol + eol + newText(h) });
      }
      continue;
    }
    const idx: number[] = [];
    for (let i = h.k0; i < h.k1; i++) idx.push(map[i]!);
    if (idx.some((i) => i < 0)) return fallback();
    for (let i = 1; i < idx.length; i++) if (idx[i] !== idx[i - 1]! + 1) return fallback();
    const first = ob[idx[0]!]!;
    const last = ob[idx[idx.length - 1]!]!;
    if (added === 0) {
      // Delete the blocks together with the gap that follows (or precedes, for the last block).
      const following = ob[idx[idx.length - 1]! + 1];
      if (following) patches.push({ from: first.start, to: following.start, text: "" });
      else {
        const before = ob[idx[0]! - 1];
        patches.push({ from: before ? before.end : first.start, to: last.end, text: "" });
      }
    } else if (removed === 1 && added === 1) {
      patches.push({ from: first.start, to: first.end, text: mergeBlockText(orig.slice(first.start, first.end), kt[h.k0]!, nt[h.n0]!, eol) });
    } else {
      patches.push({ from: first.start, to: last.end, text: newText(h) });
    }
  }
  patches.sort((x, y) => x.from - y.from || x.to - y.to);
  let out = "";
  let pos = 0;
  for (const p of patches) {
    if (p.from < pos) return fallback();
    out += orig.slice(pos, p.from) + p.text;
    pos = p.to;
  }
  return out + orig.slice(pos);
}
