import { describe, expect, it } from "vitest";
import {
  commitDrag,
  DEFAULT_EDITOR_PREF,
  dragDivider,
  EDITOR_MIN,
  fitPanels,
  LIMITS,
  PANEL_IDS,
  slotMax,
  slotsOf,
  type FitInput,
  type PanelId,
} from "./panelFit";

const input = (width: number, open: PanelId[], extra: Partial<FitInput> = {}): FitInput => ({
  width,
  visible: { sidebar: open.includes("sidebar"), drawer: open.includes("drawer"), browser: open.includes("browser"), chat: open.includes("chat") },
  widths: { sidebar: 260, drawer: 280, browser: 420, chat: 340 },
  editor: DEFAULT_EDITOR_PREF,
  held: [],
  keep: null,
  ...extra,
});
const ALL: PanelId[] = ["sidebar", "drawer", "browser", "chat"];

describe("what fits", () => {
  it("hides drawer, sidebar, browser, chat, in that order", () => {
    expect(fitPanels(input(1700, ALL)).hidden).toEqual([]);
    expect(fitPanels(input(1280, ALL)).hidden).toEqual([]);
    expect(fitPanels(input(1279, ALL)).hidden).toEqual(["drawer"]);
    expect(fitPanels(input(1100, ALL)).hidden).toEqual(["drawer"]);
    expect(fitPanels(input(900, ALL)).hidden).toEqual(["drawer", "sidebar"]);
    expect(fitPanels(input(760, ALL)).hidden).toEqual(["drawer", "sidebar", "browser"]);
    expect(fitPanels(input(500, ALL))).toMatchObject({ hidden: ["drawer", "sidebar", "browser", "chat"], shown: [], editor: 500 });
  });

  it("never goes below a minimum, and the columns always add up to the window", () => {
    for (let width = 360; width <= 2200; width += 7) {
      const f = fitPanels(input(width, ALL));
      expect(f.editor, String(width)).toBeGreaterThanOrEqual(EDITOR_MIN);
      for (const p of f.shown) expect(f.widths[p], `${p} at ${width}`).toBeGreaterThanOrEqual(LIMITS[p].min);
      expect(f.editor + f.shown.reduce((n, p) => n + f.widths[p], 0), String(width)).toBe(width);
    }
  });

  it("hides the panel the user asked for only when it cannot fit without the others", () => {
    const f = fitPanels(input(900, ALL, { keep: "drawer" }));
    expect(f.shown).toEqual(["drawer", "chat"]);
    expect(f.hidden).toEqual(["sidebar", "browser"]);
    expect(fitPanels(input(500, ["drawer"], { keep: "drawer" })).hidden).toEqual(["drawer"]);
  });

  it("gives the editor 480 px once there is room, the other panels sharing the cost", () => {
    // 1600 px, everything open: each gives in proportion to what it has above its minimum, so the
    // browser is not flattened while the chat and the drawer keep their width.
    expect(fitPanels(input(1600, ALL))).toMatchObject({ editor: 480, widths: { sidebar: 222, drawer: 252, browser: 344, chat: 302 } });
    expect(fitPanels(input(1700, ALL))).toMatchObject({ editor: 480, widths: { sidebar: 243, drawer: 267, browser: 387, chat: 323 } });
    // With space to spare the panels keep their widths and the editor takes the rest.
    expect(fitPanels(input(2200, ALL))).toMatchObject({ editor: 900, widths: { browser: 420, chat: 340 } });
    // Too little to give: the editor stays between 360 and 480 with every panel at its minimum.
    expect(fitPanels(input(1330, ALL))).toMatchObject({ editor: 410, widths: { sidebar: 180, drawer: 220, browser: 260, chat: 260 } });
  });

  it("restores the saved widths when space returns, and an unmeasured row hides nothing", () => {
    const narrow = input(900, ALL);
    fitPanels(narrow);
    expect(narrow.widths).toEqual({ sidebar: 260, drawer: 280, browser: 420, chat: 340 });
    expect(fitPanels(input(0, ALL))).toMatchObject({ hidden: [], widths: narrow.widths });
  });
});

