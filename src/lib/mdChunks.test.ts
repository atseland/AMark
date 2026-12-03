import { describe, expect, it } from "vitest";
import { parseMarkdown } from "../features/editor/fidelity";
import { CHUNK_FROM, chunks, indexChunks, indexMarkdown } from "./mdChunks";
import { forSeeds, line, type Rng } from "./testRandom";

const FENCES = ["```", "````", "~~~", "$$"];
const PADS = ["", " ", "  ", "   ", "    ", "\t", "     "];

/** A fence-like line: a random run, indentation and trailing text (often not a valid fence). */
function fenceLine(r: Rng): string {
  const run = r.pick(FENCES);
  const tail = r.pick(["", "", " js", " a`b", " $", "  ", "x"]);
  return r.pick(PADS) + (r.bool(0.2) ? run.slice(0, -1) : run) + tail;
}

/** Container prefixes for a few lines: none, a quote, a list item and its continuation. */
function inContainer(r: Rng, lines: string[]): string {
  switch (r.int(0, 4)) {
    case 0:
      return lines.map((l) => (r.bool(0.9) ? "> " + l : l)).join("\n");
    case 1:
      return lines.map((l, k) => (k === 0 ? "- " : r.pick(["  ", "  ", " ", ""])) + l).join("\n");
    case 2:
      return lines.map((l, k) => (k === 0 ? "1. " : r.pick(["   ", "   ", "  ", "    "])) + l).join("\n");
    default:
      return lines.join("\n");
  }
}

/** Fences, math and HTML in odd places: indented, unclosed, in containers that end. */
function trickyBlock(r: Rng, i: number): string {
  switch (r.int(0, 5)) {
    case 0:
      return TRAPS[r.int(0, TRAPS.length - 1)]!.trimEnd();
    case 1: {
      const lines = [fenceLine(r), `# hidden ${i}`, r.bool() ? "" : line(r), fenceLine(r)];
      return inContainer(r, lines);
    }
    case 2:
      return inContainer(r, [fenceLine(r), line(r), "", `## maybe ${i}`, fenceLine(r)]);
    case 3:
      return r.pick(["<div>", "<pre>", "<!--", "<custom-tag>", "<?php", "<![CDATA["]) + "\n" + fenceLine(r) + "\n" + (r.bool() ? "" : r.pick(["</pre>", "-->", "?>", "]]>", "</div>"])) + `\n# after html ${i}`;
    case 4:
      return `Para ${i} ${line(r)}\n${fenceLine(r)}\n# under ${i}\n${r.pick(PADS)}${line(r)}`;
    default:
      return `- a ${i}\n\n${r.pick(PADS)}${fenceLine(r)}\n\n${r.pick(PADS)}# in item ${i}\n\n${fenceLine(r)}`;
  }
}

function block(r: Rng, i: number): string {
  if (r.bool(0.25)) return trickyBlock(r, i);
  switch (r.int(0, 9)) {
    case 0:
      return `## Heading ${i} ${line(r, 3)}`;
    case 1:
      return "```js\n" + line(r) + "\n\n" + line(r) + "\n```";
    case 2:
      return "    indented code " + i + "\n\n    more code";
    case 3:
      return `- item ${i}\n\n  continued \`code ${i}\` here\n\n      indented in item`;
    case 4:
      return `> quote ${i}\n>\n> \`\`\`\n> fenced in quote\n>\n> \`\`\``;
    case 5:
      return `<!--\n\n# commented out heading ${i}\n\n-->`;
    case 6:
      return `Setext ${i}\n-------`;
    case 7:
      return `Para with <!--amark: {"author":"A","time":"t"}@@a \`tick-->marked${i}<!--amark-end--> and \`span ${i}\`.`;
    default:
      return `Plain paragraph ${i}: ${line(r, 12)}`;
  }
}

function bigDoc(r: Rng): string {
  const parts: string[] = [];
  let n = 0;
  while (parts.join("\n\n").length < CHUNK_FROM * 1.3) parts.push(block(r, n++));
  return parts.join("\n\n") + "\n";
}

function chunkedIndex(doc: string) {
  const parts = indexChunks(doc, parseMarkdown);
  return {
    code: parts.flatMap(({ chunk, index }) => index.code.map((c) => ({ ...c, from: c.from + chunk.from, to: c.to + chunk.from }))),
    headings: parts.flatMap(({ chunk, index }) => index.headings.map((h) => ({ ...h, line: h.line + chunk.line }))),
  };
}

function filler(size: number, tag: string): string {
  const parts: string[] = [];
  let n = 0;
  while (parts.join("\n\n").length < size) parts.push(`Paragraph ${tag} ${n++} with some ordinary words in it to fill the document up.`);
  return parts.join("\n\n");
}

