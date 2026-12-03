import { beforeEach, describe, expect, it } from "vitest";
import { snapshotWorkspace } from "../app/persist";
import { DEFAULT_LAYOUT, fitOf, isPanelShown, useLayout } from "./layout";
import { dragDivider, slotsOf } from "./panelFit";

const L = () => useLayout.getState();
const saved = () => ({ sidebar: L().sidebar.width, drawer: L().drawer.width, browser: L().browser.width, chat: L().chat.width });

beforeEach(() => {
  useLayout.setState({ ...DEFAULT_LAYOUT, viewport: 0, keep: null, refused: 0 });
});

describe("window size", () => {
  it("never changes what is saved", () => {
    for (const p of ["drawer", "browser", "chat"] as const) L().setVisible(p, true);
    const before = JSON.stringify(snapshotWorkspace().layout);
    for (const w of [1700, 1100, 760, 380, 900, 1700]) L().setViewport(w);
    expect(JSON.stringify(snapshotWorkspace().layout)).toBe(before);
  });

  it("brings auto-hidden panels back", () => {
    L().setVisible("drawer", true);
    L().setViewport(600);
    expect(fitOf(L()).hidden).toEqual(["drawer"]);
    expect(L().drawer.visible).toBe(true);
    L().setViewport(1200);
    expect(isPanelShown("drawer")).toBe(true);
  });
});

describe("asking for a panel", () => {
  beforeEach(() => {
    L().setViewport(900);
    L().setVisible("browser", true);
    L().setVisible("chat", true); // the sidebar gives way
  });

  it("shows it in place of another when the window is narrow", () => {
    expect(fitOf(L()).hidden).toEqual(["sidebar"]);
    L().toggle("sidebar"); // open but hidden: a click brings it in
    expect(L().sidebar.visible).toBe(true);
    expect(isPanelShown("sidebar")).toBe(true);
    expect(fitOf(L()).hidden.length).toBeGreaterThan(0);
    L().toggle("sidebar"); // on screen: now it closes
    expect(L().sidebar.visible).toBe(false);
    expect(L().keep).toBeNull();
  });

  it("counts a feature opening it (setVisible) the same", () => {
    L().setVisible("drawer", true);
    expect(isPanelShown("drawer")).toBe(true);
    L().setVisible("browser", true);
    expect(isPanelShown("browser")).toBe(true);
  });

  it("says so when it cannot fit at all", () => {
    L().setViewport(500);
    const before = L().refused;
    L().toggle("chat");
    expect(isPanelShown("chat")).toBe(false);
    expect(L().chat.visible).toBe(true);
    expect(L().refused).toBe(before + 1);
  });

  it("forgets the request once everything fits, so the usual order applies again", () => {
    L().setVisible("drawer", true);
    expect(L().keep).toBe("drawer");
    L().setViewport(1700);
    expect(L().keep).toBeNull();
    L().setViewport(900);
    expect(fitOf(L()).hidden).toEqual(["drawer", "sidebar"]);
  });
});

describe("saved widths", () => {
  it("change when a divider is moved, and survive a restart", () => {
    L().setVisible("browser", true);
    L().setViewport(1280);
    const after = dragDivider(slotsOf(fitOf(L())), 0, 30);
    L().commit(after);
    expect(saved().sidebar).toBe(after[0]!.width);
    expect(saved().browser).toBe(420);
    const disk = JSON.parse(JSON.stringify(snapshotWorkspace().layout)) as ReturnType<typeof snapshotWorkspace>["layout"];
    useLayout.setState({ ...DEFAULT_LAYOUT, viewport: 0, keep: null });
    L().hydrate(disk);
    L().setViewport(1280);
    expect(slotsOf(fitOf(L()))).toEqual(after);
  });

  it("go back to the default on a divider's double click", () => {
    L().setWidth("sidebar", 400);
    L().resetWidths(["sidebar"]);
    expect(saved().sidebar).toBe(260);
  });

  it("take junk from disk as the defaults", () => {
    L().hydrate({ sidebar: { visible: true, width: -4 }, held: ["chat", "chat", "nope" as never], editor: { floor: 99999, exact: { width: 1 } as never } });
    expect(L().sidebar.width).toBe(260);
    expect(L().held).toEqual(["chat"]);
    expect(L().editor).toEqual({ floor: 480, exact: null });
  });
});
