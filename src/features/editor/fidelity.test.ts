// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor, defaultValueCtx, editorViewCtx, remarkStringifyOptionsCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { getMarkdown } from "@milkdown/kit/utils";
import { applyStyle, detectStyle, mergeEdit, splitFrontMatter } from "./fidelity";

/** An editor wired like FormattedEditor: style detected from the text, front matter split off. */
async function open(text: string) {
  const { front, body } = splitFrontMatter(text);
  let opts: Record<string, unknown> = {};
  const editor = Editor.make()
    .config((ctx) => {
      ctx.set(defaultValueCtx, body);
      ctx.update(remarkStringifyOptionsCtx, (o) => ({ ...o }));
      opts = ctx.get(remarkStringifyOptionsCtx) as Record<string, unknown>;
      applyStyle(opts, detectStyle(body));
    })
    .use(commonmark)
    .use(gfm);
  await editor.create();
  const known = editor.action(getMarkdown());
  return { editor, front, body, known, opts };
}

/** Insert `add` right after the first occurrence of `needle` in a text node; returns the merged document. */
async function editAfter(text: string, needle: string, add: string): Promise<string> {
  const o = await open(text);
  o.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    let at = -1;
    view.state.doc.descendants((node, pos) => {
      if (at >= 0) return false;
      if (node.isText && node.text) {
        const i = node.text.indexOf(needle);
        if (i >= 0) at = pos + i + needle.length;
      }
      return true;
    });
    if (at < 0) throw new Error(`needle not found: ${needle}`);
    view.dispatch(view.state.tr.insertText(add, at));
  });
  const next = o.editor.action(getMarkdown());
  return o.front + mergeEdit(o.body, o.known, next);
}

function changedLines(a: string, b: string): number[] {
  const x = a.split("\n");
  const y = b.split("\n");
  const out: number[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) out.push(i);
  return out;
}

const CORPUS = `---
title: Tricky
tags: [a, b]
---

Setext One
==========

Setext Two
----------

Some *emphasis* and __strong__ text with a hard break  
second line, and a backslash break\\
third line.

* star bullet one
* star bullet two
    * nested four-space item
    * another nested

***

1. one
1. also one
1. still one

- [ ] open task
- [x] done task

| Name | Value |
|------|-------|
| a    | 1     |
| b    | 2     |

~~~js
const x = 1;
~~~

Lead <!--amark: {"author":"Ann","time":"2026-01-01T00:00:00Z"}@@Check this\\nline two-->commented<!--amark-end--> text target here.

<!--amark-reply: {"author":"Bob","time":"2026-01-02T00:00:00Z"}@@Agreed-->

Footnote ref[^1] here.

[^1]: The note.

> quote line

Last paragraph.
`;

describe("detectStyle", () => {
  it("reads the document's habits", () => {
    const s = detectStyle(splitFrontMatter(CORPUS).body);
    expect(s).toMatchObject({ emphasis: "*", strong: "_", bullet: "*", fence: "~", rule: "*", setext: true, incrementListMarker: false });
  });
  it("detects two-space hard breaks", () => {
    expect(detectStyle("a  \nb\n").hardBreak).toBe("spaces");
    expect(detectStyle("a\\\nb\n").hardBreak).toBe("backslash");
  });
});

describe("splitFrontMatter", () => {
  it("splits and joins losslessly", () => {
    const { front, body } = splitFrontMatter(CORPUS);
    expect(front).toBe("---\ntitle: Tricky\ntags: [a, b]\n---\n");
    expect(front + body).toBe(CORPUS);
    expect(splitFrontMatter("no front\n").front).toBe("");
    expect(splitFrontMatter("---\nnot closed\n").front).toBe("");
  });
  it("handles a leading byte order mark (kept verbatim in `front`)", () => {
    const withFm = "\uFEFF---\ntitle: x\n---\n# Hi\n";
    const a = splitFrontMatter(withFm);
    expect(a.front).toBe("\uFEFF---\ntitle: x\n---\n");
    expect(a.body).toBe("# Hi\n");
    const b = splitFrontMatter("\uFEFF# Hi\n");
    expect(b).toEqual({ front: "\uFEFF", body: "# Hi\n" });
    expect(b.front + b.body).toBe("\uFEFF# Hi\n");
  });
});