/** Sections whose line after a blank line is at the margin: many candidate chunk boundaries. */
function inside(n: number, size: number): string {
  const parts: string[] = [];
  for (let i = 0; parts.join("\n\n").length < size; i++) parts.push(i % 2 ? `# inside code ${n}.${i}` : `plain ${n}.${i} text text text text text text text text text text text text text`);
  return parts.join("\n\n");
}

/** Fence-like lines that CommonMark does not take as fences, or fences a container ends. */
const TRAPS: string[] = [
  // a closing fence indented 4 spaces does not close
  "```\ncode\n    ```\n\n",
  // tab-indented closing fence
  "~~~\ncode\n\t~~~\n\n",
  // an indented "opener" is indented code; the real opener after it opens
  "    ```\n\n```\n",
  // a backtick fence whose info string has a backtick is not a fence (inline code), the next one opens
  "``` a`b\n\n```\n",
  // a shorter or different closing fence does not close
  "````\nx\n```\n~~~~\n\n",
  // a fence in a list item ends with the item; the next fence line opens a new one
  "- item\n\n  ```\n  in item\n\nback at the margin\n\n```\n",
  // a fence in a quote ends when the quote ends
  "> ```\n> quoted\n\n```\n",
  // an HTML block (type 6) holds a fence-like line until the blank line; then a real fence opens
  "<div>\n```\n</div>\n\n```\n",
  // a math block is not closed by a single dollar
  "$$\nx\n$\n\n",
];

describe("chunked parsing of large documents", () => {
  it("a fence that CommonMark keeps open stays open across chunk boundaries (140 KB)", () => {
    const doc = filler(70_000, "a") + "\n\n```\ncode\n    ```\n\n" + inside(0, 70_000) + "\n";
    expect(doc.length).toBeGreaterThan(CHUNK_FROM);
    const whole = indexMarkdown(doc, parseMarkdown);
    expect(whole.headings).toEqual([]);
    const got = chunkedIndex(doc);
    expect(got.headings).toEqual(whole.headings);
    expect(got.code).toEqual(whole.code);
  });

  it("every fence trap gives the same code and headings chunked and whole", () => {
    for (const trap of TRAPS) {
      const doc = filler(40_000, "a") + "\n\n" + trap + inside(1, 60_000) + "\n\n```\n\n" + inside(2, 60_000) + "\n";
      const whole = indexMarkdown(doc, parseMarkdown);
      const got = chunkedIndex(doc);
      expect({ trap, headings: got.headings.length }).toEqual({ trap, headings: whole.headings.length });
      expect(got.headings).toEqual(whole.headings);
      expect(got.code).toEqual(whole.code);
    }
  }, 60_000);

  it("small documents are one chunk", () => {
    expect(chunks("# a\n\nb\n")).toEqual([{ from: 0, to: 7, line: 0 }]);
  });

  it("finds the same code ranges and headings as a whole-document parse", () => {
    const runs = Number(process.env.AMARK_CHUNK_SEEDS ?? 12);
    let total = 0;
    forSeeds(runs, (r) => {
      const doc = bigDoc(r);
      const cs = chunks(doc);
      // An unclosed fence (a trap) keeps the rest of a document in one chunk; most are split.
      total += cs.length;
      expect(cs[0]!.from).toBe(0);
      expect(cs[cs.length - 1]!.to).toBe(doc.length);
      for (let i = 1; i < cs.length; i++) expect(cs[i]!.from).toBe(cs[i - 1]!.to);
      const whole = indexMarkdown(doc, parseMarkdown);
      const parts = indexChunks(doc, parseMarkdown);
      const code = parts.flatMap(({ chunk, index }) => index.code.map((c) => ({ ...c, from: c.from + chunk.from, to: c.to + chunk.from })));
      const heads = parts.flatMap(({ chunk, index }) => index.headings.map((h) => ({ ...h, line: h.line + chunk.line })));
      // A loose list split across chunks becomes several lists: code and headings are unaffected.
      expect(code).toEqual(whole.code);
      expect(heads).toEqual(whole.headings);
    }, Number(process.env.AMARK_CHUNK_SEED_BASE ?? 1));
    expect(total / runs).toBeGreaterThan(3);
  }, Math.max(180_000, Number(process.env.AMARK_CHUNK_SEEDS ?? 0) * 2_000));

  it("an edit moves at most the boundaries next to it", () => {
    forSeeds(3, (r) => {
      const doc = bigDoc(r);
      const at = r.int(0, doc.length);
      const edited = doc.slice(0, at) + "\n\nA new paragraph " + line(r) + "\n\n" + doc.slice(at);
      const keys = (s: string) => new Set(chunks(s).map((c) => s.slice(c.from, c.to)));
      const before = keys(doc);
      const after = [...keys(edited)];
      const changed = after.filter((k) => !before.has(k)).length;
      expect(changed).toBeLessThanOrEqual(3);
    });
  }, 60_000);
});
