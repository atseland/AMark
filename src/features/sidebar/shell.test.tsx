// @vitest-environment jsdom
/** M7 U5: the file tree from the keyboard, the empty folder, dialogs, toasts, a failed folder open. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  calls: [] as Array<[string, Record<string, unknown> | undefined]>,
  fail: new Set<string>(),
  asked: [] as string[],
  created: "",
  taken: new Set<string>(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    tauri.calls.push([cmd, args]);
    if (cmd === "list_dir_tree") {
      if (tauri.fail.has(String(args!.root))) throw { kind: "io", message: "No such file or directory" };
      const made = tauri.created ? [{ name: "Untitled.md", path: tauri.created, is_dir: false }] : [];
      return { root: { name: "r", path: args!.root, is_dir: true, children: made }, truncated: false, node_count: 0 };
    }
    if (cmd === "canonical_path") return args!.path;
    if (cmd === "path_kind") return tauri.taken.has(String(args!.path)) ? "file" : "missing";
    if (cmd === "create_file") {
      if (tauri.taken.has(String(args!.path))) throw { kind: "exists", message: "exists" };
      return void (tauri.created = String(args!.path));
    }
    if (cmd === "recents_list" || cmd === "draft_list") return [];
    if (cmd === "read_file") return { content: "# x", mtime_ms: 0, hash: "h" };
    if (cmd === "browser_has_focus") return false;
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async (message: string) => (tauri.asked.push(message), false)) }));

import { runCommand } from "../../app/commands";
import { registerEditor, type EditorHandle } from "../editor/formatCommands";
import { Dialog } from "../../components/Dialog";
import type { TreeNode } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, useLayout } from "../../stores/layout";
import { noticeDuration, useUi } from "../../stores/ui";
import { nextRegion, REGIONS } from "../layout/focusCycle";
import { Notices } from "../notices/Notices";
import { SettingsDialog } from "../settings/SettingsDialog";
import { filterShortcuts, splitColumns } from "../shortcuts/ShortcutList";
import { ShortcutOverlay } from "../shortcuts/ShortcutOverlay";
import { shortcutGroups } from "../../app/keymap";
import { newFile } from "./fileActions";
import { FileTree } from "./FileTree";
import { treeKey, typeAhead, visibleRows } from "./tree";
import { useTreeUi } from "./treeStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 5)));
const render = (el: React.ReactNode) => act(async () => root.render(el));
const press = async (k: string, extra: KeyboardEventInit = {}, el: Element = document.activeElement!) => {
  await act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));
};
const focused = () => (document.activeElement as HTMLElement).dataset.path ?? document.activeElement?.textContent;

const file = (path: string): TreeNode => ({ name: path.split("/").pop()!, path, is_dir: false });
const tree: TreeNode = {
  name: "w",
  path: "/w",
  is_dir: true,
  children: [{ name: "docs", path: "/w/docs", is_dir: true, children: [file("/w/docs/a.md"), file("/w/docs/b.md")] }, file("/w/notes.md"), file("/w/zed.md")],
};

beforeEach(() => {
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot($("#app"));
  tauri.calls.length = 0;
  tauri.asked.length = 0;
  tauri.fail.clear();
  tauri.created = "";
  tauri.taken.clear();
  useDocuments.getState().reset();
  useFolder.setState({ folder: null, tree: null, loading: false });
  useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
  useTreeUi.setState({ expanded: new Set(), current: null, renaming: null, creating: null, wanted: null });
  useUi.getState().dismissAll();
  useUi.setState({ settingsOpen: false, shortcutsOpen: false });
});
afterEach(async () => {
  await act(async () => root.unmount());
});

describe("the file tree", () => {
  it("lists what is on screen and moves by the arrows", () => {
    const closed = visibleRows(tree, new Set());
    expect(closed.map((r) => r.node.name)).toEqual(["docs", "notes.md", "zed.md"]);
    const open = visibleRows(tree, new Set(["/w/docs"]));
    expect(open.map((r) => [r.node.name, r.depth])).toEqual([["docs", 0], ["a.md", 1], ["b.md", 1], ["notes.md", 0], ["zed.md", 0]]);
    expect(treeKey(closed, 0, "ArrowRight", new Set())).toEqual({ expand: "/w/docs" });
    expect(treeKey(open, 0, "ArrowRight", new Set(["/w/docs"]))).toEqual({ focus: "/w/docs/a.md" });
    expect(treeKey(open, 2, "ArrowLeft", new Set(["/w/docs"]))).toEqual({ focus: "/w/docs" });
    expect(treeKey(open, 0, "ArrowLeft", new Set(["/w/docs"]))).toEqual({ collapse: "/w/docs" });
    expect(treeKey(open, 4, "ArrowDown", new Set())).toBeNull();
    expect(typeAhead(open, 4, "n")).toBe("/w/notes.md");
  });

  it("a closed folder counts what waits in the files below it (counts roll up; modes stay per file)", async () => {
    const { useProposals } = await import("../proposals/store");
    useFolder.setState({ folder: "/w" });
    useProposals.setState({ unapproved: { "/w/docs/a.md": true, "/w/zed.md": true } as never });
    await render(<FileTree root={tree} />);
    const count = () => document.querySelector<HTMLElement>('[data-path="/w/docs"] [data-testid="folder-count"]');
    expect(count()?.textContent).toBe("1, 1 open item inside");
    // Unfolded, the files say it themselves.
    await act(async () => useTreeUi.setState({ expanded: new Set(["/w/docs"]) }));
    expect(count()).toBeNull();
    useProposals.setState({ unapproved: {} as never });
  });

  it("has one tab stop, unfolds, opens with Return, renames with F2 and asks before the Trash", async () => {
    await render(<FileTree root={tree} />);
    expect(all('[role="treeitem"]').filter((e) => e.tabIndex === 0).map((e) => e.dataset.path)).toEqual(["/w/docs"]);
    await act(async () => $('[data-path="/w/docs"]').focus());
    await press("ArrowRight");
    expect($('[data-path="/w/docs"]').getAttribute("aria-expanded")).toBe("true");
    await press("ArrowDown");
    expect(focused()).toBe("/w/docs/a.md");
    expect($('[data-path="/w/docs/a.md"]').getAttribute("aria-level")).toBe("2");
    await press("End");
    expect(focused()).toBe("/w/zed.md");
    await press("Enter");
    await tick();
    expect(useDocuments.getState().docs.map((d) => d.path)).toEqual(["/w/zed.md"]);
    await act(async () => $('[data-path="/w/zed.md"]').focus());
    await press("F2");
    const input = $<HTMLInputElement>('input[aria-label="New name for zed.md"]');
    expect(document.activeElement).toBe(input);
    await press("Escape");
    expect(focused()).toBe("/w/zed.md");
    await press("Backspace", { metaKey: true });
    await tick();
    expect(tauri.asked).toEqual(["Move “zed.md” to the Trash?"]);
  });

  it("offers the same actions in a menu with menu roles, from the keyboard", async () => {
    await render(<FileTree root={tree} />);
    expect($('[aria-label="Actions for docs"]').tabIndex).toBe(0);
    expect($('[aria-label="Actions for zed.md"]').tabIndex).toBe(-1);
    await act(async () => $('[data-path="/w/notes.md"]').focus());
    await press("F10", { shiftKey: true });
    await tick();
    const items = all('[data-testid="tree-menu"] [role="menuitem"]');
    expect(items.map((i) => i.querySelector("span")!.textContent)).toEqual(["Open", "New file in this folder", "Rename", "Reveal in Finder", "Move to Trash…"]);
    expect(document.activeElement).toBe(items[0]);
    await press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    await press("Escape");
    expect(focused()).toBe("/w/notes.md");
    expect(all('[role="menu"]')).toHaveLength(0);
  });

  it("offers a new file in an empty folder", async () => {
    useFolder.setState({ folder: "/w" });
    await render(<FileTree root={{ ...tree, children: [] }} />);
    await act(async () => $('[data-testid="empty-folder"] button').click());
    await tick();
    expect(($('[data-testid="tree-new"] input') as HTMLInputElement).value).toBe("Untitled.md");
    expect(document.activeElement).toBe($('[data-testid="tree-new"] input'));
    expect(tauri.calls.filter(([c]) => c === "create_file")).toHaveLength(0);
  });

  describe("naming a new file", () => {
    const field = () => $<HTMLInputElement>('[data-testid="tree-new"] input');
    const created = () => tauri.calls.filter(([c]) => c === "create_file").map(([, a]) => a!.path);
    const start = async (dir = "/w") => {
      useFolder.setState({ folder: "/w" });
      await render(<FileTree root={tree} />);
      await act(async () => void (await newFile(dir)));
      await tick();
    };
    const type = (v: string) => (field().value = v);
    const leave = () => act(async () => field().blur());

    it("creates nothing on Escape, or on leaving the suggested name", async () => {
      await start();
      await press("Escape");
      await tick();
      expect(all('[data-testid="tree-new"]')).toHaveLength(0);
      await act(async () => void (await newFile("/w")));
      await tick();
      await leave();
      await tick();
      expect(all('[data-testid="tree-new"]')).toHaveLength(0);
      expect(created()).toEqual([]);
      expect(useDocuments.getState().docs).toHaveLength(0);
    });

    it("creates the file on Return, also with the suggested name, and opens it", async () => {
      await start("/w/docs");
      expect(useTreeUi.getState().expanded.has("/w/docs")).toBe(true);
      expect(field().closest('[role="treeitem"]')!.getAttribute("aria-level")).toBe("2");
      await press("Enter");
      await tick();
      expect(created()).toEqual(["/w/docs/Untitled.md"]);
      expect(useDocuments.getState().docs.map((d) => d.path)).toEqual(["/w/docs/Untitled.md"]);
    });

    it("creates the file when the field is left with a typed name", async () => {
      await start();
      type("plan.md");
      await leave();
      await tick();
      expect(created()).toEqual(["/w/plan.md"]);
    });

    it("suggests a free name and keeps the field when the typed one is taken", async () => {
      tauri.taken.add("/w/Untitled.md");
      tauri.taken.add("/w/notes.md");
      await start();
      expect(field().value).toBe("Untitled 2.md");
      type("notes.md");
      await press("Enter");
      await tick();
      expect(field().value).toBe("notes.md");
      expect(useUi.getState().notices.map((n) => n.message)).toEqual(["Could not create file: “notes.md” already exists"]);
      expect(useDocuments.getState().docs).toHaveLength(0);
    });
  });
});

describe("commands on the document", () => {
  it("hold back from a menu or a key while a field has the keyboard, but not from the toolbar", async () => {
    await useDocuments.getState().openFile("/w/a.md");
    const exec = vi.fn();
    const id = useDocuments.getState().activeId!;
    const off = registerEditor(id, useDocuments.getState().docs[0]!.view, { exec, focus: vi.fn(), flush: vi.fn() } as unknown as EditorHandle);
    await render(<input aria-label="elsewhere" />);
    await act(async () => $("input").focus());
    runCommand("bold");
    expect(exec).not.toHaveBeenCalled();
    runCommand("bold", "toolbar");
    expect(exec).toHaveBeenCalledWith({ type: "bold" });
    await act(async () => $("input").blur());
    runCommand("heading_2");
    expect(exec).toHaveBeenLastCalledWith({ type: "heading", level: 2 });
    off();
  });
});

describe("opening a folder", () => {
  it("keeps the open folder and its tree when the new one cannot be listed", async () => {
    await useFolder.getState().openFolder("/w");
    const before = useFolder.getState().tree;
    tauri.fail.add("/gone");
    await useFolder.getState().openFolder("/gone");
    expect(useFolder.getState()).toMatchObject({ folder: "/w", tree: before, loading: false });
    expect(useUi.getState().notices.at(-1)).toMatchObject({ kind: "error", message: "Could not open folder gone: No such file or directory (w stays open)" });
  });
});

describe("messages", () => {
  it("keeps errors until dismissed, merges repeats and times information by its length", async () => {
    vi.useFakeTimers();
    try {
      const { notify } = useUi.getState();
      notify("Broken", "error");
      notify("Broken", "error");
      notify("Done");
      expect(useUi.getState().notices.map((n) => [n.message, n.count])).toEqual([["Broken", 2], ["Done", 1]]);
      vi.advanceTimersByTime(noticeDuration("Done") + 10);
      expect(useUi.getState().notices.map((n) => n.message)).toEqual(["Broken"]);
      vi.advanceTimersByTime(600_000);
      expect(useUi.getState().notices).toHaveLength(1);
      expect(noticeDuration("x".repeat(150))).toBeGreaterThan(noticeDuration("Done") + 4000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces them in live regions that are there beforehand, with a way to dismiss", async () => {
    await render(<Notices />);
    const polite = $('[aria-live="polite"]');
    const assertive = $('[aria-live="assertive"]');
    expect(polite.textContent + assertive.textContent!).toBe("");
    await act(async () => useUi.getState().notify("Could not save", "error"));
    expect(assertive.textContent).toContain("Could not save");
    await act(async () => $('[aria-label="Dismiss error"]').click());
    expect(assertive.textContent).toBe("");
    await act(async () => ["a", "b", "c", "d", "e"].forEach((m) => useUi.getState().notify(m, "error")));
    expect(all('[data-testid="notice"]')).toHaveLength(3);
    expect($('[data-testid="notices-more"]').textContent).toContain("2 earlier");
  });
});

describe("dialogs", () => {
  it("takes the focus, keeps Tab inside, closes on Escape and gives the focus back", async () => {
    document.body.insertAdjacentHTML("beforeend", "<button id=outside>outside</button>");
    $("#outside").focus();
    const close = vi.fn();
    await render(
      <Dialog label="Test" onClose={close} className="">
        <button>one</button>
        <button>two</button>
      </Dialog>,
    );
    const dialog = $('[role="dialog"]');
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement?.textContent).toBe("one");
    await press("Tab");
    expect(document.activeElement?.textContent).toBe("two");
    await press("Tab");
    expect(document.activeElement?.textContent).toBe("one");
    await press("Tab", { shiftKey: true });
    expect(document.activeElement?.textContent).toBe("two");
    await press("Escape");
    expect(close).toHaveBeenCalledTimes(1);
    await render(null);
    expect(document.activeElement?.id).toBe("outside");
  });

  it("Settings: named sections and controls, radio groups by arrow keys, a visible Close", async () => {
    useUi.getState().openSettings("general");
    await render(<SettingsDialog />);
    expect(document.activeElement?.textContent).toBe("General");
    expect(document.activeElement?.getAttribute("aria-current")).toBe("page");
    expect($('[role="dialog"]').textContent).toContain("Close esc");
    const group = $('[role="radiogroup"]');
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe("Theme");
    const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]')];
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    await act(async () => radios[0]!.focus());
    await press("ArrowRight");
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    const sw = $('[role="switch"]');
    expect(document.getElementById(sw.getAttribute("aria-labelledby")!)?.textContent).toBe("Show ignored files");
    await press("Escape");
    expect(useUi.getState().settingsOpen).toBe(false);
  });

  it("the shortcut overlay focuses its filter; Escape empties it before it closes", async () => {
    useUi.getState().toggleShortcuts();
    await render(<ShortcutOverlay />);
    const input = $<HTMLInputElement>('[aria-label="Filter shortcuts"]');
    expect(document.activeElement).toBe(input);
    const ids = all("[data-command]").map((e) => e.dataset.command);
    expect(new Set(ids).size).toBe(ids.length);
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, "focus mode");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(all("[data-command]").map((e) => e.dataset.command)).toEqual(["toggle_focus"]);
    await press("Escape");
    expect(useUi.getState().shortcutsOpen).toBe(true);
    expect(input.value).toBe("");
    await press("Escape");
    expect(useUi.getState().shortcutsOpen).toBe(false);
  });

  it("no shortcut title is listed twice, and the two columns keep the order", () => {
    const groups = shortcutGroups();
    // As the menu bar reads, then the areas without a menu, Help last.
    expect(groups.map((g) => g.group)).toEqual(["File", "Edit", "Find", "Format", "View", "Tabs", "Review and comments", "File tree", "Browser", "Agent chat", "Help"]);
    const titles = groups.flatMap((g) => g.commands.map((c) => `${g.group}/${c.title}`));
    expect(new Set(titles).size).toBe(titles.length);
    const [left, right] = splitColumns(groups);
    expect([...left, ...right]).toEqual(groups);
    expect(left.length && right.length).toBeTruthy();
    expect(filterShortcuts(groups, "⌘k").flatMap((g) => g.commands.map((c) => c.id))).toContain("insert_link");
  });
});

describe("moving between regions", () => {
  it("goes round the regions on screen", () => {
    const shown = ["rail", "sidebar", "editor", "margin", "agent"] as const;
    expect(nextRegion(shown, "editor", 1)).toBe("margin");
    expect(nextRegion(shown, "agent", 1)).toBe("rail");
    expect(nextRegion(shown, "rail", -1)).toBe("agent");
    expect(nextRegion(shown, null, 1)).toBe("rail");
    expect(nextRegion(shown, "pane", -1)).toBe("agent");
    expect([...REGIONS]).toEqual(["rail", "sidebar", "editor", "margin", "pane", "agent"]);
  });

  it("F6 covers the rail, side panel, document, margin, pane and agent line", async () => {
    useLayout.getState().setVisible("chat", true);
    useLayout.getState().setVisible("sidebar", true);
    await render(
      <>
        <nav data-panel="rail">
          <button aria-pressed="true">Files</button>
        </nav>
        <aside data-panel="sidebar">
          <div role="treeitem" tabIndex={0}>
            notes
          </div>
        </aside>
        <main data-panel="editor">
          <div data-testid="welcome">
            <button>New draft</button>
          </div>
        </main>
        <aside data-panel="margin" tabIndex={-1}>
          <button>Changes: 0</button>
        </aside>
        <aside data-panel="pane">
          <textarea data-testid="chat-input" aria-label="pane box" />
        </aside>
        <section data-panel="agent" tabIndex={-1}>
          <button>Back to one line</button>
        </section>
      </>,
    );
    await act(async () => $('[data-panel="rail"] button').focus());
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      runCommand("next_panel");
      await tick();
      seen.push((document.activeElement!.closest("[data-panel]") as HTMLElement).dataset.panel!);
    }
    expect(seen).toEqual(["sidebar", "editor", "margin", "pane", "agent", "rail"]);
    runCommand("prev_panel");
    await tick();
    expect(document.activeElement?.textContent).toBe("Back to one line");
  });
});
