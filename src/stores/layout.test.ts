/** The saved layout, what opening the pane does, and the move from the layout before M9. */
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, isWanted, readLayout, savedLayout, shownIn, useLayout, fitOf, type PanelId } from "./layout";

const s = () => useLayout.getState();
const wanted = () => (["sidebar", "margin", "browser", "chat", "sources"] as PanelId[]).filter((p) => isWanted(s(), p));
const shown = () => (["sidebar", "margin", "browser", "chat", "sources"] as PanelId[]).filter((p) => shownIn(s(), p));

beforeEach(() => useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME }));

describe("the pane", () => {
  it("holds one of chat, web and sources at a time", () => {
    s().setViewport(1440);
    s().toggle("browser");
    expect(shown()).toEqual(["browser"]);
    s().toggle("chat");
    expect(shown()).toEqual(["chat"]);
    s().setVisible("sources", true);
    expect(shown()).toEqual(["sources"]);
    // Closing a tenant that is not on screen changes nothing.
    s().setVisible("chat", false);
    expect(shown()).toEqual(["sources"]);
    s().toggle("sources");
    expect(shown()).toEqual(["sidebar"]);
  });

  it("closes the tree and makes the margin a strip when it opens, and gives them back", () => {
    s().setViewport(1440);
    s().setContent(true);
    expect(shown()).toEqual(["sidebar", "margin"]);
    s().setVisible("browser", true);
    expect(shown()).toEqual(["browser"]);
    expect(fitOf(s()).margin).toBe(56);
    // Asked back beside the pane: there while there is room.
    s().toggle("sidebar");
    expect(shown()).toEqual(["sidebar", "browser"]);
    s().setVisible("sources", true);
    expect(shown()).toEqual(["sidebar", "sources"]);
    s().setVisible("sources", false);
    expect(shown()).toEqual(["sidebar", "margin"]);
    expect(s().sidebar.visible).toBe(true);
    // The next opening starts over.
    s().setVisible("chat", true);
    expect(shown()).toEqual(["chat"]);
  });

  it("hides for room without forgetting, and shows what is asked for", () => {
    s().setViewport(1440);
    s().setVisible("chat", true);
    s().setViewport(900);
    expect(wanted()).toEqual(["chat"]);
    expect(shown()).toEqual([]);
    s().toggle("chat");
    expect(shown()).toEqual(["chat"]);
    s().setViewport(1440);
    expect(shown()).toEqual(["chat"]);
    const before = s().refused;
    s().setViewport(500);
    s().toggle("browser");
    expect(shown()).toEqual([]);
    expect(s().refused).toBe(before + 1);
  });
});

describe("the margin", () => {
  it("is a lane while there is something for it, until the user says otherwise", () => {
    s().setViewport(1440);
    expect(shownIn(s(), "margin")).toBe(false);
    s().setContent(true);
    expect(shownIn(s(), "margin")).toBe(true);
    s().toggle("margin");
    expect(s().margin).toBe("strip");
    s().setContent(false);
    s().toggle("margin");
    expect(s().margin).toBe("lane");
    expect(shownIn(s(), "margin")).toBe(true);
  });
});

describe("widths", () => {
  it("are saved only when set, kept within limits, and reset to the default", () => {
    s().setWidth("sidebar", 5000);
    expect(s().sidebar.width).toBe(440);
    s().setWidth("browser", 100);
    expect(s().pane.width).toBe(296);
    s().setWidth("chat", null);
    expect(s().pane.width).toBeNull();
    s().setWidth("margin", 100);
    expect(Object.keys(savedLayout(s()))).toEqual(["sidebar", "margin", "pane", "besidePane", "sidebarTab"]);
  });

  it("the versions view is wider by default", () => {
    s().setViewport(1440);
    expect(fitOf(s()).sidebar).toBe(200);
    s().showSide("versions");
    expect(fitOf(s()).sidebar).toBe(264);
  });
});

describe("saved state", () => {
  const panel = (visible: boolean, width: number) => ({ visible, width });
  const old = (over: Record<string, unknown> = {}) => ({
    sidebar: panel(true, 260),
    browser: panel(false, 420),
    chat: panel(false, 340),
    drawer: panel(false, 280),
    sidebarTab: "outline",
    drawerTab: "versions",
    editor: { floor: 480, exact: null },
    held: [],
    ...over,
  });

  it("moves the layout of before the shell over: one pane, the web page first", () => {
    expect(readLayout(old())).toEqual({ ...DEFAULT_LAYOUT, sidebarTab: "outline" });
    expect(readLayout(old({ browser: panel(true, 600), chat: panel(true, 340) })).pane).toEqual({ open: true, tenant: "web", width: 600 });
    expect(readLayout(old({ chat: panel(true, 340) })).pane).toEqual({ open: true, tenant: "chat", width: null });
    expect(readLayout(old({ drawer: panel(true, 300), drawerTab: "sources" })).pane).toEqual({ open: true, tenant: "sources", width: null });
    const versions = readLayout(old({ sidebar: panel(false, 300), drawer: panel(true, 300) }));
    expect(versions).toMatchObject({ sidebar: { visible: true, width: 300 }, sidebarTab: "versions", margin: "auto", pane: { open: false } });
    expect(readLayout(old({ drawer: panel(true, 300), drawerTab: "review" })).margin).toBe("lane");
  });

  it("starts on whatever is saved, also rubbish", () => {
    for (const bad of [undefined, null, 7, "x", [], {}, { pane: "web", margin: 3, sidebar: 4 }, { drawer: "gone", browser: null, drawerTab: 9 }, { sidebar: { visible: "yes", width: -4 }, pane: { open: 1, tenant: "terminal", width: 1e9 } }]) {
      s().hydrate(bad);
      expect(s().pane.tenant === "chat" || s().pane.tenant === "web").toBe(true);
      expect(typeof s().sidebar.visible).toBe("boolean");
      expect(s().sidebar.width).toBeNull();
      expect(["auto", "lane", "strip"]).toContain(s().margin);
      expect(["files", "search", "outline", "versions"]).toContain(s().sidebarTab);
    }
  });

  it("across a relaunch with a pane tenant open: the tree and margin come back when it closes; focus mode is not kept", () => {
    s().setViewport(1440);
    s().setVisible("browser", true);
    s().setFocus(true);
    const saved = JSON.parse(JSON.stringify(savedLayout(s())));
    expect(saved).not.toHaveProperty("focus");
    useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
    s().hydrate(saved);
    s().setViewport(1440);
    expect(s().focus).toBe(false);
    expect(fitOf(s()).tenant).toBe("web");
    expect(fitOf(s()).sidebar).toBe(0);
    s().setVisible("browser", false);
    expect(fitOf(s()).tenant).toBeNull();
    expect(fitOf(s()).sidebar).toBeGreaterThan(0);
  });

  it("reads back what it saved", () => {
    s().setViewport(1440);
    s().setVisible("sources", true);
    s().toggle("sidebar");
    s().setWidth("sources", 520);
    const saved = JSON.parse(JSON.stringify(savedLayout(s())));
    useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
    s().hydrate(saved);
    s().setViewport(1800);
    expect(shown()).toEqual(["sidebar", "sources"]);
    expect(fitOf(s()).pane).toBe(520);
  });
});
