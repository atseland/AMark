// @vitest-environment jsdom
/**
 * M9 phase 4: one file with 200 changes. Measures the work of a keystroke (the change list, the
 * review's items, the cards and their placement, the editors' tags), the margin's render and the
 * typing itself in both editors. Prints the timings (`AMARK_PERF=1` to see them) and asserts
 * budgets an order of magnitude above what was measured, so that a regression shows.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { pathKind: async () => "file", prefsSet: async () => ({}) },
  reviewIpc: { snapshotList: async () => [], baselineSet: async () => "d", agentReasons: async () => [] },
  agentIpc: {},
  agentEvents: {},
  browserIpc: {},
  imagesIpc: {},
}));
vi.mock("../git/ipc", () => ({ gitIpc: { repo: async () => null, log: async () => null, fileState: async () => null, refs: async () => [] } }));

const { computeChanges } = await import("./changes");
const { lanesInit } = await import("./lanes");
const { useReview } = await import("./store");
const { startSession, syncSession, getSession, selectItem } = await import("./session");
const { groupItems } = await import("../margin/groups");
const { mergeCrowded, placeCards } = await import("../margin/place");
const { useDocuments } = await import("../../stores/documents");
const { ReviewMargin } = await import("../margin/ReviewMargin");
const { openFormatted } = await import("../editor/formattedHarness");
const { SourceEditor } = await import("../editor/SourceEditor");
const { getEditor } = await import("../editor/formatCommands");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const loud = !!process.env.AMARK_PERF;
const results: string[] = [];
afterAll(() => {
  if (loud) console.log(`200 changes:\n${results.join("\n")}`);
});

function time<T>(label: string, f: () => T): { value: T; ms: number } {
  const t = performance.now();
  const value = f();
  const ms = performance.now() - t;
  results.push(`  ${label}: ${ms.toFixed(1)} ms`);
  return { value, ms };
}

/** 150 paragraphs and 10 lists; 200 changed words, some blocks with three or more (stacks). */
function texts(): { base: string; now: string } {
  const base: string[] = [];
  const now: string[] = [];
  let changes = 0;
  for (let i = 0; i < 160; i++) {
    if (i % 16 === 0) {
      base.push(`## Section ${i / 16}`);
      now.push(`## Section ${i / 16}`);
      continue;
    }
    const words = Array.from({ length: 24 }, (_, w) => `word${w}`);
    const changed = [...words];
    const here = i % 7 === 0 ? 4 : 1;
    for (let k = 0; k < here && changes < 200; k++, changes++) changed[3 + k * 5] = `CHANGED${changes}`;
    base.push(`${words.join(" ")} ending ${i}.`);
    now.push(`${changed.join(" ")} ending ${i}.`);
  }
  while (changes < 200) {
    base.push(`Extra ${changes} line.`);
    now.push(`Extra ${changes} line, added.`);
    changes++;
  }
  return { base: base.join("\n\n") + "\n", now: now.join("\n\n") + "\n" };
}

const { base: BASE, now: NOW } = texts();
const doc = { id: "d", kind: "file" as const, path: "/p/big.md", text: NOW, savedText: NOW, view: "formatted" as const, status: "ready" as const, saveError: null };

