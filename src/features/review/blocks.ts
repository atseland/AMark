/**
 * The blocks of a Markdown text, as the review names and stacks them: a list item, a paragraph, a
 * heading, a table, a code block and the front matter are one block each. Pure, line based: it only
 * has to say which changes belong together and what to call the place.
 */

export type BlockKind = "front" | "heading" | "item" | "paragraph" | "table" | "code" | "quote";

export interface Block {
  /** Offsets in the text; `to` excludes the final line break. */
  from: number;
  to: number;
  kind: BlockKind;
  /** The text of the heading the block stands under (for a heading: its own). */
  heading: string;
  /** 1-based among the blocks of its kind under that heading. */
  ordinal: number;
  /** 1-based first line. */
  line: number;
}

const ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE = /^\s*\|/;
const QUOTE = /^ {0,3}>/;

const COMMENTS = /<!--[\s\S]*?-->/g;

export function blocksOf(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split("\n");
  let offset = 0;
  const starts = lines.map((l) => {
    const at = offset;
    offset += l.length + 1;
    return at;
  });
  let heading = "";
  const counts = new Map<string, number>();
  const push = (kind: BlockKind, first: number, last: number) => {
    const key = `${heading}\u0000${kind}`;
    const ordinal = (counts.get(key) ?? 0) + 1;
    counts.set(key, ordinal);
    out.push({ from: starts[first]!, to: starts[last]! + lines[last]!.replace(/\r$/, "").length, kind, heading, ordinal, line: first + 1 });
  };
  let i = 0;
  if (lines[0]?.replace(/^\uFEFF/, "").trim() === "---") {
    const end = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (end > 0) {
      push("front", 0, end);
      i = end + 1;
    }
  }
  while (i < lines.length) {
    const line = lines[i]!.replace(/\r$/, "");
    if (line.trim() === "") {
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      heading = h[2]!.replace(COMMENTS, "").replace(/[*_`]/g, "").trim();
      push("heading", i, i);
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trimStart().startsWith(fence[1]!)) j++;
      j = Math.min(j, lines.length - 1);
      push("code", i, j);
      i = j + 1;
      continue;
    }
    const kind: BlockKind = ITEM.test(line) ? "item" : TABLE.test(line) ? "table" : QUOTE.test(line) ? "quote" : "paragraph";
    let j = i;
    while (j + 1 < lines.length) {
      const next = lines[j + 1]!.replace(/\r$/, "");
      if (next.trim() === "" || HEADING.test(next) || FENCE.test(next) || ITEM.test(next)) break;
      if (kind === "table" && !TABLE.test(next)) break;
      if (kind === "paragraph" && (TABLE.test(next) || QUOTE.test(next))) break;
      j++;
    }
    push(kind, i, j);
    i = j + 1;
  }
  return out;
}

/** The block a position belongs to: the one that holds it, else the last one that starts before it. */
export function blockIndex(blocks: readonly Block[], pos: number): number {
  let lo = 0;
  let hi = blocks.length - 1;
  let at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid]!.from <= pos) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at;
}

const KIND_WORDS: Record<BlockKind, string> = { front: "Front matter", heading: "heading", item: "item", paragraph: "paragraph", table: "table", code: "code block", quote: "quote" };

/** "Requirements · item 2": what a stack of changes is titled with. */
export function blockName(b: Block): string {
  if (b.kind === "front") return KIND_WORDS.front;
  if (b.kind === "heading") return `${b.heading || "Untitled"} · heading`;
  const what = `${KIND_WORDS[b.kind]} ${b.ordinal}`;
  return b.heading ? `${b.heading} · ${what}` : what.charAt(0).toUpperCase() + what.slice(1);
}

const TRAILING = /(?:\r?\n[ \t]*(?:(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)[ \t]+)*|[ \t]+)$/;

/**
 * Where the range [from, to) of changed text ends in words: line breaks, and the signs that open the
 * next block, belong to what follows. A tag or a proposal put here stays with its own text.
 */
export function endOfWords(text: string, from: number, to: number): number {
  let end = to;
  for (;;) {
    const m = TRAILING.exec(text.slice(from, end));
    if (!m || !m[0]) return end;
    end -= m[0].length;
  }
}

/** 1-based line of an offset. */
export function lineOf(text: string, pos: number): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < pos; i = text.indexOf("\n", i + 1)) n++;
  return n;
}
