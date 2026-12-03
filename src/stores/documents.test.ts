import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const drafts = new Map<string, string>();
const writes: Array<[string, string]> = [];
/** The `agentEdit` flag of every guarded write, in order. */
const agentFlags: boolean[] = [];
let failWrites = false;
let onWrite: (() => void) | null = null;
/** Spellings that resolve to the same file, like a symlink or `..` segments. */
const aliases = new Map<string, string>([
  ["/link/a.md", "/real/a.md"],
  ["/real/../real/a.md", "/real/a.md"],
]);

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => String(e),
  ipc: {
    readFile: async (p: string) => {
      if (!files.has(p)) throw { kind: "not_found", message: "missing" };
      return { content: files.get(p)!, mtime_ms: 1, hash: contentHash(files.get(p)!) };
    },
    canonicalPath: async (p: string) => aliases.get(p) ?? p,
    writeFileIfUnchanged: async (p: string, expected: string | null, c: string, allowMissing = false, agentEdit = false) => {
      const disk = files.get(p);
      if (failWrites) throw { kind: "other", message: "disk full" };
      if (disk === undefined && expected !== null && !allowMissing) throw { kind: "not_found", message: "gone" };
      onWrite?.();
      if (disk !== undefined && expected !== null && contentHash(disk) !== expected) return { written: false, hash: contentHash(disk), mtimeMs: 3 };
      writes.push([p, c]);
      agentFlags.push(agentEdit);
      files.set(p, c);
      return { written: true, hash: contentHash(c), mtimeMs: 2 };
    },
    writeFile: async (p: string, c: string) => {
      writes.push([p, c]);
      files.set(p, c);
      return 2;
    },
    draftCreate: async () => {
      const id = `d${drafts.size + 1}`;
      drafts.set(id, "");
      return { id, raw: "", updated_at: "" };
    },
    draftSave: async (id: string, raw: string) => void drafts.set(id, raw),
    draftGet: async (id: string) => (drafts.has(id) ? { id, raw: drafts.get(id)!, updated_at: "" } : null),
    draftDelete: async (id: string) => void drafts.delete(id),
    draftList: async () => [],
    recentsAdd: async () => undefined,
    recentsRemove: async () => undefined,
    recentsList: async () => [],
    saveFileDialog: async () => "/tmp/out.md",
  },
}));

const { useDocuments, isDirty, FILE_SAVE_DELAY_MS, CONFLICT_GRACE_MS, FORMATTED_MAX_CHARS } = await import("./documents");
const { contentHash } = await import("../lib/hash");
const { registerEditor } = await import("../features/editor/formatCommands");
const { withOrigin } = await import("../features/review/origin");

beforeEach(() => {
  vi.useFakeTimers();
  files.clear();
  drafts.clear();
  writes.length = 0;
  agentFlags.length = 0;
  failWrites = false;
  onWrite = null;
  useDocuments.getState().reset();
});
afterEach(() => vi.useRealTimers());

