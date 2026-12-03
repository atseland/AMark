// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>([
  ["/w/b.md", "# B\n\ntext\n\n## Deep part\n"],
  ["/home/me/private/keys.md", "secret\n"],
  ["/w/sub/inside.md", "inside\n"],
]);
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: async () => false }));
vi.mock("../../lib/ipc", () => ({
  errorMessage: (e: unknown) => String(e),
  ipc: {
    pathKind: async (p: string) => (files.has(p) ? "file" : "missing"),
    canonicalPath: async (p: string) => p,
    readFile: async (p: string) => ({ content: files.get(p)!, mtime_ms: 1, hash: "h" }),
    recentsAdd: async () => undefined,
    recentsRemove: async () => undefined,
    recentsList: async () => [],
    prefsSet: async () => ({}),
  },
}));

const { useDocuments } = await import("../../stores/documents");
const { useUi } = await import("../../stores/ui");
const { registerEditor } = await import("../editor/formatCommands");
const { followLink, leavesWorkspace, revealHeading, setConfirmOutside } = await import("./follow");
const { useFolder } = await import("../../stores/folder");
const { installFormattedLinkClicks } = await import("./clicks");

const revealed: Array<[string, number, number]> = [];
function fakeEditor(id: string) {
  registerEditor(id, "formatted", {
    flush: () => undefined,
    focus: () => undefined,
    revealLine: () => undefined,
    outline: { reveal: (i: number, line: number) => void revealed.push([id, i, line]), subscribe: () => () => undefined },
  } as never);
}

const doc = (id: string, path: string | null, text: string) => ({ id, kind: path ? ("file" as const) : ("draft" as const), path, text, savedText: text, view: "formatted" as const, status: "ready" as const, saveError: null });

beforeEach(() => {
  revealed.length = 0;
  useUi.setState({ notices: [] });
  useDocuments.setState({ docs: [doc("a", "/w/a.md", "# A\n\n## Two\n"), doc("z", "/w/z.md", "z")], activeId: "a" });
  fakeEditor("a");
});

describe("links that leave what the user opened", () => {
  const asked: string[] = [];
  let answer = false;
  beforeEach(() => {
    asked.length = 0;
    answer = false;
    useFolder.setState({ folder: null });
    setConfirmOutside(async (path) => {
      asked.push(path);
      return answer;
    });
  });

  it("knows what is inside: the open folder, the document's own folder, open files", () => {
    expect(leavesWorkspace("/w/sub/x.md", "/w/a.md", null, [])).toBe(false);
    expect(leavesWorkspace("/proj/docs/x.md", "/proj/notes/a.md", "/proj", [])).toBe(false);
    expect(leavesWorkspace("/else/x.md", "/w/a.md", "/proj", ["/else/x.md"])).toBe(false);
    expect(leavesWorkspace("/home/me/private/keys.md", "/w/a.md", null, [])).toBe(true);
    expect(leavesWorkspace("/proj/notes/x.md", "/proj/notes/deep/a.md", null, [])).toBe(true);
    expect(leavesWorkspace("/w-other/x.md", "/w/a.md", "/w", [])).toBe(true);
  });

  it("asks, shows the real path, and does not open on Cancel", async () => {
    await followLink("a", "../home/me/private/keys.md");
    expect(asked).toEqual(["/home/me/private/keys.md"]);
    expect(useDocuments.getState().docs.some((d) => d.path === "/home/me/private/keys.md")).toBe(false);
  });

  it("opens after the user said yes", async () => {
    answer = true;
    await followLink("a", "/home/me/private/keys.md");
    expect(asked).toEqual(["/home/me/private/keys.md"]);
    expect(useDocuments.getState().docs.some((d) => d.path === "/home/me/private/keys.md")).toBe(true);
  });

  it("does not ask for files next to or below the document", async () => {
    await followLink("a", "sub/inside.md");
    expect(asked).toEqual([]);
    expect(useDocuments.getState().docs.some((d) => d.path === "/w/sub/inside.md")).toBe(true);
  });
});

describe("following links", () => {
  it("scrolls to a heading of the same document", async () => {
    await followLink("a", "#two");
    expect(revealed).toEqual([["a", 1, 3]]);
  });

  it("says when there is no such heading", async () => {
    expect(await revealHeading("a", "three")).toBe(false);
    expect(useUi.getState().notices[0]?.message).toContain("#three");
  });

  it("opens another document next to the current tab and goes to its heading", async () => {
    const done = followLink("a", "b.md#deep-part");
    await vi.waitFor(() => expect(useDocuments.getState().docs.some((d) => d.path === "/w/b.md" && d.status === "ready")).toBe(true));
    const id = useDocuments.getState().activeId!;
    fakeEditor(id);
    await done;
    expect(useDocuments.getState().docs.map((d) => d.path)).toEqual(["/w/a.md", "/w/b.md", "/w/z.md"]);
    expect(revealed).toEqual([[id, 1, 5]]);
  });

  it("does not open a missing file, and ignores web links", async () => {
    await followLink("a", "gone.md");
    expect(useUi.getState().notices[0]?.message).toContain("gone.md");
    await followLink("a", "https://example.com/");
    expect(useDocuments.getState().docs).toHaveLength(2);
  });
});

describe("clicks in the Formatted view", () => {
  function setup() {
    document.body.innerHTML =
      '<div id="root"><div class="ProseMirror"><p><a id="in" href="#two">x</a> <a id="web" href="https://e.example">w</a></p></div><div class="milkdown-link-preview"><a id="tip" href="b.md">b.md</a></div></div>';
    const follow = vi.fn();
    installFormattedLinkClicks(document.getElementById("root")!, follow);
    const send = (id: string, type: string, init: MouseEventInit = {}) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
      document.getElementById(id)!.dispatchEvent(e);
      return e;
    };
    return { follow, send };
  }

  it("a plain click on a link is left to the editor, Mod-click follows", () => {
    const { follow, send } = setup();
    expect(send("in", "click").defaultPrevented).toBe(false);
    expect(follow).not.toHaveBeenCalled();
    expect(send("in", "mousedown", { metaKey: true }).defaultPrevented).toBe(true);
    send("in", "click", { metaKey: true });
    expect(follow).toHaveBeenCalledExactlyOnceWith("#two");
  });

  it("the address in the hover tooltip follows on a plain click; web links are not taken over", () => {
    const { follow, send } = setup();
    expect(send("tip", "click").defaultPrevented).toBe(true);
    expect(follow).toHaveBeenCalledExactlyOnceWith("b.md");
    expect(send("web", "click", { metaKey: true }).defaultPrevented).toBe(false);
    expect(follow).toHaveBeenCalledTimes(1);
  });
});
