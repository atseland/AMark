/**
 * An old version with its differences from the current text marked (board A10), as one Markdown text:
 * what only the old version has is wrapped in one pair of private-use characters, what only the
 * current text has in another. The renderer turns the pairs into struck-through and underlined
 * text (`Rendered.tsx`). Pure.
 */
import { stripMarkers } from "../comments/markers";
import { blocksOf } from "../review/blocks";
import { computeChanges } from "../review/changes";

export const DEL_OPEN = "\uE000";
export const DEL_CLOSE = "\uE001";
export const INS_OPEN = "\uE002";
export const INS_CLOSE = "\uE003";

export const SENTINELS = /[\uE000-\uE003]/g;

const PREFIX = /^(\s*(?:(?:#{1,6}|[-*+]|\d{1,9}[.)]|>)\s+(?:\[[ xX]\]\s+)?)*)/;
/** Lines that are only structure: marking them would break what they build. */
const STRUCTURE = /^\s*(?:`{3,}|~{3,}|\|?\s*:?-{3,}[-:| ]*$)/;

/** Wraps the words of `text`, line by line, leaving the signs that make blocks outside. */
function wrap(text: string, open: string, close: string, atLineStart: boolean): string {
  return text
    .split("\n")
    .map((line, i) => {
      if (!line.trim() || STRUCTURE.test(line)) return line;
      const prefix = i > 0 || atLineStart ? (PREFIX.exec(line)?.[1] ?? "") : "";
      const rest = line.slice(prefix.length);
      return rest ? `${prefix}${open}${rest}${close}` : line;
    })
    .join("\n");
}

export interface Marked {
  text: string;
  differences: number;
}

type Entry = { kind: "same"; at: number } | { kind: "ins"; at: number } | { kind: "del"; was: number } | { kind: "pair"; was: number; at: number };

const wordsOf = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** How much two blocks are about the same words: 0 to 1. */
function alike(a: string, b: string): number {
  const x = wordsOf(a);
  const y = wordsOf(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.min(x.size, y.size);
}

/** From this much overlap two blocks are one block rewritten, not one removed and one added. */
const ALIKE = 0.22;

/** The blocks of both texts side by side: kept, rewritten, removed and added. */
function aligned(a: readonly string[], b: readonly string[]): Entry[] {
  // The longest run of blocks both have, in order.
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: Entry[] = [];
  let gone: number[] = [];
  let come: number[] = [];
  const flush = () => {
    let next = 0;
    for (const at of come) {
      let k = next;
      while (k < gone.length && alike(a[gone[k]!]!, b[at]!) < ALIKE) k++;
      if (k === gone.length) {
        out.push({ kind: "ins", at });
        continue;
      }
      for (; next < k; next++) out.push({ kind: "del", was: gone[next]! });
      out.push({ kind: "pair", was: gone[next++]!, at });
    }
    for (; next < gone.length; next++) out.push({ kind: "del", was: gone[next]! });
    gone = [];
    come = [];
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      out.push({ kind: "same", at: j });
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && table[i + 1]![j]! >= table[i]![j + 1]!)) gone.push(i++);
    else come.push(j++);
  }
  flush();
  return out;
}

/** One rewritten block with the words that differ marked. */
function rewritten(old: string, now: string): { text: string; differences: number } {
  const { changes } = computeChanges({ baseline: old, current: now, granularity: "sentence" });
  let out = "";
  let at = 0;
  const lineStart = () => out === "" || out.endsWith("\n");
  for (const c of changes) {
    out += now.slice(at, c.curFrom);
    if (c.oldText) out += wrap(c.oldText, DEL_OPEN, DEL_CLOSE, lineStart());
    if (c.oldText && c.newText) out += c.oldText.endsWith("\n") || /\s$/.test(c.oldText) ? "" : " ";
    if (c.newText) out += wrap(c.newText, INS_OPEN, INS_CLOSE, lineStart());
    at = c.curTo;
  }
  return { text: out + now.slice(at), differences: Math.max(1, changes.length) };
}

export function markedMarkdown(old: string, current: string): Marked {
  const a = stripMarkers(old);
  const b = stripMarkers(current);
  const was = blocksOf(a);
  const now = blocksOf(b);
  const entries = aligned(
    was.map((x) => a.slice(x.from, x.to)),
    now.map((x) => b.slice(x.from, x.to)),
  );
  let out = "";
  let differences = 0;
  let end = 0;
  let lastKind = "";
  for (const e of entries) {
    const block = e.kind === "del" ? was[e.was]! : now[e.at]!;
    const kind = block.kind;
    // Between blocks: what the current text has there; an old block sits as its kind asks.
    const gap = e.kind === "del" ? "" : b.slice(end, block.from);
    const sep = out === "" ? "" : kind === "item" && lastKind === "item" ? "\n" : /\n[ \t]*\n/.test(gap) || e.kind === "del" || !gap.includes("\n") ? "\n\n" : "\n";
    let text: string;
    if (e.kind === "same") text = b.slice(block.from, block.to);
    else if (e.kind === "del") {
      text = wrap(a.slice(block.from, block.to), DEL_OPEN, DEL_CLOSE, true);
      differences++;
    } else if (e.kind === "ins") {
      text = wrap(b.slice(block.from, block.to), INS_OPEN, INS_CLOSE, true);
      differences++;
    } else {
      const r = rewritten(a.slice(was[e.was]!.from, was[e.was]!.to), b.slice(block.from, block.to));
      text = r.text;
      differences += r.differences;
    }
    out += sep + text;
    if (e.kind !== "del") end = block.to;
    lastKind = kind;
  }
  return { text: out + (out ? "\n" : ""), differences };
}

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** A rehype plugin: the pairs become `<del>` and `<ins>`, also where a pair spans other elements. */
export function rehypeMarks() {
  return (tree: HastNode) => {
    let open: "del" | "ins" | null = null;
    const mark = (kind: "del" | "ins", value: string): HastNode => ({
      type: "element",
      tagName: kind,
      properties: { className: kind === "del" ? ["am-del"] : ["am-ins", "am-ins-new"] },
      children: [{ type: "text", value }],
    });
    const walk = (node: HastNode) => {
      if (!node.children) return;
      const out: HastNode[] = [];
      for (const child of node.children) {
        if (child.type !== "text") {
          walk(child);
          out.push(child);
          continue;
        }
        for (const part of (child.value ?? "").split(/([\uE000-\uE003])/)) {
          if (part === DEL_OPEN) open = "del";
          else if (part === INS_OPEN) open = "ins";
          else if (part === DEL_CLOSE || part === INS_CLOSE) open = null;
          else if (part) out.push(open && part.trim() ? mark(open, part) : { type: "text", value: part });
        }
      }
      node.children = out;
    };
    walk(tree);
  };
}
