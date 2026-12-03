// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Editor, defaultValueCtx, editorViewCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { useDocuments } from "../../stores/documents";
import { computeChanges } from "./changes";
import { applyTextChange, lanesInit } from "./lanes";
import { reviewFormattedPlugin, reviewKey } from "./formattedPlugin";
import { commentsFormattedPlugin } from "../comments/formattedPlugin";
import { protectMarkers } from "../comments/protect";
import { useReview } from "./store";
import { addCommentRaw } from "../comments/markers";
import { startSession, useSession } from "./session";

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

  // M9 fixes from phase 6, 2: the reference is a footnote node with no text of its own, so its tag
  // and highlight were placed at the next text there is, in front of the next heading.
  it("puts the tag of a reference behind a final full stop beside the reference", async () => {
    const stop = startSession();
    const baseline = "# Req\n\nThe fox is quick.\n\n## Next\n\nMore.\n";
    const current = "# Req\n\nThe fox is quick.[^a]\n\n## Next\n\nMore.\n\n[^a]: A note.\n";
    const dom = await mount(baseline, current);
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d1: { ...s.byDoc.d1!, rev: 2 } } }));
    useSession.setState((s) => ({ byDoc: { ...s.byDoc, d1: { ...s.byDoc.d1!, open: true } } }));
    await new Promise((r) => setTimeout(r, 30));
    const item = useSession.getState().byDoc.d1!.items.find((i) => i.kind === "change" && i.change.newText === "[^a]")!;
    const first = dom.querySelector(`button[data-tag="${item.tag}"]`)!;
    expect(first).toBeTruthy();
    expect(first.closest("h2")).toBeNull();
    expect(first.closest("p")?.textContent).toContain("The fox is quick.");
    // Right behind the reference, not in front of it.
    const ref = first.closest("p")!.querySelector("sup, [data-type='footnote_reference']");
    if (ref) expect(ref.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    stop();
  });

  // M9 fixes from phase 6, 5: the selected change's box. A deletion and the insertion beside it are
  // one box (an outline drawn outside each overlapped the other and covered a letter), and a comment
  // anchored inside the change does not cut it into several boxes.
  it("draws a selected change as one box, also across a comment", async () => {
    const baseline = "# Plan\n\nThe quick brown fox jumps over it.\n";
    let current = baseline.replace("quick brown", "slow red");
    current = addCommentRaw(current, current.indexOf("red"), current.indexOf("fox") + 3, { author: "A", time: "t", body: "c" }).text;
    const { changes } = computeChanges({ baseline, current, granularity: "word", originOf: () => "agent" });
    expect(changes).toHaveLength(1);
    useDocuments.setState({ docs: [{ id: "d1", kind: "file", path: "/x/a.md", text: current, savedText: current, view: "formatted", status: "ready", saveError: null }], activeId: "d1" });
    useReview.setState({
      byDoc: { d1: { docId: "d1", path: "/x/a.md", baseline, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(current.length), changes, focusedId: changes[0]!.id, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
    });
    const ed = Editor.make()
      .config((ctx) => ctx.set(defaultValueCtx, protectMarkers(current)))
      .use(commonmark)
      .use(gfm)
      .use(commentsFormattedPlugin("d1"))
      .use(reviewFormattedPlugin("d1"));
    await ed.create();
    const dom = ed.action((ctx) => ctx.get(editorViewCtx)).dom as HTMLElement;
    await Promise.resolve();
    await Promise.resolve();
    const pieces = [...dom.querySelectorAll(".am-focus")];
    expect(pieces.length).toBeGreaterThan(2);
    expect(pieces.map((p) => p.textContent).join("").replace(/<!--[\s\S]*?-->/g, "")).toBe("quick brownslow red");
    // One left edge and one right edge: the pieces in between are open on both sides.
    expect(pieces.filter((p) => !p.classList.contains("am-open-start"))).toHaveLength(1);
    expect(pieces.filter((p) => !p.classList.contains("am-open-end"))).toHaveLength(1);
    expect(pieces[0]!.tagName).toBe("DEL");
  });

  it("draws the selection box inside the text, never over the letters beside it", async () => {
    const css = (await import("node:fs")).readFileSync(`${process.cwd()}/src/index.css`, "utf8");
    const rule = /\n\.am-focus \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).not.toMatch(/outline/);
    expect(rule).toMatch(/box-shadow:[^;]*inset/);
  });
});

