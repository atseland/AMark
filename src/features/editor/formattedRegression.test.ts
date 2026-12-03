// @vitest-environment jsdom
/**
 * Regression corpus for the Formatted view, run through the real FormattedEditor component
 * (Crepe + comment / review / find plugins + fidelity sync) in jsdom:
 *  - open and do nothing: nothing is ever reported (so autosave never writes);
 *  - a trivial edit in one paragraph changes that line and nothing else;
 *  - no character reference (`&#x20;`) is written for edge whitespace.
 *
 * Background: M4b saw `# Title` rewritten as `# &#x20;Title` after autosave. The cause turned out to be
 * a real space keystroke delivered to the focused window by another process while the editor held the
 * caret at the start of the heading; the serialiser then (correctly, but uselessly) wrote the space as
 * a character reference. The serialiser now leaves edge whitespace out (markdownOptions.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { openFormatted, posAfter, typeAfter, type Harness } from "./formattedHarness";

const M = '<!--amark: {"author":"A","time":"t"}@@note-->';
const E = "<!--amark-end-->";

interface Doc {
  name: string;
  text: string;
  /** Text (inside a paragraph / heading / item) to type "!" after. */
  edit: string;
}

const CORPUS: Doc[] = [
  { name: "heading first", text: "# Title\n\nFirst paragraph.\n\nSecond.\n", edit: "First" },
  { name: "heading only", text: "# Title\n", edit: "Title" },
  { name: "h2 first, trailing blank lines", text: "## Sub\n\nBody text here.\n\n\n", edit: "Body" },
  { name: "front matter", text: "---\ntitle: T\ntags: [a]\n---\n\n# Title\n\nBody.\n", edit: "Body" },
  { name: "setext", text: "Title\n=====\n\nBody.\n\nOther\n-----\n", edit: "Body" },
  { name: "lists", text: "* one\n* two\n    * nested\n\n1. a\n2. b\n\n- [ ] todo\n- [x] done\n", edit: "two" },
  { name: "table", text: "| a | b |\n| - | - |\n| c | d |\n\nafter table\n", edit: "after" },
  { name: "quote and code", text: "> quoted *text*\n\n```js\nlet x = 1;\n```\n\n~~~\ntilde\n~~~\n\ntail\n", edit: "tail" },
  { name: "emphasis styles", text: "Some *em* and __strong__ and `code` text.\n\nplain\n", edit: "plain" },
  { name: "hard breaks", text: "line one  \nline two\\\nline three\n\nnext\n", edit: "next" },
  { name: "comment markers", text: `# Title\n\n${M}Start **bold**${E} tail\n\n- ${M}item${E}\n\nplain\n`, edit: "plain" },
  { name: "comment markers beside a citation comment", text: `# Title\n\n${M}Start **bold**${E} tail\n\n<!-- amark-cite {"source":"src_0123456789abcdef"} -->\n\nplain\n`, edit: "plain" },
  { name: "html and entities", text: "<div>raw</div>\n\nA &amp; B &copy; C\n\ntext\n", edit: "text" },
  { name: "CRLF", text: "# Title\r\n\r\nFirst.\r\n\r\nSecond.\r\n", edit: "Second" },
  { name: "no final newline", text: "# Title\n\nlast line", edit: "last" },
  { name: "links and images", text: "# T\n\n[link](https://example.com \"t\") and ![alt text](pic.png)\n\nlast\n", edit: "last" },
  { name: "footnote", text: "Text[^1].\n\n[^1]: The note.\n\nmore\n", edit: "more" },
  { name: "inline and display maths", text: "# Math\n\nInline $x^2$ here, and a price of $5 and $10.\n\n$$\n\\int_0^1 x\\,dx\n\n+ y\n$$\n\ntail\n", edit: "tail" },
  { name: "mermaid fence", text: "# Diagram\n\n```mermaid\ngraph TD\n  A-->B\n```\n\ntail\n", edit: "tail" },
  { name: "images", text: "![alt text](pic.png \"caption\")\n\nA line with ![inline](My%20Doc.assets/a%20b.png) image.\n\ntail\n", edit: "tail" },
  { name: "leading entity in the file", text: "# &#x20;Kept\n\nbody\n", edit: "body" },
];

let open: Harness | null = null;
afterEach(async () => {
  await open?.unmount();
  open = null;
});

function differingLines(a: string, b: string): number[] {
  const x = a.split(/\r?\n/);
  const y = b.split(/\r?\n/);
  const out: number[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) out.push(i);
  return out;
}

