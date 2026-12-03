import { beforeEach, describe, expect, it, vi } from "vitest";

const canon = new Map<string, string>([["/link/a.md", "/real/a.md"]]);
vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  ipc: { canonicalPath: async (p: string) => canon.get(p) ?? p, privatePaths: async (paths: string[]) => paths.map(() => false) },
  bridgeIpc: {},
}));

const { dispatch, cancelRequest, isCancelled } = await import("./index");
const { useDocuments } = await import("../stores/documents");

beforeEach(() => useDocuments.getState().reset());

describe("ui bridge dispatch", () => {
  it("returns the handler result", async () => {
    const out = await dispatch({ tool: "t", args: { a: 1 } }, { t: (a) => ({ got: a }) });
    expect(out).toEqual({ result: { got: { a: 1 } } });
  });
  it("awaits async handlers", async () => {
    expect(await dispatch({ tool: "t", args: {} }, { t: async () => "done" })).toEqual({ result: "done" });
  });
  it("turns thrown errors into error answers", async () => {
    const out = await dispatch(
      { tool: "t", args: {} },
      {
        t: () => {
          throw new Error("old_string not found");
        },
      },
    );
    expect(out).toEqual({ error: "old_string not found" });
  });
  it("reports unknown tools", async () => {
    const out = await dispatch({ tool: "nope", args: {} }, {});
    expect("error" in out && out.error).toContain("no UI handler");
  });

  it("refuses a writing tool aimed at a file the agent may not change before the handler (and so before the file is opened)", async () => {
    let ran = 0;
    const table = { edit_document: () => void ran++, insert_text: () => void ran++, read_document: () => "text" };
    canon.set("/proj/link.md", "/home/me/.ssh/config.md"); // a link inside the folder that ends up outside
    const { useFolder } = await import("../stores/folder");
    useFolder.setState({ folder: "/proj" });
    for (const path of ["/home/me/.zshrc", "/home/me/notes.md", "/proj/.git/hooks/x.md", "/proj/link.md"]) {
      const out = await dispatch({ tool: "edit_document", args: { path } }, table);
      expect("error" in out && out.error, path).toMatch(/cannot change/);
    }
    expect(ran).toBe(0);
    expect(useDocuments.getState().docs).toEqual([]);
    // In scope, or not a writing tool: the handler runs.
    expect(await dispatch({ tool: "insert_text", args: { path: "/proj/a.md" } }, table)).toEqual({ result: undefined });
    expect(await dispatch({ tool: "read_document", args: { path: "/home/me/.zshrc" } }, table)).toEqual({ result: "text" });
    expect(ran).toBe(1);
    useFolder.setState({ folder: null });
  });

  it("canonicalises the path argument before any handler sees it", async () => {
    const seen: unknown[] = [];
    await dispatch({ tool: "t", args: { path: "/link/a.md" } }, { t: (a) => void seen.push(a.path) });
    await dispatch({ tool: "t", args: { path: "/other.md" } }, { t: (a) => void seen.push(a.path) });
    expect(seen).toEqual(["/real/a.md", "/other.md"]);
  });

  it("passes tab ids and draft references through untouched", async () => {
    useDocuments.setState({
      docs: [{ id: "tab-1", kind: "draft", path: null, text: "", savedText: "", view: "formatted", status: "ready", saveError: null }],
      activeId: "tab-1",
    });
    const seen: unknown[] = [];
    await dispatch({ tool: "t", args: { path: "tab-1" } }, { t: (a) => void seen.push(a.path) });
    await dispatch({ tool: "t", args: { path: "draft:abc" } }, { t: (a) => void seen.push(a.path) });
    expect(seen).toEqual(["tab-1", "draft:abc"]);
  });
});

describe("ui bridge cancellation", () => {
  it("a cancel that arrives while the handler runs stops it before it commits", async () => {
    let committed = false;
    const out = await dispatch(
      { id: "r1", tool: "edit", args: {} },
      {
        edit: async (_a, ctx) => {
          await new Promise((r) => setTimeout(r, 10)); // slow: opening the document
          cancelRequest("r1"); // Rust timed out meanwhile
          ctx?.throwIfCancelled();
          committed = true;
        },
      },
    );
    expect(committed).toBe(false);
    expect("error" in out && out.error).toContain("cancelled");
  });

  it("a cancel that arrives before the request starts means it never runs", async () => {
    cancelRequest("r2");
    let ran = false;
    const out = await dispatch({ id: "r2", tool: "edit", args: {} }, { edit: () => void (ran = true) });
    expect(ran).toBe(false);
    expect("error" in out).toBe(true);
  });

  it("forgets the id when the request is done and does not affect other requests", async () => {
    cancelRequest("r3");
    await dispatch({ id: "r3", tool: "t", args: {} }, { t: () => undefined });
    expect(isCancelled("r3")).toBe(false);
    const out = await dispatch({ id: "r4", tool: "t", args: {} }, { t: (_a, ctx) => ctx?.cancelled() });
    expect(out).toEqual({ result: false });
  });
});