describe("documents store", () => {
  it("opens a file once and activates it", async () => {
    files.set("/a.md", "hello");
    const id1 = await useDocuments.getState().openFile("/a.md");
    const id2 = await useDocuments.getState().openFile("/a.md");
    expect(id1).toBe(id2);
    expect(useDocuments.getState().docs).toHaveLength(1);
    expect(useDocuments.getState().docs[0]?.text).toBe("hello");
  });

  it("debounces saves and coalesces rapid edits into one write", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "two");
    await vi.advanceTimersByTimeAsync(300);
    useDocuments.getState().setText(id, "three");
    expect(isDirty(useDocuments.getState().docs[0]!)).toBe(true);
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS - 1);
    expect(writes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5);
    expect(writes).toEqual([["/a.md", "three"]]);
    expect(isDirty(useDocuments.getState().docs[0]!)).toBe(false);
  });

  it("tells the backend when a save contains an agent's edit (so it is never recorded as approved)", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "typed");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 5);
    withOrigin("agent", () => useDocuments.getState().setText(id, "typed + agent"));
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 5);
    useDocuments.getState().setText(id, "typed + agent + typed");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 5);
    expect(writes.map((w) => w[1])).toEqual(["typed", "typed + agent", "typed + agent + typed"]);
    expect(agentFlags).toEqual([false, true, false]);
  });

  it("keeps the agent flag when the save is refused, and drops it when the edit is undone", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    failWrites = true;
    withOrigin("agent", () => useDocuments.getState().setText(id, "agent"));
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 5);
    failWrites = false;
    await useDocuments.getState().flush(id);
    expect(agentFlags).toEqual([true]);
    withOrigin("agent", () => useDocuments.getState().setText(id, "agent 2"));
    useDocuments.getState().setText(id, "agent"); // undone by hand before the autosave: nothing to flag
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 5);
    useDocuments.getState().setText(id, "human");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 5);
    expect(agentFlags).toEqual([true, false]);
  });

  it("flushes pending edits when a tab is closed", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "changed");
    await useDocuments.getState().close(id);
    expect(files.get("/a.md")).toBe("changed");
    expect(useDocuments.getState().docs).toHaveLength(0);
  });

  it("persists drafts and turns a draft into a file on Save As", async () => {
    const id = await useDocuments.getState().newDraft();
    useDocuments.getState().setText(id, "# Notes");
    await vi.advanceTimersByTimeAsync(400);
    expect(drafts.get(id)).toBe("# Notes");
    await useDocuments.getState().saveActive();
    const d = useDocuments.getState().docs[0]!;
    expect(d.kind).toBe("file");
    expect(d.path).toBe("/tmp/out.md");
    expect(files.get("/tmp/out.md")).toBe("# Notes");
    expect(drafts.has(id)).toBe(false);
  });

  it("deletes an empty draft on close but keeps a non-empty one", async () => {
    const a = await useDocuments.getState().newDraft();
    await useDocuments.getState().close(a);
    expect(drafts.has(a)).toBe(false);
    const b = await useDocuments.getState().newDraft();
    useDocuments.getState().setText(b, "keep me");
    await useDocuments.getState().close(b);
    expect(drafts.get(b)).toBe("keep me");
  });

  it("keys documents by canonical path: every spelling of a file is one tab", async () => {
    files.set("/real/a.md", "hello");
    const a = await useDocuments.getState().openFile("/real/a.md");
    const b = await useDocuments.getState().openFile("/link/a.md");
    const c = await useDocuments.getState().openFile("/real/../real/a.md");
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(useDocuments.getState().docs).toHaveLength(1);
    expect(useDocuments.getState().docs[0]?.path).toBe("/real/a.md");
  });

  it("opening two spellings concurrently still yields one tab", async () => {
    files.set("/real/a.md", "hello");
    const [a, b] = await Promise.all([useDocuments.getState().openFile("/real/a.md"), useDocuments.getState().openFile("/link/a.md")]);
    expect(a).toBe(b);
    expect(useDocuments.getState().docs).toHaveLength(1);
  });

  it("does not overwrite a file that changed on disk; the merged document is saved afterwards", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "mine");
    files.set("/a.md", "theirs"); // changed outside, before our autosave
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 10);
    expect(writes).toHaveLength(0);
    expect(files.get("/a.md")).toBe("theirs");
    expect(isDirty(useDocuments.getState().docs[0]!)).toBe(true);
    // the watcher's merge brings the disk text in as the new baseline and the merged text
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => ({ ...d, savedText: "theirs", text: "theirs + mine" })) }));
    await vi.advanceTimersByTimeAsync(CONFLICT_GRACE_MS + 10);
    expect(writes).toEqual([["/a.md", "theirs + mine"]]);
    expect(isDirty(useDocuments.getState().docs[0]!)).toBe(false);
  });

  it("reports an unresolved conflict and lets an explicit save overwrite", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "mine");
    files.set("/a.md", "theirs");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + CONFLICT_GRACE_MS + 50);
    expect(files.get("/a.md")).toBe("theirs");
    expect(useDocuments.getState().docs[0]?.saveError).toMatch(/changed on disk/);
    // further typing autosaves, but an autosave never overwrites the foreign change
    useDocuments.getState().setText(id, "mine, more");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 50);
    expect(files.get("/a.md")).toBe("theirs");
    await useDocuments.getState().saveActive();
    expect(files.get("/a.md")).toBe("mine, more");
    expect(useDocuments.getState().docs[0]?.saveError).toBeNull();
  });

  it("an explicit save only overwrites the disk content the user was told about", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "mine");
    files.set("/a.md", "theirs");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + CONFLICT_GRACE_MS + 50);
    expect(useDocuments.getState().docs[0]?.saveError).toMatch(/changed on disk/);
    // a newer outside write lands before the user presses Cmd-S
    files.set("/a.md", "theirs, newer");
    await useDocuments.getState().saveActive();
    expect(files.get("/a.md")).toBe("theirs, newer");
    // after a successful save/reconcile the authorisation is gone
    useDocuments.getState().setText(id, "mine again");
    files.set("/a.md", "theirs, newest");
    await useDocuments.getState().saveActive();
    expect(files.get("/a.md")).toBe("theirs, newest");
  });

  it("publishes the editors' pending text before saving", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    const un = registerEditor(id, "formatted", {
      flush: () => useDocuments.getState().setText(id, "typed just now"),
    } as never);
    await useDocuments.getState().flush(id);
    un();
    expect(files.get("/a.md")).toBe("typed just now");
  });

  it("close saves text typed during the save, and keeps the tab when saving fails", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "two");
    let first = true;
    onWrite = () => {
      if (first) {
        first = false;
        useDocuments.getState().setText(id, "two and more"); // typed while the write was in flight
      }
    };
    expect(await useDocuments.getState().close(id)).toBe(true);
    expect(files.get("/a.md")).toBe("two and more");
    expect(useDocuments.getState().docs).toHaveLength(0);

    const id2 = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id2, "unsaved");
    failWrites = true;
    expect(await useDocuments.getState().close(id2)).toBe(false);
    expect(useDocuments.getState().docs).toHaveLength(1);
    expect(useDocuments.getState().docs[0]?.text).toBe("unsaved");
  });

  it("a vanished file is not silently recreated by an autosave, but an explicit save recreates it", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    files.delete("/a.md");
    useDocuments.getState().setText(id, "two");
    await vi.advanceTimersByTimeAsync(FILE_SAVE_DELAY_MS + 20);
    expect(files.has("/a.md")).toBe(false);
    await useDocuments.getState().saveActive();
    expect(files.get("/a.md")).toBe("two");
  });

  it("flushAll reports the documents that could not be saved", async () => {
    files.set("/a.md", "one");
    const id = (await useDocuments.getState().openFile("/a.md"))!;
    useDocuments.getState().setText(id, "x");
    failWrites = true;
    const failed = await useDocuments.getState().flushAll();
    expect(failed.map((d) => d.id)).toEqual([id]);
  });
});