describe("M9 fixes from phase 6, round 2", () => {
  async function mountWith(baseline: string, current: string, pick: (cs: ReturnType<typeof computeChanges>["changes"]) => string, given?: ReturnType<typeof lanesInit>) {
    const lanes = given ?? applyTextChange(lanesInit(baseline.length), baseline, current, "a:e1");
    const { changes } = computeChanges({ baseline, current, granularity: "sentence", lanes });
    useDocuments.setState({ docs: [{ id: "d1", kind: "file", path: "/x/a.md", text: current, savedText: current, view: "formatted", status: "ready", saveError: null }], activeId: "d1" });
    useReview.setState({
      byDoc: { d1: { docId: "d1", path: "/x/a.md", baseline, origin: { kind: "file", ref: null, label: null }, lanes, changes, focusedId: pick(changes), conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
    });
    const ed = Editor.make()
      .config((ctx) => ctx.set(defaultValueCtx, protectMarkers(current)))
      .use(commonmark)
      .use(gfm)
      .use(reviewFormattedPlugin("d1"));
    await ed.create();
    await Promise.resolve();
    await Promise.resolve();
    return { dom: ed.action((ctx) => ctx.get(editorViewCtx)).dom as HTMLElement, changes };
  }
  const BASE = "# Req\n\nThe fox is quick.\n\n## Next\n\nMore.\n";
  const CUR = "# Req\n\nThe fox is quick.[^a]\n\n## Next\n\nMore.\n\n[^a]: A note.\n";

  it("D13: a selected footnote reference keeps its highlight, inside the box", async () => {
    const { dom } = await mountWith(BASE, CUR, (cs) => cs.find((c) => c.newText === "[^a]")!.id);
    const ref = dom.querySelector("sup, [data-type='footnote_reference']")!;
    expect(ref).toBeTruthy();
    expect(ref.closest(".am-focus") ?? (ref.classList.contains("am-focus") ? ref : null)).toBeTruthy();
  });

  it("B7: selecting a change also marks the change that is decided with it", async () => {
    const { dom, changes } = await mountWith(BASE, CUR, (cs) => cs.find((c) => c.newText === "[^a]")!.id);
    const def = changes.find((c) => c.newText.includes("[^a]:"))!;
    expect(changes.find((c) => c.newText === "[^a]")!.partners).toEqual([def.id]);
    const marked = [...dom.querySelectorAll(".am-partner")];
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.every((e) => (e as HTMLElement).dataset.change === def.id)).toBe(true);
  });

  it("round 5, 5: selecting a change also marks what its “Accept A1 and A2” takes along", async () => {
    const withRef = BASE.replace("quick.", "quick.[^a]");
    let lanes = applyTextChange(lanesInit(BASE.length), BASE, withRef, "app");
    lanes = applyTextChange(lanes, withRef, CUR, "a:e1");
    const { dom, changes } = await mountWith(BASE, CUR, (cs) => cs.find((c) => c.newText === "[^a]")!.id, lanes);
    const ref = changes.find((c) => c.newText === "[^a]")!;
    const def = changes.find((c) => c.newText.includes("[^a]:"))!;
    expect(ref.partners).toBeUndefined();
    expect(ref.joint).toEqual([def.id]);
    const marked = [...dom.querySelectorAll(".am-partner")];
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.every((e) => (e as HTMLElement).dataset.change === def.id)).toBe(true);
  });
});
