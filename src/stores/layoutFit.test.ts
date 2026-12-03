/** docs/design/m9/SPEC.md, "Priorities": the widths and the order things give way in. */
import { describe, expect, it } from "vitest";
import { DOC_MIN, fitShell, GUTTER, maxWidth, PANE, RAIL, STRIP, type FitInput } from "./layoutFit";

const input = (over: Partial<FitInput> = {}): FitInput => ({ width: 1440, reading: 640, sidebar: true, sidebarWidth: null, margin: true, pane: null, paneWidth: null, keep: null, ...over });
const widths = (over: Partial<FitInput>) => {
  const f = fitShell(input(over));
  return { sidebar: f.sidebar, margin: f.margin, pane: f.pane, document: f.document, hidden: f.hidden };
};
const READING = 640 + 2 * GUTTER;
/** An opened pane closes the tree and makes the margin a strip (the layout store does that). */
const beside = { sidebar: false, margin: false };

describe("the widths of the table", () => {
  it("1440: rail 48, tree 200, margin 300, pane 600", () => {
    expect(widths({})).toEqual({ sidebar: 200, margin: 300, pane: 0, document: 1440 - RAIL - 200 - 300, hidden: [] });
    expect(widths({ pane: "web", ...beside })).toEqual({ sidebar: 0, margin: STRIP, pane: 600, document: 736, hidden: [] });
  });

  it("1280: rail 48, tree 180, margin 264, pane 508", () => {
    expect(widths({ width: 1280 })).toEqual({ sidebar: 180, margin: 264, pane: 0, document: 788, hidden: [] });
    expect(widths({ width: 1280, pane: "sources", ...beside })).toEqual({ sidebar: 0, margin: STRIP, pane: 508, document: READING, hidden: [] });
    expect(widths({ width: 1280, pane: "chat", ...beside }).pane).toBe(508);
  });

  it("under about 1100: the tree is closed first and the margin is a strip", () => {
    expect(widths({ width: 1099 })).toEqual({ sidebar: 0, margin: STRIP, pane: 0, document: 1099 - RAIL - STRIP, hidden: ["sidebar", "margin"] });
    expect(fitShell(input({ width: 1099 })).lane).toBe(false);
  });
});

describe("when space runs out", () => {
  it("never squeezes the reading column while something else can give way", () => {
    for (let width = 760; width <= 2200; width += 7) {
      for (const pane of [null, "chat", "web", "sources"] as const) {
        const f = fitShell(input({ width, pane, ...(pane ? beside : {}) }));
        // With the pane at its minimum the column may still be short of its width, never of the floor.
        expect(f.document, `${width} ${pane}`).toBeGreaterThanOrEqual(Math.min(READING, width - RAIL - STRIP - (f.pane ? PANE.min : 0)));
        expect(f.document).toBeGreaterThanOrEqual(DOC_MIN);
        expect(RAIL + f.sidebar + f.margin + f.pane + f.document).toBe(width);
      }
    }
  });

  it("closes the tree before the margin becomes a strip", () => {
    expect(widths({ width: 1150 })).toMatchObject({ sidebar: 0, margin: 264, hidden: ["sidebar"] });
    expect(widths({ width: 1150, reading: 830 })).toMatchObject({ sidebar: 0, margin: STRIP, hidden: ["sidebar", "margin"] });
  });

  it("takes the chat back to its line before anything else", () => {
    const narrow = fitShell(input({ width: 1000, pane: "chat", ...beside }));
    expect(narrow).toMatchObject({ pane: 0, tenant: null, hidden: ["pane"], document: 1000 - RAIL - STRIP });
    // A web page has no line to go back to: the pane narrows instead.
    expect(widths({ width: 1000, pane: "web", ...beside })).toMatchObject({ pane: PANE.min, hidden: [] });
    // With the tree asked back beside the pane, the chat still goes first.
    const f = fitShell(input({ width: 1280, pane: "chat", sidebar: true, margin: false }));
    expect(f).toMatchObject({ tenant: null, sidebar: 180, hidden: ["pane"] });
  });

  it("gives up what the user just asked for last, narrowing the pane for it", () => {
    const f = fitShell(input({ width: 1440, pane: "web", sidebar: true, margin: false, keep: "sidebar" }));
    expect(f).toMatchObject({ sidebar: 200, pane: 468, document: READING, hidden: [] });
    expect(fitShell(input({ width: 1440, pane: "web", sidebar: true, margin: false }))).toMatchObject({ sidebar: 0, pane: 600, hidden: ["sidebar"] });
    expect(fitShell(input({ width: 900, pane: "chat", ...beside, keep: "pane" }))).toMatchObject({ tenant: "chat", pane: PANE.min });
    expect(fitShell(input({ width: 1000, margin: true, sidebar: false, keep: "margin" })).lane).toBe(true);
  });

  it("hides even that when the document itself would no longer fit", () => {
    expect(fitShell(input({ width: 640, pane: "web", ...beside, keep: "pane" }))).toMatchObject({ tenant: null, hidden: ["pane"] });
    expect(fitShell(input({ width: 760, pane: "web", ...beside }))).toMatchObject({ pane: PANE.min, document: DOC_MIN });
    expect(fitShell(input({ width: 560, sidebar: true, margin: false, keep: "sidebar" })).sidebar).toBe(0);
  });

  it("keeps the user's widths within the limits and out of the reading column", () => {
    expect(widths({ sidebarWidth: 320 })).toMatchObject({ sidebar: 320 });
    expect(widths({ sidebarWidth: 5000 }).sidebar).toBe(0);
    expect(widths({ width: 1800, pane: "web", paneWidth: 900, ...beside })).toMatchObject({ pane: 900 });
    expect(widths({ width: 1440, pane: "web", paneWidth: 900, ...beside })).toMatchObject({ pane: 668, document: READING });
  });

  it("shows everything at its default before the window is measured", () => {
    expect(fitShell(input({ width: 0, pane: "web" }))).toMatchObject({ sidebar: 200, lane: true, margin: 300, pane: 600, hidden: [] });
  });

  it("lets a divider drag only as far as the document can give", () => {
    const f = fitShell(input({ width: 1440 }));
    expect(maxWidth("sidebar", f, 640)).toBe(200 + f.document - READING);
    const p = fitShell(input({ width: 1440, pane: "web", ...beside }));
    expect(maxWidth("pane", p, 640)).toBe(668);
  });
});
