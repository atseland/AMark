// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { centreDelta, paragraphLines } from "./modes";
import { useSettings } from "../../stores/settings";
import { openFormatted, posAfter, type Harness } from "../editor/formattedHarness";
import { TextSelection } from "@milkdown/kit/prose/state";

describe("writing mode helpers", () => {
  it("finds the paragraph around a line", () => {
    const lines = ["a", "b", "", "c", "d", "e", "", "f"];
    const blank = (n: number) => lines[n - 1] === "";
    expect(paragraphLines(blank, 8, 1)).toEqual([1, 2]);
    expect(paragraphLines(blank, 8, 5)).toEqual([4, 6]);
    expect(paragraphLines(blank, 8, 3)).toEqual([3, 3]);
    expect(paragraphLines(blank, 8, 8)).toEqual([8, 8]);
  });
  it("scrolls so the caret lands mid-scroller", () => {
    expect(centreDelta(500, 20, 0, 400)).toBe(310);
    expect(centreDelta(190, 20, 0, 400)).toBe(0);
    expect(centreDelta(10, 20, 0, 400)).toBe(-180);
  });
});

let h: Harness | null = null;
afterEach(async () => {
  await h?.unmount();
  h = null;
  useSettings.setState((s) => ({ prefs: { ...s.prefs, focus_mode: false, typewriter_mode: false } }));
});

describe("focus mode in the Formatted view", () => {
  const doc = "# Title\n\nFirst paragraph.\n\n- item one\n- item two\n\nLast one.\n";
  const dimmed = (h: Harness) => [...h.view.dom.querySelectorAll(".amark-dim")].map((e) => (e.textContent ?? "").replace(/\s+/g, " ").trim());

  it("dims nothing while the mode is off", async () => {
    h = await openFormatted(doc, { settle: 100 });
    expect(dimmed(h)).toEqual([]);
  });

  it("dims every block but the one holding the caret, inside lists too", async () => {
    useSettings.setState((s) => ({ prefs: { ...s.prefs, focus_mode: true } }));
    h = await openFormatted(doc, { settle: 100 });
    h.view.dispatch(h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, posAfter(h.view, "First"))));
    expect(dimmed(h)).toEqual(expect.arrayContaining(["Title", "Last one."]));
    expect(dimmed(h)).not.toContain("First paragraph.");
    h.view.dispatch(h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, posAfter(h.view, "item two"))));
    const d = dimmed(h);
    expect(d).toContain("item one");
    expect(d).not.toContain("item two");
    expect(d).toContain("First paragraph.");
  });

  it("reacts when the pref changes", async () => {
    h = await openFormatted(doc, { settle: 100 });
    useSettings.setState((s) => ({ prefs: { ...s.prefs, focus_mode: true } }));
    expect(h.view.dom.classList.contains("amark-focus")).toBe(true);
    expect(dimmed(h).length).toBeGreaterThan(0);
    useSettings.setState((s) => ({ prefs: { ...s.prefs, focus_mode: false } }));
    expect(dimmed(h)).toEqual([]);
  });
});