function review(text: string) {
  const { changes } = computeChanges({ baseline: BASE, current: text, granularity: "word", originOf: () => "agent" });
  useReview.setState({
    byDoc: { d: { docId: "d", path: doc.path, baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(text.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
  });
  return changes;
}

startSession();

describe("one file with 200 changes", () => {
  it("the work of a keystroke stays small", () => {
    useDocuments.setState({ docs: [doc], activeId: "d" });
    const c = time("computeChanges", () => computeChanges({ baseline: BASE, current: NOW, granularity: "word", originOf: () => "agent" }));
    expect(c.value.changes.length).toBe(200);
    review(NOW);
    const s = time("syncSession (items, numbering)", () => syncSession("d"));
    const items = getSession("d")!.items;
    expect(items.length).toBe(200);
    const g = time("groupItems (cards and stacks)", () => groupItems(items, NOW, "formatted"));
    const groups = g.value.groups;
    // Cards 120 px tall at their text, texts 40 px apart: crowded, so the folding rule works hard.
    const bounded = groups.map((gr, i) => ({ id: gr.id, group: gr, y: i * 40, height: 120, floor: (i - 2) * 40, limit: (i + 2) * 40, mergeable: true }));
    const m = time("mergeCrowded (fold what would move too far)", () => mergeCrowded(bounded, () => false, (a) => ({ ...a, height: a.height + 30 })));
    time("placeCards (after folding)", () => placeCards(m.value, m.value[10]?.id ?? null));
    expect(c.ms + s.ms + g.ms + m.ms).toBeLessThan(1500);
  });

  it("the margin renders 200 changes, and selecting one re-renders it quickly", async () => {
    useDocuments.setState({ docs: [doc], activeId: "d" });
    review(NOW);
    syncSession("d");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    let t = performance.now();
    await act(async () => root.render(createElement(ReviewMargin, { doc })));
    const first = performance.now() - t;
    results.push(`  margin first render: ${first.toFixed(1)} ms`);
    expect(host.querySelectorAll("[data-lane-card]").length).toBeGreaterThan(20);
    const items = getSession("d")!.items;
    t = performance.now();
    await act(async () => selectItem("d", items[150]!.id));
    const select = performance.now() - t;
    results.push(`  margin re-render on select: ${select.toFixed(1)} ms`);
    await act(async () => root.unmount());
    host.remove();
    expect(first).toBeLessThan(5000);
    expect(select).toBeLessThan(2000);
  });

  it("typing in the Formatted view with 200 tags", async () => {
    review(NOW);
    useDocuments.setState({ docs: [{ ...doc, id: "fmt" }], activeId: "fmt" });
    useReview.setState((s) => ({ byDoc: { fmt: { ...s.byDoc.d!, docId: "fmt" } } }));
    syncSession("fmt");
    const h = await openFormatted(NOW, { docId: "fmt", settle: 400 });
    const tags = () => h.view.dom.querySelectorAll(".am-tag-btn").length;
    results.push(`  Formatted tags drawn: ${tags()}`);
    const at = Math.floor(h.view.state.doc.content.size / 2);
    const per: number[] = [];
    for (let k = 0; k < 20; k++) {
      const t = performance.now();
      h.view.dispatch(h.view.state.tr.insertText("x", at + k));
      per.push(performance.now() - t);
    }
    per.sort((a, b) => a - b);
    const median = per[10]!;
    results.push(`  Formatted keystroke (median of 20): ${median.toFixed(2)} ms, worst ${per[19]!.toFixed(2)} ms`);
    const t = performance.now();
    h.flush();
    results.push(`  Formatted flush after typing: ${(performance.now() - t).toFixed(1)} ms`);
    await h.unmount();
    expect(median).toBeLessThan(50);
  }, 60_000);

  it("typing in the Source view with 200 tags", async () => {
    review(NOW);
    useDocuments.setState({ docs: [{ ...doc, id: "src", view: "source" }], activeId: "src" });
    useReview.setState((s) => ({ byDoc: { src: { ...s.byDoc.d!, docId: "src" } } }));
    syncSession("src");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(SourceEditor, { docId: "src", value: NOW, visible: true, lineNumbers: true, onChange: () => undefined })));
    await act(() => new Promise<void>((r) => setTimeout(r, 100)));
    const view = (getEditor("src", "source") as unknown as { view?: unknown }) && host.querySelector(".cm-content");
    expect(view).not.toBeNull();
    const handle = getEditor("src", "source")!;
    const per: number[] = [];
    for (let k = 0; k < 20; k++) {
      const t = performance.now();
      handle.insertAtCursor("x");
      per.push(performance.now() - t);
    }
    per.sort((a, b) => a - b);
    results.push(`  Source keystroke (median of 20): ${per[10]!.toFixed(2)} ms, worst ${per[19]!.toFixed(2)} ms`);
    await act(async () => root.unmount());
    host.remove();
    expect(per[10]!).toBeLessThan(50);
  }, 60_000);
});
