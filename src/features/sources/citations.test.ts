// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseMarkdown } from "../editor/fidelity";
import { addedCitations, encodeUrl, escapeInline, formatDefinition, insertCitation, newLabel, parseCitations, scanCitations, unescapeInline, type Place } from "./citations";
import type { Citation } from "./ipc";
import { citationNumbers } from "./store";

const fixtures = JSON.parse(readFileSync("src-tauri/src/sources/fixtures/citations.json", "utf8")) as Array<{ name: string; markdown: string; citations: Citation[] }>;

const SRC = "src_0123456789abcdef";
const CITE = { source_id: SRC, quote: "Version 1.0 shipped in March 2019.", url: "https://example.org/notes", title: "Release notes", accessed: "2026-12-02", label: "amark-3f2a9c1d" };
const DEF = `[^amark-3f2a9c1d]: [Release notes](https://example.org/notes), accessed 2026-12-02: “Version 1.0 shipped in March 2019.” <!-- amark-cite {"source":"${SRC}"} -->`;

function insert(text: string, place: Place, over: Partial<typeof CITE> = {}): string {
  const r = insertCitation(text, { ...CITE, ...over }, place);
  if (!r.ok) throw new Error(r.error);
  return r.text;
}
function refused(text: string, place: Place): string {
  const r = insertCitation(text, CITE, place);
  if (r.ok) throw new Error(`inserted: ${JSON.stringify(r.text)}`);
  return r.error;
}

describe("parsing citations (shared fixture)", () => {
  it.each(fixtures.map((f) => [f.name, f] as const))("%s", (_name, f) => {
    expect(parseCitations(f.markdown)).toEqual(f.citations);
  });
});

describe("scanning", () => {
  it("gives the positions of references and definitions", () => {
    const text = `A.[^amark-3f2a9c1d] B \\[^amark-3f2a9c1d] \`[^amark-3f2a9c1d]\` C.[^amark-3f2a9c1d]\n\n${DEF}\n`;
    const [c] = scanCitations(text);
    expect(c!.refs.map((r) => text.slice(0, r.from).length)).toEqual([2, text.indexOf("C.") + 2]);
    for (const r of c!.refs) expect(text.slice(r.from, r.to)).toBe("[^amark-3f2a9c1d]");
    expect(text.slice(c!.def.from, c!.def.to)).toBe(DEF);
    expect(text.slice(c!.defLabel.from, c!.defLabel.to)).toBe("[^amark-3f2a9c1d]:");
  });

  it("counts only what the Markdown parser reads as a footnote reference", () => {
    const R = "[^amark-3f2a9c1d]";
    const not = [`[a](https://x.test "t ${R}")`, `[a](https://x.test '${R}')`, `![${R}](pic.png)`, `[a](<https://x.test/${R}>)`, `[r]: https://x.test "${R}"`, `<span title="${R}">s</span>`, `$${R}$`, `\\${R}`];
    const text = `${not.join("\n\n")}\n\nReal.${R} In [link text ${R}](https://x.test) and *emphasis${R}*.\n\n| a |\n| - |\n| cell${R} |\n\n> - quoted${R}\n\nCapitals[^AMARK-3F2A9C1D]\n\n${DEF}\n`;
    const [c] = scanCitations(text);
    const at = (s: string) => text.indexOf(s) + s.length;
    expect(c!.refs.map((r) => r.from)).toEqual([at("Real."), at("In [link text "), at("*emphasis"), at("| cell"), at("- quoted"), at("Capitals")]);
    for (const r of c!.refs) expect(text.slice(r.from, r.to).toLowerCase()).toBe(R);
  });

  it("numbers citations by their real references, not by text in a link title", () => {
    const other = DEF.replace("3f2a9c1d", "0000000b");
    const text = `[a](https://x.test "[^amark-0000000b]") First.[^amark-3f2a9c1d] Second.[^amark-0000000b]\n\n${DEF}\n${other}\n`;
    expect([...citationNumbers(scanCitations(text))]).toEqual([["amark-3f2a9c1d", 1], ["amark-0000000b", 2]]);
  });

  const FILLER = Array.from({ length: 4000 }, (_, i) => `Paragraph ${i} with some words in it to make the document large.\n`).join("\n");

  it("finds references of a large document whose definitions are in another chunk", () => {
    const R = "[^amark-3f2a9c1d]";
    // The document starts with indented code: whatever is added to read the chunk must not change that.
    const fence = "```";
    const text = `    code${R}\n\nStart.${R} [a](https://x.test "${R}")\n\n${FILLER}\nMiddle.${R}\n\n${fence}\nfenced${R}\n${fence}\n\n${FILLER}\n${DEF}\n`;
    expect(text.length).toBeGreaterThan(400_000);
    const [c] = scanCitations(text);
    expect(c!.refs.map((r) => r.from)).toEqual([text.indexOf("Start.") + 6, text.indexOf("Middle.") + 7]);
  });

  it("a capital-prefix definition in one chunk owns the label for a definition in another", () => {
    const text = `x[^amark-3f2a9c1d]\n\n[^AMARK-3f2a9c1d]: a note\n\n${FILLER}\n${DEF}\n`;
    expect(scanCitations(text)).toEqual([]);
  });

  it("a definition ends where the next block starts", () => {
    const def = DEF.replace(" <!--", "\n<!--");
    for (const after of ["\n\nPara “x”.", "\n# H “x”", "\n- item “x”", "\n[^1]: other “x”", "\n```\n“x”\n```"]) {
      const text = `X[^amark-3f2a9c1d]\n\n${def.replace("\n<!--", "\n    <!--")}${after}\n`;
      expect(parseCitations(text)[0]?.quote, after).toBe(CITE.quote);
    }
  });

  it("works across chunks of a large document, and only counts text outside code", () => {
    const filler = Array.from({ length: 4000 }, (_, i) => `Paragraph ${i} with some words in it to make the document large.\n`).join("\n");
    const fenced = "```\nfake[^amark-3f2a9c1d]\n\n" + DEF.replace("3f2a9c1d", "deadbeef") + "\n```\n";
    const text = `Start.[^amark-3f2a9c1d]\n\n${filler}\n${fenced}\n${filler}\n${DEF}\n`;
    expect(text.length).toBeGreaterThan(400_000);
    const list = scanCitations(text);
    expect(list.map((c) => c.label)).toEqual(["amark-3f2a9c1d"]);
    expect(list[0]!.refs).toHaveLength(1);
  });

  it("finds what a proposal adds", () => {
    const base = `X[^amark-3f2a9c1d]\n\n${DEF}\n`;
    const next = insert(base, { afterText: "X[^amark-3f2a9c1d]" }, { label: "amark-00000009", quote: "another quoted sentence" });
    expect(addedCitations(base, next)).toEqual([{ source_id: SRC, quote: "another quoted sentence" }]);
    expect(addedCitations(next, base)).toEqual([]);
  });
});