describe("Formatted view regression corpus", () => {
  for (const doc of CORPUS) {
    it(`${doc.name}: open without editing reports nothing`, async () => {
      open = await openFormatted(doc.text);
      open.flush();
      await new Promise((r) => setTimeout(r, 450)); // past the editor's debounced listener
      expect(open.reported).toEqual([]);
    });

    it(`${doc.name}: one typed character changes exactly one line`, async () => {
      open = await openFormatted(doc.text, { settle: 100 });
      typeAfter(open.view, doc.edit, "!");
      open.flush();
      const out = open.text();
      expect(out).not.toBe(doc.text);
      const lines = differingLines(doc.text, out);
      expect(lines).toHaveLength(1);
      expect(out.split(/\r?\n/)[lines[0]!]).toContain(`${doc.edit}!`);
      expect(out.split(/\r?\n/).length).toBe(doc.text.split(/\r?\n/).length);
      if (!doc.text.includes("&#x")) expect(out).not.toContain("&#x");
    });
  }
});

describe("edge whitespace never becomes a character reference", () => {
  const cases: [string, string, string, boolean][] = [
    ["heading start", "# Title\n\nbody\n", "Title", true],
    ["heading end", "# Title\n\nbody\n", "Title", false],
    ["paragraph start", "# Title\n\nbody text\n", "body", true],
    ["paragraph end", "# Title\n\nbody text\n", "text", false],
    ["list item start", "- item one\n- two\n", "item", true],
    ["ordered item start", "1. item one\n2. two\n", "item", true],
    ["list item end", "- item one\n- two\n", "one", false],
    ["table cell start", "| a | b |\n| - | - |\n| c | d |\n", "c", true],
    ["table cell end", "| a | b |\n| - | - |\n| c | d |\n", "c", false],
    ["quote start", "> quote\n", "quote", true],
    ["h3 start with two spaces", "### Sub\n\nx\n", "Sub", true],
  ];
  for (const [name, doc, needle, atStart] of cases) {
    it(name, async () => {
      open = await openFormatted(doc, { settle: 50 });
      const at = posAfter(open.view, needle);
      open.view.dispatch(open.view.state.tr.insertText("  ", atStart ? at - needle.length : at));
      open.flush();
      // Nothing to write: the stray blanks are not part of the Markdown.
      expect(open.reported.filter((t) => t.includes("&#x"))).toEqual([]);
      expect(open.text()).not.toContain("&#x");
      expect(open.text().replace(/\| +/g, "| ")).toBe(doc.replace(/\| +/g, "| "));
    });
  }

  it("a space typed in front of the first heading is not written (the M4b symptom)", async () => {
    open = await openFormatted("# Title\n\nFirst paragraph.\n");
    open.view.dispatch(open.view.state.tr.insertText(" ", 1));
    open.flush();
    expect(open.text()).toBe("# Title\n\nFirst paragraph.\n");
  });

  it("an authored `&#32;` at the start of a heading is kept when that heading is edited", async () => {
    open = await openFormatted("# &#32;Title\n\nbody\n", { settle: 100 });
    typeAfter(open.view, "Title", "s");
    open.flush();
    expect(open.text()).toBe("# &#32;Titles\n\nbody\n");
  });

  it("whitespace inside a block is kept", async () => {
    open = await openFormatted("# Title\n\nbody text\n", { settle: 50 });
    typeAfter(open.view, "body", " more");
    open.flush();
    expect(open.text()).toBe("# Title\n\nbody more text\n");
  });
});

describe("maths and diagrams keep their source", () => {
  const doc = "# D\n\n```mermaid\ngraph TD\n  A-->B\n  B-->C\n```\n\n$$\nE = mc^2\n$$\n\nInline $a_1$ and $$b$$ done.\n\ntail\n";
  it("an edit inside a mermaid fence changes only that line", async () => {
    open = await openFormatted(doc, { settle: 100 });
    typeAfter(open.view, "A-->B", "x");
    open.flush();
    expect(open.text()).toBe(doc.replace("A-->B", "A-->Bx"));
  });
  it("an edit inside a display formula changes only that line", async () => {
    open = await openFormatted(doc, { settle: 100 });
    typeAfter(open.view, "E = mc", "+");
    open.flush();
    expect(open.text()).toBe(doc.replace("E = mc^2", "E = mc+^2"));
  });
  it("an edit in another paragraph keeps `$a_1$` and `$$b$$` as written", async () => {
    open = await openFormatted(doc, { settle: 100 });
    typeAfter(open.view, "tail", "!");
    open.flush();
    expect(open.text()).toBe(doc.replace("tail", "tail!"));
  });
});

describe("formulas and diagrams that come with a document show their rendering only", () => {
  it("hides the source of a loaded display formula until it is clicked", async () => {
    open = await openFormatted("# D\n\n$$\nE = mc^2\n$$\n\ntail\n", { settle: 150 });
    expect(open.view.dom.querySelector(".katex")).not.toBeNull();
    expect(open.view.dom.querySelector(".milkdown-code-block .codemirror-host.hidden")).not.toBeNull();
    const toggle = open.view.dom.querySelector<HTMLElement>(".preview-toggle-button")!;
    toggle.click();
    await new Promise((r) => setTimeout(r, 50));
    expect(open.view.dom.querySelector(".milkdown-code-block .codemirror-host.hidden")).toBeNull();
  });
});
