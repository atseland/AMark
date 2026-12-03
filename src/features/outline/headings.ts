import { parseMarkdown, splitFrontMatter } from "../editor/fidelity";
import { Slugger } from "./slug";
import { indexChunks } from "../../lib/mdChunks";

export interface Heading {
  level: number;
  text: string;
  /** 1-based line in the full document (front matter included). */
  line: number;
  /** The `#anchor` that links to this heading (GitHub style, see slug.ts). */
  slug: string;
}

/** Headings (ATX and setext, also inside quotes and lists) in document order. Large documents are parsed per chunk (lib/mdChunks), cached. */
export function extractHeadings(md: string): Heading[] {
  const { front, body } = splitFrontMatter(md);
  // Front matter is not Markdown (its `---` would make a setext heading): blanked, lines kept.
  const text = front === "" ? md : front.replace(/[^\n]/g, " ") + body;
  const out: Heading[] = [];
  const slugger = new Slugger();
  for (const { chunk, index } of indexChunks(text, parseMarkdown)) {
    for (const h of index.headings) {
      // Every heading takes a slug (that is what numbers the repeats), shown or not.
      const slug = slugger.slug(h.slugSource);
      if (h.text) out.push({ level: h.level, text: h.text, line: h.line + chunk.line, slug });
    }
  }
  return out;
}

export interface OutlineNode {
  heading: Heading;
  /** Index in the flat list. */
  index: number;
  children: OutlineNode[];
}

/** Nests a flat list by level, showing at most `depth` levels (relative to the shallowest heading present). */
export function buildTree(headings: Heading[], depth: number): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  headings.forEach((heading, index) => {
    if (heading.level > depth) return;
    const node: OutlineNode = { heading, index, children: [] };
    while (stack.length && stack[stack.length - 1]!.heading.level >= heading.level) stack.pop();
    (stack.length ? stack[stack.length - 1]!.children : roots).push(node);
    stack.push(node);
  });
  return roots;
}

/** Index of the last heading that starts at or before `line` (-1 before the first). */
export function headingAtLine(headings: Heading[], line: number): number {
  let at = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i]!.line <= line) at = i;
    else break;
  }
  return at;
}
