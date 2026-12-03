// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Editor, defaultValueCtx, editorViewCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { useDocuments } from "../../stores/documents";
import { computeChanges } from "./changes";
import { lanesInit } from "./lanes";
import { reviewFormattedPlugin, reviewKey } from "./formattedPlugin";
import { commentsFormattedPlugin } from "../comments/formattedPlugin";
import { protectMarkers } from "../comments/protect";
import { useReview } from "./store";
import { addCommentRaw } from "../comments/markers";

vi.mock("../../lib/ipc", () => ({ ipc: {}, reviewIpc: {}, errorMessage: String }));

describe("review decorations in the Formatted view", () => {
  it("marks insertions and shows deletions where the text is", async () => {
    const baseline = "# Plan\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph with **bold** text.\n";
    let current = baseline.replace("quick brown", "slow red").replace("with **bold** text", "with **bold** words here");
    current = addCommentRaw(current, current.indexOf("lazy"), current.indexOf("lazy") + 4, { author: "A", time: "t", body: "c" }).text;
    const { changes } = computeChanges({ baseline, current, granularity: "word", originOf: () => "incoming" });
    expect(changes.length).toBeGreaterThan(1);
    useDocuments.setState({
      docs: [{ id: "d1", kind: "file", path: "/x/a.md", text: current, savedText: current, view: "formatted", status: "ready", saveError: null }],
      activeId: "d1",
    });
    useReview.setState({
      byDoc: { d1: { docId: "d1", path: "/x/a.md", baseline, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(current.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
    });
    const root = document.createElement("div");
    document.body.appendChild(root);
    const ed = Editor.make()
      .config((ctx) => ctx.set(defaultValueCtx, protectMarkers(current)))
      .use(commonmark)
      .use(gfm)
      .use(commentsFormattedPlugin("d1"))
      .use(reviewFormattedPlugin("d1"));
    await ed.create();
    const view = ed.action((ctx) => ctx.get(editorViewCtx));
    await Promise.resolve();
    await Promise.resolve();
    const dom = view.dom as HTMLElement;
    expect(dom.querySelectorAll(".am-marker").length).toBe(2);
    expect(dom.querySelectorAll(".am-anchor").length).toBe(1);
    const ins = [...dom.querySelectorAll(".am-ins")].map((e) => e.textContent);
    const del = [...dom.querySelectorAll(".am-del")].map((e) => e.textContent);
    expect(ins.join("|")).toContain("slow red");
    expect(ins.join("|")).toContain("words here");
    expect(del.join("|")).toContain("quick brown");
    expect(reviewKey.getState(view.state)).toBeTruthy();
  });

  // Regression: a pending deletion after a comment marker and a table was drawn inside the table header.
  const MK = '<!--amark: {"author":"A","time":"t"}@@hi-->anchor<!--amark-end-->';
  const TABLE = "| Notes | B |\n|---|---|\n| x | y |";
  const where: Record<string, (m: string) => string> = {
    paragraph: (m) => `Intro ${m} here. First sentence. Second sentence.`,
    heading: (m) => `# Title ${m}\n\nFirst sentence. Second sentence.`,
    list: (m) => `- item ${m}\n- other\n\nFirst sentence. Second sentence.`,
    cell: (m) => `Intro. First sentence. Second sentence.\n\n| Notes | ${m} |\n|---|---|\n| x | y |`,
    link: (m) => `See [the ${m} page](http://example.com/a/very/long/link/target/that/goes/on) &amp; &copy; more. First sentence. Second sentence.`,
    entity: (m) => `Fish &amp; chips &copy; ${m} &mdash; ok. First sentence. Second sentence.`,
  };

  async function mount(baseline: string, current: string) {
    const { changes } = computeChanges({ baseline, current, granularity: "sentence", originOf: () => "incoming" });
    useDocuments.setState({
      docs: [{ id: "d1", kind: "file", path: "/x/a.md", text: current, savedText: current, view: "formatted", status: "ready", saveError: null }],
      activeId: "d1",
    });
    useReview.setState({
      byDoc: { d1: { docId: "d1", path: "/x/a.md", baseline, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(current.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
    });
    const ed = Editor.make()
      .config((ctx) => ctx.set(defaultValueCtx, protectMarkers(current)))
      .use(commonmark)
      .use(gfm)
      .use(commentsFormattedPlugin("d1"))
      .use(reviewFormattedPlugin("d1"));
    await ed.create();
    const view = ed.action((ctx) => ctx.get(editorViewCtx));
    await Promise.resolve();
    await Promise.resolve();
    return view.dom as HTMLElement;
  }
  const blockOf = (e: Element) => e.closest("td,th,p,li,h1,h2")?.textContent ?? "";

  for (const [name, make] of Object.entries(where)) {
    it(`keeps review decorations out of the table after a marker (${name})`, async () => {
      const mid = name === "cell" ? "" : `\n\n${TABLE}`;
      const tail = "\n\nTail one. Tail two.";
      const baseline = make(MK) + mid + tail;
      // end of the paragraph before the table, and the last sentence after it
      const current = baseline.replace(" Second sentence.", "").replace(" Tail two.", " Tail two. Tail three.");
      const dom = await mount(baseline, current);
      const dels = [...dom.querySelectorAll(".am-del")];
      const ins = [...dom.querySelectorAll(".am-ins")];
      expect(dels.map((d) => d.textContent)).toEqual([" Second sentence."]);
      const host = blockOf(dels[0]!);
      expect(host).toContain("First sentence.");
      expect(dels[0]!.closest("td,th")).toBeNull();
      expect(ins.map((i) => i.textContent).join("")).toContain("Tail three.");
      expect(ins.every((i) => blockOf(i).startsWith("Tail one."))).toBe(true);
    });
  }

  // A footnote added behind the last paragraph: the diff reads "the final line break was replaced by
  // the reference, a blank line and the definition". Nothing was removed, so nothing is shown struck.
  it("draws no deletion for line breaks that the new text keeps", async () => {
    const baseline = "# Notes\n\nSupport is quick.\n";
    const current = "# Notes\n\nSupport is quick.[^a]\n\n[^a]: A note.\n";
    expect(computeChanges({ baseline, current }).changes.map((c) => [c.kind, c.oldText])).toEqual([["replace", "\n"]]);
    const dom = await mount(baseline, current);
    expect(dom.querySelectorAll(".am-del")).toHaveLength(0);
    expect(dom.querySelectorAll(".am-ins").length).toBeGreaterThan(0);
  });

  // M7 (reported by U1): the break between two cells took the row's line end, the next cell's "10"
  // was found far below (in the code block), and the quote's words with it.
  it("marks an insertion in a quote after a table where it is", async () => {
    const table = "| Plan | Price | Seats |\n| --- | --- | --- |\n| Solo | 0 | 1 |\n| Team | 10 | 5 |";
    const code = "```python\nbase = 10  # per five seats\nprint(base) if base > 1 else 0\n```";
    const baseline = `# Notes\n\n${table}\n\n> Plain text outlives every editor.\n\n${code}\n`;
    const current = baseline.replace("every editor.", "every editor and every format war.");
    const dom = await mount(baseline, current);
    const ins = [...dom.querySelectorAll(".am-ins")];
    expect(ins.map((i) => i.textContent).join("")).toBe(" and every format war");
    expect(ins.every((i) => i.closest("blockquote"))).toBe(true);
  });

  it("still shows a line break that was removed", async () => {
    const dom = await mount("The first one.\n\nAnd the second.\n", "The first one. Joined: And the second.\n");
    expect([...dom.querySelectorAll(".am-del")].map((d) => d.textContent).join("")).toContain("⏎");
  });

  it("places a deletion that follows a marker inside the same sentence run", async () => {
    const baseline = `Alpha ${MK} beta gamma. Delta epsilon.\n\n${TABLE}\n\nOmega.`;
    const current = baseline.replace(" Delta epsilon.", "");
    const dom = await mount(baseline, current);
    const del = dom.querySelector(".am-del")!;
    expect(blockOf(del)).toContain("beta gamma.");
    expect(del.closest("td,th")).toBeNull();
  });
});