describe("tab order", () => {
  it("moves the active tab one step and stops at the ends", () => {
    const tab = (id: string) => ({ id, kind: "file" as const, path: `/${id}.md`, text: "", savedText: "", view: "formatted" as const, status: "ready" as const, saveError: null });
    useDocuments.setState({ docs: [tab("a"), tab("b"), tab("c")], activeId: "a" });
    const order = () => useDocuments.getState().docs.map((d) => d.id).join("");
    useDocuments.getState().moveActive(-1);
    expect(order()).toBe("abc");
    useDocuments.getState().moveActive(1);
    useDocuments.getState().moveActive(1);
    useDocuments.getState().moveActive(1);
    expect(order()).toBe("bca");
    expect(useDocuments.getState().activeId).toBe("a");
  });
});


describe("documents too large for the Formatted view", () => {
  it("open in Source, and switching to Formatted is refused", async () => {
    files.set("/big.md", "x".repeat(FORMATTED_MAX_CHARS + 1));
    files.set("/small.md", "small\n");
    const big = (await useDocuments.getState().openFile("/big.md", { view: "formatted" }))!;
    const small = (await useDocuments.getState().openFile("/small.md", { view: "formatted" }))!;
    const view = (id: string) => useDocuments.getState().docs.find((d) => d.id === id)!.view;
    expect(view(big)).toBe("source");
    expect(view(small)).toBe("formatted");
    useDocuments.getState().setView(big, "formatted");
    useDocuments.getState().toggleView(big);
    expect(view(big)).toBe("source");
    useDocuments.getState().toggleView(small);
    expect(view(small)).toBe("source");
  });
});