describe("inserting a citation", () => {
  it("gives the insertion as the pieces that change", () => {
    const cases: Array<[string, Place]> = [["One claim.\nMore.\n\n\n", { afterText: "One claim." }], ["last words", { line: 1 }], ["a\r\nlast.  \r\n", { line: 2 }]];
    for (const [doc, place] of cases) {
      const r = insertCitation(doc, CITE, place);
      if (!r.ok) throw new Error(r.error);
      let out = "";
      let at = 0;
      for (const e of r.edits) {
        expect(e.from).toBeGreaterThanOrEqual(at);
        out += doc.slice(at, e.from) + e.insert;
        at = e.to;
      }
      expect(out + doc.slice(at)).toBe(r.text);
    }
  });

  it("writes the plan's example byte for byte", () => {
    expect(insert("The tool was released in 2019.\n", { afterText: "released in 2019." })).toBe(`The tool was released in 2019.[^amark-3f2a9c1d]\n\n${DEF}\n`);
    expect(insert("The tool was released in 2019.", { line: 1 })).toBe(`The tool was released in 2019.[^amark-3f2a9c1d]\n\n${DEF}\n`);
  });

  it("appends the definition at the end, after existing footnote definitions", () => {
    const doc = "# T\n\nOne claim.\n\nUses[^1].\n\n[^1]: Note.\n\n\n\n";
    expect(insert(doc, { afterText: "One claim." })).toBe(`# T\n\nOne claim.[^amark-3f2a9c1d]\n\nUses[^1].\n\n[^1]: Note.\n\n${DEF}\n`);
  });

  it("keeps CRLF and front matter", () => {
    const doc = "---\ntitle: One claim\n---\r\n\r\nOne claim.\r\nSecond line.\r\n";
    expect(insert(doc, { afterText: "One claim.\nSecond" })).toBe(`---\ntitle: One claim\n---\r\n\r\nOne claim.\r\nSecond[^amark-3f2a9c1d] line.\r\n\r\n${DEF}\r\n`);
  });

  it.each([
    ["a list item", "- one\n- two\n", { line: 2 }, "- one\n- two[^amark-3f2a9c1d]\n"],
    ["a closed heading", "## Title ##\n", { line: 1 }, "## Title[^amark-3f2a9c1d] ##\n"],
    ["a table row", "| a | b |\n| - | - |\n| c | d |\n", { line: 3 }, "| a | b |\n| - | - |\n| c | d[^amark-3f2a9c1d] |\n"],
    ["a backslash hard break", "one\\\ntwo\n", { line: 1 }, "one[^amark-3f2a9c1d]\\\ntwo\n"],
    ["trailing spaces", "one  \ntwo\n", { line: 1 }, "one[^amark-3f2a9c1d]  \ntwo\n"],
    ["a block quote", "> quoted claim\n", { line: 1 }, "> quoted claim[^amark-3f2a9c1d]\n"],
    ["after text that ends in a newline", "claim\nmore\n", { afterText: "claim\n" }, "claim[^amark-3f2a9c1d]\nmore\n"],
    ["inside inline code", "run `npm install` now\n", { afterText: "run `npm" }, "run `npm install`[^amark-3f2a9c1d] now\n"],
    ["inside a link", "see [the docs](https://x.test) now\n", { afterText: "see [the" }, "see [the docs](https://x.test)[^amark-3f2a9c1d] now\n"],
    ["in front of a parenthesis", "claim(really)\n", { afterText: "claim" }, "claim[^amark-3f2a9c1d] (really)\n"],
    ["after a bare URL", "see https://x.test/page\n", { line: 1 }, "see https://x.test/page [^amark-3f2a9c1d]\n"],
    ["after a comment inside a line", "claim <!-- note --> end\n", { afterText: "claim <!-- no" }, "claim <!-- note -->[^amark-3f2a9c1d] end\n"],
  ] as Array<[string, string, Place, string]>)("places the reference: %s", (_n, doc, place, want) => {
    const out = insert(doc, place);
    const [first] = out.split(`\n\n${DEF}`);
    expect(first + "\n").toBe(want);
    // The Markdown parser agrees there is a reference and a definition.
    const types = new Set<string>();
    const walk = (n: { type: string; children?: unknown[] }) => {
      types.add(n.type);
      for (const c of n.children ?? []) walk(c as { type: string });
    };
    walk(parseMarkdown(out));
    expect(types).toContain("footnoteReference");
    expect(types).toContain("footnoteDefinition");
  });

  it("refuses places that take no reference", () => {
    expect(refused("a\n\n```\ncode here\n```\n", { afterText: "code here" })).toMatch(/code block/);
    expect(refused("a\n\n```\ncode here\n```\n", { line: 4 })).toMatch(/code block/);
    expect(refused("a\n\n```\ncode here\n```\n", { line: 3 })).toMatch(/opens or closes/);
    expect(refused("a\n\nb\n", { line: 2 })).toMatch(/empty/);
    expect(refused("a\n", { line: 9 })).toMatch(/between 1 and/);
    expect(refused("---\nt: x\n---\n\nbody\n", { line: 2 })).toMatch(/front matter/);
    expect(refused("a\n\n---\n", { line: 3 })).toMatch(/rule|underline/);
    expect(refused("a\n", { afterText: "zzz" })).toMatch(/not found/);
    expect(refused("same same\n", { afterText: "same" })).toMatch(/2 times \(lines 1, 1\)/);
    expect(refused("text\n\n[^1]: only in a note\n", { afterText: "only in a note" })).toMatch(/footnote definition/);
    expect(refused("a claim\n\n```\nunclosed", { afterText: "a claim" })).toMatch(/unclosed/);
    expect(refused("a claim\n\n<!-- unclosed\n", { afterText: "a claim" })).toMatch(/unclosed/);
  });

  it("gives up on a needle that is everywhere instead of parsing around each hit", () => {
    expect(refused("```\n" + "e ".repeat(20_000) + "\n```\n", { afterText: "e" })).toMatch(/more than 40 times/);
    expect(refused("e ".repeat(20_000) + "\n", { afterText: "e" })).toMatch(/more than 20 times/);
  });

  it("does not count the quote inside an existing citation as a place", () => {
    const doc = `Version 1.0 shipped in March 2019.\n\nx[^amark-3f2a9c1d]\n\n${DEF}\n`;
    expect(insert(doc, { afterText: "shipped in March 2019." }, { label: "amark-00000001" })).toContain("March 2019.[^amark-00000001]\n\nx[^amark-3f2a9c1d]");
  });

  it("escapes what the page says, and reads it back unchanged", () => {
    const nasty = "a ] b [ c * d _e_ \\ f\ng `h` <script> &amp; $x$ ~~y~~ “z” \"w\" www.example.com | #";
    const title = "T](http://evil.test) **bold**\nline";
    const out = insert("claim\n", { line: 1 }, { quote: nasty, title, url: "https://x.test/a (1)/b)" });
    const [c] = parseCitations(out);
    expect(c!.quote).toBe(nasty.replace(/\s+/g, " "));
    expect(c!.title).toBe("T](http://evil.test) **bold** line");
    expect(c!.url).toBe("https://x.test/a%20%281%29/b%29");
    expect(out.trimEnd().split("\n")).toHaveLength(3);
    // One link, to the source: nothing in the title or quote made another.
    const links: string[] = [];
    const walk = (n: { type: string; url?: string; children?: unknown[] }) => {
      if (n.type === "link" && !n.url?.startsWith("http://www.")) links.push(n.url ?? "");
      if (n.type === "emphasis" || n.type === "strong" || n.type === "delete" || n.type === "inlineMath") links.push(n.type);
      for (const c2 of n.children ?? []) walk(c2 as { type: string });
    };
    walk(parseMarkdown(out));
    expect(links).toEqual(["https://x.test/a%20%281%29/b%29"]);
  });

  it("page text that looks like AMark's own bookkeeping stays page text", () => {
    const fake = 'see <!-- amark-cite {"source":"src_ffffffffffffffff"} --> and <!-- a note --> here';
    const out = insert("claim\n", { line: 1 }, { quote: fake, title: fake, url: "https://x.test/?a=1&amp;b=2" });
    const [c] = parseCitations(out);
    expect(c).toMatchObject({ source_id: SRC, quote: fake, title: fake, url: "https://x.test/?a=1&amp;b=2" });
  });

  it("stays cheap on hostile footnotes", () => {
    const cite = `<!-- amark-cite {"source":"${SRC}"} -->`;
    for (const filler of ["[", "[a](", "<!-- amark-cite {", "\\", "&"]) parseCitations(`[^amark-00000000]: ${filler.repeat(Math.floor(20_000 / filler.length))} “q” ${cite}\n`);
    expect(parseCitations(`[^amark-00000000]: “${"[".repeat(1000)}x${"](u)".repeat(1000)}” ${cite}\n`)).toHaveLength(1);
    // Past the limit of rule 9.
    expect(parseCitations(`[^amark-00000000]: “${"[".repeat(2000)}x${"](u)".repeat(2000)}” ${cite}\n`)).toEqual([]);
    expect(parseCitations(`[^amark-00000000]: “${"x".repeat(64 * 1024)}” ${cite}\n`)).toEqual([]);
  });

  it("keeps balanced parentheses in a URL", () => {
    expect(encodeUrl("https://en.wikipedia.org/wiki/A_(b)")).toBe("https://en.wikipedia.org/wiki/A_(b)");
    expect(unescapeInline(escapeInline("a_b*c"))).toBe("a_b*c");
    expect(formatDefinition({ ...CITE, title: "", url: "https://x.test" })).toContain("[https://x.test](https://x.test)");
  });

  it("never writes a title the reader would refuse", () => {
    for (const over of [{ title: "[t] ".repeat(5000) }, { title: "", url: `https://x.test/${"a".repeat(20_000)}` }]) {
      const out = insert("claim\n", { line: 1 }, over);
      expect(parseCitations(out)).toHaveLength(1);
      expect(parseCitations(out)[0]!.title.endsWith("…")).toBe(true);
    }
  });

  it("makes labels unique", () => {
    const values = ["3f2a9c1d", "3F2A9C1D", "00000001"];
    expect(newLabel(`[^amark-3f2a9c1d]`, () => values.shift()!)).toBe("amark-00000001");
    expect(newLabel("")).toMatch(/^amark-[0-9a-f]{8}$/);
  });
});