describe("Formatted-view edits do not rewrite untouched text", () => {
  it("a trivial edit in a paragraph changes exactly that line", async () => {
    const out = await editAfter(CORPUS, "text target", "ed");
    const lines = changedLines(CORPUS, out);
    expect(lines).toHaveLength(1);
    expect(out.split("\n")[lines[0]!]).toContain("targeted here.");
    // Everything else is byte identical, including comment markers and the hard breaks.
    expect(out).toContain("text with a hard break  \nsecond line, and a backslash break\\\nthird line.");
    expect(out).toContain('Lead <!--amark: {"author":"Ann","time":"2026-01-01T00:00:00Z"}@@Check this\\nline two-->commented<!--amark-end-->');
    expect(out).toContain("Setext One\n==========");
    expect(out).toContain("* star bullet one\n* star bullet two\n    * nested four-space item");
    expect(out).toContain("~~~js\nconst x = 1;\n~~~");
  });

  it("an edit in a table cell changes one line", async () => {
    const out = await editAfter(CORPUS, "Some ", "more ");
    expect(changedLines(CORPUS, out)).toHaveLength(1);
    const out2 = await editAfter(CORPUS, "done", "!");
    expect(changedLines(CORPUS, out2)).toHaveLength(1);
  });

  it("an edit inside a list item and a heading changes one line", async () => {
    const a = await editAfter(CORPUS, "star bullet two", "!");
    expect(changedLines(CORPUS, a)).toHaveLength(1);
    expect(a).toContain("* star bullet two!");
    const b = await editAfter(CORPUS, "Setext Two", "s");
    expect(b).toContain("Setext Twos");
    expect(b.split("\n").length).toBe(CORPUS.split("\n").length);
  });

  it("an edit in the last block and the footnote keeps the front matter", async () => {
    const a = await editAfter(CORPUS, "Last paragraph", "!");
    expect(changedLines(CORPUS, a)).toHaveLength(1);
    expect(a.startsWith("---\ntitle: Tricky\ntags: [a, b]\n---\n")).toBe(true);
  });

  it("keeps CRLF line endings", async () => {
    const crlf = "# Title\r\n\r\nFirst para.\r\n\r\nSecond para.\r\n";
    const out = await editAfter(crlf, "First", "!");
    expect(out).toBe("# Title\r\n\r\nFirst! para.\r\n\r\nSecond para.\r\n");
  });

  it("new and changed blocks use the document's style", async () => {
    const md = "Intro *a*\n\n* one\n* two\n\n~~~\ncode\n~~~\n";
    const out = await editAfter(md, "Intro ", "x");
    expect(out).toBe("Intro x*a*\n\n* one\n* two\n\n~~~\ncode\n~~~\n");
  });

  it("a document that is not edited is returned unchanged", () => {
    expect(mergeEdit(CORPUS, "same", "same")).toBe(CORPUS);
  });
});

describe("mergeEdit block operations", () => {
  const orig = "# A\n\n* x\n* y\n\nPara one.\n\nPara two.\n";
  it("inserts a block after its predecessor", () => {
    const k = "# A\n\n* x\n* y\n\nPara one.\n\nPara two.\n";
    const n = "# A\n\n* x\n* y\n\nPara one.\n\nNew block.\n\nPara two.\n";
    expect(mergeEdit(orig, k, n)).toBe("# A\n\n* x\n* y\n\nPara one.\n\nNew block.\n\nPara two.\n");
  });
  it("deletes a block with its gap", () => {
    const k = "# A\n\n- x\n- y\n\nPara one.\n\nPara two.\n";
    const n = "# A\n\nPara one.\n\nPara two.\n";
    expect(mergeEdit(orig, k, n)).toBe("# A\n\nPara one.\n\nPara two.\n");
    const n2 = "# A\n\n- x\n- y\n\nPara one.\n";
    expect(mergeEdit(orig, k, n2)).toBe("# A\n\n* x\n* y\n\nPara one.\n");
  });
  it("inserts at the very start", () => {
    const k = "# A\n\n- x\n- y\n\nPara one.\n\nPara two.\n";
    expect(mergeEdit(orig, k, "Intro.\n\n" + k)).toBe("Intro.\n\n" + orig);
  });
});

describe("author's edge whitespace (character references) survives an edit of that line", () => {
  it("reviewer case: `# &#32;Title` edited stays `# &#32;Titles`", () => {
    expect(mergeEdit("# &#32;Title\n\nbody\n", "# Title\n\nbody\n", "# Titles\n\nbody\n")).toBe("# &#32;Titles\n\nbody\n");
  });
  it("other spellings, list items and trailing references", () => {
    expect(mergeEdit("# &#x20;Title\n", "# Title\n", "# Titles\n")).toBe("# &#x20;Titles\n");
    expect(mergeEdit("- &nbsp;item\n", "- item\n", "- items\n")).toBe("- &nbsp;items\n");
    expect(mergeEdit("para text&#32;\n", "para text\n", "para texts\n")).toBe("para texts&#32;\n");
  });
  it("a line without such a reference gains none, and a stray space is still not written", () => {
    expect(mergeEdit("# Title\n", "# Title\n", "# Titles\n")).toBe("# Titles\n");
    expect(mergeEdit("# Title\n", "# Title\n", "#  Titles\n")).toBe("#  Titles\n");
  });
});