describe("panels the user dragged", () => {
  it("keep their width while the others can still give, and the latest drag gives last", () => {
    const f = fitPanels(input(1600, ALL, { held: ["browser"] }));
    expect(f.widths.browser).toBe(420);
    expect(f.editor).toBe(480);
    const tight = fitPanels(input(1450, ALL, { held: ["chat", "browser"] }));
    expect(tight.widths).toMatchObject({ sidebar: 180, drawer: 220, chat: 260 });
    expect(tight.widths.browser).toBe(310);
  });
});

describe("dragging a divider", () => {
  const slots = () => slotsOf(fitPanels(input(2000, ALL))); // sidebar 260, editor 700, drawer 280, browser 420, chat 340
  const widths = (s: ReturnType<typeof slots>) => s.map((x) => x.width);

  it("moves width across the divider and cascades past a minimum", () => {
    expect(widths(slots())).toEqual([260, 700, 280, 420, 340]);
    expect(widths(dragDivider(slots(), 0, 40))).toEqual([300, 660, 280, 420, 340]);
    expect(widths(dragDivider(slots(), 2, -50))).toEqual([260, 700, 230, 470, 340]);
    // The drawer is at its minimum after 60 px; the editor gives the rest.
    expect(widths(dragDivider(slots(), 2, -200))).toEqual([260, 560, 220, 620, 340]);
  });

  it("stops at maximums and minimums", () => {
    expect(widths(dragDivider(slots(), 0, 1e6))).toEqual([LIMITS.sidebar.max, 520, 280, 420, 340]);
    expect(dragDivider(slots(), 0, -1e6)[0]!.width).toBe(LIMITS.sidebar.min);
    expect(dragDivider(slots(), 1, -1e6)[2]!.width).toBe(slotMax("drawer"));
    // The browser has no maximum: the others give all they can.
    expect(widths(dragDivider(slots(), 2, -1e6))).toEqual([180, EDITOR_MIN, 220, 900, 340]);
  });
});

describe("saving what the user dragged", () => {
  it("saves only the panels the drag changed, not those the window squeezes", () => {
    const state = input(1100, ["sidebar", "browser", "chat"]);
    const before = slotsOf(fitPanels(state));
    expect(before.map((s) => s.width)).toEqual([180, 400, 260, 260]);
    const after = dragDivider(before, 0, 30); // the sidebar's divider
    const c = commitDrag(state, after)!;
    expect(c.widths).toEqual({ sidebar: 210, drawer: 280, browser: 420, chat: 340 });
    expect(c.editor.floor).toBe(370);
  });

  it("is nothing when nothing moved", () => {
    const state = input(1100, ["sidebar"]);
    expect(commitDrag(state, slotsOf(fitPanels(state)))).toBeNull();
  });

  it("leaves the editor's floor alone when the editor did not move", () => {
    const state = input(1100, ["browser", "chat"]);
    const before = slotsOf(fitPanels(state));
    const c = commitDrag(state, dragDivider(before, 1, 30))!;
    expect(c.editor.floor).toBe(480);
  });

  it("shows exactly what the user let go of, for any window, panel set and drag", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 3000; run++) {
      const open = PANEL_IDS.filter(() => rnd(3) > 0);
      let state = input(620 + rnd(1500), open);
      // A few drags in a row, as a user would.
      for (let step = 0; step < 4; step++) {
        const before = slotsOf(fitPanels(state));
        if (before.length < 2) break;
        const after = dragDivider(before, rnd(before.length - 1), rnd(600) - 300);
        const c = commitDrag(state, after);
        if (!c) continue;
        state = { ...state, ...c };
        expect(slotsOf(fitPanels(state)), `run ${run} step ${step}`).toEqual(after);
      }
    }
  });
});
