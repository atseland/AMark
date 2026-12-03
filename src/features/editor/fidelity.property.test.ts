// @vitest-environment jsdom
/**
 * Property tests (seeded, deterministic) for the fidelity layer: random Markdown documents built
 * from many block kinds, opened in the real Formatted editor. Opening never reports a change, and
 * one typed character changes exactly one line; `mergeEdit` keeps untouched blocks byte for byte.
 */
import { afterEach, describe, expect, it } from "vitest";
import { forSeeds, rng, type Rng } from "../../lib/testRandom";
import { mergeEdit } from "./fidelity";
import { openFormatted, typeAfter, type Harness } from "./formattedHarness";

const WORDS = ["alpha", "beta", "gamma", "æøå", "naïve", "data", "x", "42", "über", "日本"];
const w = (r: Rng) => r.pick(WORDS);
const words = (r: Rng, n: number) => Array.from({ length: n }, () => w(r)).join(" ");
const M = '<!--amark: {"author":"A","time":"t"}@@note-->';
const E = "<!--amark-end-->";

/** One Markdown block; `mark` is a unique word placed in an editable spot (or null). */
function block(r: Rng, mark: string, kind = r.int(0, 11)): { text: string; editable: boolean; kind: number } {
  return { ...blockOf(r, mark, kind), kind };
}

function blockOf(r: Rng, mark: string, kind: number): { text: string; editable: boolean } {
  switch (kind) {
    case 0:
      return { text: `${"#".repeat(r.int(1, 3))} ${mark} ${words(r, 2)}`, editable: true };
    case 1:
      return { text: `${mark} ${words(r, r.int(2, 8))}.`, editable: true };
    case 2:
      return { text: `* ${mark} ${words(r, 2)}\n* ${words(r, 3)}`, editable: true };
    case 3:
      return { text: `1. ${mark} ${words(r, 2)}\n2. ${words(r, 2)}`, editable: true };
    case 4:
      return { text: `> ${mark} ${words(r, 3)}`, editable: true };
    case 5:
      return { text: "```\n" + words(r, 3) + "\n```", editable: false };
    case 6:
      return { text: `| a | b |\n| - | - |\n| ${mark} | ${w(r)} |`, editable: true };
    case 7:
      return { text: `${mark} *${w(r)}* and **${w(r)}** and \`${w(r)}\` end`, editable: true };
    case 8:
      return { text: `${M}${mark} ${words(r, 2)}${E} ${words(r, 2)}`, editable: true };
    case 9:
      return { text: `- [ ] ${mark} ${w(r)}\n- [x] ${w(r)}`, editable: true };
    case 10:
      return { text: `${mark} [link](https://example.com) ${w(r)}`, editable: true };
    default:
      return { text: `${mark} ${words(r, 2)}  \n${words(r, 2)}`, editable: true };
  }
}

function randomDoc(r: Rng): { text: string; marks: string[] } {
  const parts: string[] = [];
  const marks: string[] = [];
  let prev = -1;
  for (let i = 0, n = r.int(2, 6); i < n; i++) {
    const mark = `mk${i}q`;
    let b = block(r, mark);
    // Two lists of the same kind separated by a blank line are one loose list in CommonMark; an
    // edit then re-serialises (renumbers, loosens) the whole list. Known limit, see STATUS.
    while ([2, 3, 9].includes(b.kind) && b.kind === prev) b = block(r, mark);
    prev = b.kind;
    parts.push(b.text);
    if (b.editable) marks.push(mark);
  }
  if (!marks.length) {
    parts.push("mkzq plain end.");
    marks.push("mkzq");
  }
  const eol = r.bool(0.15) ? "\r\n" : "\n";
  return { text: (parts.join("\n\n") + (r.bool(0.8) ? "\n" : "")).replace(/\n/g, eol), marks };
}

function differingLines(a: string, b: string): number[] {
  const x = a.split(/\r?\n/);
  const y = b.split(/\r?\n/);
  const out: number[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) out.push(i);
  return out;
}

describe("mergeEdit (property)", () => {
  it("no edit returns the original; an edit of one block changes only that block", () => {
    forSeeds(1000, (r) => {
      const { text } = randomDoc(r);
      const lf = text.replace(/\r\n/g, "\n");
      expect(mergeEdit(text, lf, lf)).toBe(text);
      const body = lf.replace(/\n$/, "");
      const blocks = body.split("\n\n");
      const editable = blocks.map((b, i) => (b.startsWith("```") ? -1 : i)).filter((i) => i >= 0);
      if (!editable.length) return;
      const k = r.pick(editable);
      const changed = [...blocks];
      changed[k] = `${changed[k]} added`;
      const next = changed.join("\n\n") + lf.slice(body.length);
      const out = mergeEdit(text, lf, next);
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      expect(out, JSON.stringify({ text, next })).toBe(next.replace(/\n/g, eol));
    });
  });
});

let open: Harness | null = null;
afterEach(async () => {
  await open?.unmount();
  open = null;
});

describe("Formatted editor round trip (property, real editor)", () => {
  // Each seed mounts the real editor twice; keep the count small enough for the suite's budget.
  for (let seed = 1; seed <= 12; seed++) {
    it(`seed ${seed}: opening reports nothing, one typed character changes one line`, async () => {
      const r = rng(seed * 7919);
      const { text, marks } = randomDoc(r);
      open = await openFormatted(text);
      open.flush();
      await new Promise((res) => setTimeout(res, 450));
      expect(open.reported, `seed ${seed}:\n${text}`).toEqual([]);
      await open.unmount();
      open = await openFormatted(text, { settle: 100 });
      const mark = r.pick(marks);
      typeAfter(open.view, mark, "!");
      open.flush();
      const out = open.text();
      const lines = differingLines(text, out);
      expect(lines, `seed ${seed}:\n${text}\n---\n${out}`).toHaveLength(1);
      expect(out.split(/\r?\n/)[lines[0]!]).toContain(`${mark}!`);
    });
  }
});
