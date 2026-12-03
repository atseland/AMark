/**
 * AMark's own data (captured pages, approval store, database, logs, token files) is out of reach of
 * every agent tool that takes a path or works on a document. Which paths those are is Rust's call
 * (`private_data.rs`); here the question is that every way in asks it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const DATA = "/home/me/Library/Application Support/com.atseland.amark";
const TEXT = `${DATA}/sources/src_0123456789abcdef/text.txt`;
const SECRET = "Your balance is 1000 kroner today.";

const files = new Map<string, string>();
const h = vi.hoisted(() => ({ reads: [] as string[], searched: [] as unknown[][], listed: [] as unknown[][], broken: false }));

vi.mock("../features/policy/ipc", () => ({
  policyIpc: {
    mode: async () => ({ mode: "direct", requested: "direct", source: "default", rule: null, root: null, rel: null, in_git: false, policy_error: null, policy_file: null, frontmatter: null, note: null }),
    setMode: async () => undefined,
  },
  auditIpc: { summary: async () => ({ trusted: true, root: null, files: [] }) },
}));

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  ipc: {
    readFile: async (p: string) => {
      h.reads.push(p);
      if (!files.has(p)) throw { kind: "not_found", message: `missing ${p}` };
      return { content: files.get(p)!, mtime_ms: 1 };
    },
    writeFile: async () => 2,
    pathKind: async (p: string) => (files.has(p) ? "file" : "missing"),
    canonicalPath: async (p: string) => p.replace(/^\/proj\/shortcut/, DATA),
    privatePaths: async (paths: string[]) => {
      if (h.broken) throw new Error("no backend");
      return paths.map((p) => p.replace(/^file:\/\//, "").startsWith(DATA));
    },
    listDirTree: async (...a: unknown[]) => {
      h.listed.push(a);
      return { root: { name: "proj", path: "/proj", is_dir: true, children: [] }, truncated: false, node_count: 0 };
    },
    recentsAdd: async () => undefined,
    recentsRemove: async () => undefined,
    recentsList: async () => [],
    draftList: async () => [],
    draftSave: async () => undefined,
  },
  searchIpc: {
    names: async (...a: unknown[]) => {
      h.searched.push(a);
      return [];
    },
    text: async (...a: unknown[]) => {
      h.searched.push(a);
      return { files: [], summary: { matches: 0, files: 0, truncated: false } };
    },
  },
  reviewIpc: {
    snapshotList: async () => [{ id: 3, name: null, cause: "manual", inserted_at: "t", size: 1 }],
    snapshotGet: async (id: number) => ({ id, name: null, cause: "manual", inserted_at: "t", size: 1, content: id === 3 ? "this document's version" : SECRET }),
  },
  imageIpc: {
    import: async () => {
      throw new Error("must not be reached");
    },
  },
  exportIpc: {
    status: async () => {
      throw new Error("must not be reached");
    },
  },
  gitIpc: {},
}));

const { dispatch } = await import("./index");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");

const tab = (id: string, path: string, text: string) => ({ id, kind: "file" as const, path, text, savedText: text, view: "source" as const, status: "ready" as const, saveError: null });

beforeEach(() => {
  files.clear();
  files.set(TEXT, SECRET);
  files.set("/proj/a.md", "# Title\n\nHello world\n");
  h.reads.length = 0;
  h.searched.length = 0;
  h.listed.length = 0;
  h.broken = false;
  useFolder.setState({ folder: "/proj" });
  useDocuments.setState({ docs: [tab("d1", "/proj/a.md", files.get("/proj/a.md")!)], activeId: "d1" });
});

const refused = async (tool: string, args: Record<string, unknown>) => {
  const out = await dispatch({ tool, args });
  expect(out, `${tool} ${JSON.stringify(args)}`).toHaveProperty("error");
  const error = (out as { error: string }).error;
  expect(error, tool).toMatch(/AMark's own private data .* or a folder where Claude Code, Codex or Gemini CLI keeps its sign-in and settings/);
  expect(JSON.stringify(out)).not.toContain("balance");
};

describe("the agent's tools and AMark's own data", () => {
  it("no tool that takes a path reads, opens, lists, searches or writes there", async () => {
    for (const [tool, args] of [
      ["read_document", { path: TEXT }],
      ["read_document", { path: "/proj/shortcut/sources/src_0123456789abcdef/text.txt" }],
      ["open_document", { path: TEXT }],
      ["find_in_document", { path: TEXT, query: "balance" }],
      ["get_outline", { path: TEXT }],
      ["list_files", { path: DATA }],
      ["search_files", { query: "balance", folder: DATA }],
      ["list_comments", { path: TEXT }],
      ["list_changes", { path: TEXT }],
      ["list_versions", { path: TEXT }],
      ["edit_document", { path: TEXT, old_string: "1000", new_string: "1" }],
      ["insert_text", { path: TEXT, text: "x" }],
      ["propose_edit", { path: TEXT, old_string: "1000", new_string: "1", reason: "r" }],
      ["list_decisions", { path: TEXT }],
      ["git_show", { path: TEXT, rev: "HEAD" }],
      ["insert_image", { source: `${DATA}/sources/src_0123456789abcdef/shot.png` }],
      ["insert_image", { source: `file://${DATA}/sources/src_0123456789abcdef/shot.png` }],
      ["export_document", { format: "html", output: `${DATA}/policy.json` }],
      ["cli_show", { path: TEXT }],
      ["cli_open", { targets: [{ path: TEXT }] }],
    ] as const) {
      await refused(tool, args);
    }
    expect(h.reads).toEqual([]);
    expect(h.searched).toEqual([]);
    expect(useDocuments.getState().docs.map((d) => d.path)).toEqual(["/proj/a.md"]);
  });

  it("a tab on such a file, which only the user can have opened, is closed to the agent too", async () => {
    useDocuments.setState({ docs: [tab("d1", "/proj/a.md", "x"), tab("d2", TEXT, SECRET)], activeId: "d2" });
    for (const [tool, args] of [
      ["read_document", {}],
      ["read_document", { path: "d2" }],
      ["get_selection", {}],
      ["find_in_document", { query: "balance" }],
      ["get_outline", { path: "d2" }],
      ["export_document", { format: "html" }],
      ["cli_review", {}],
      ["git_status", {}],
    ] as const) {
      await refused(tool, args);
    }
    const state = await dispatch({ tool: "get_ui_state", args: {} });
    expect(state).toHaveProperty("result");
    expect(JSON.stringify(state)).not.toContain("balance");
  });

  it("an open folder inside it is not listed or searched either", async () => {
    useFolder.setState({ folder: `${DATA}/sources` });
    useDocuments.setState({ docs: [], activeId: null });
    await refused("list_files", {});
    await refused("search_files", { query: "balance" });
  });

  it("listing and searching ask the backend to leave such folders out", async () => {
    await dispatch({ tool: "list_files", args: {} });
    await dispatch({ tool: "search_files", args: { query: "balance" } });
    await dispatch({ tool: "search_files", args: { query: "balance", names_only: true } });
    expect(h.listed[0]!.at(-1)).toBe(true);
    expect(h.searched.map((a) => a.at(-1))).toEqual([true, true]);
  });

  it("is refused when the question cannot be answered", async () => {
    h.broken = true;
    const out = await dispatch({ tool: "read_document", args: { path: "/proj/b.md" } });
    expect(out).toHaveProperty("error");
    expect(h.reads).toEqual([]);
  });

  it("a version number fetches nothing but this document's own versions", async () => {
    // set_baseline waits for the document's review state: give it one, so the refusal tested is the version check.
    const { useReview } = await import("../features/review/store");
    const text = files.get("/proj/a.md")!;
    useReview.setState({ byDoc: { d1: { docId: "d1", path: "/proj/a.md", baseline: text, origin: { kind: "file", ref: null, label: null }, lanes: { runs: [{ len: text.length, lane: "base" }], tombs: [] }, changes: [], focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } as never } });
    expect(JSON.stringify(await dispatch({ tool: "show_version", args: { id: 3 } }))).toContain("this document's version");
    for (const [tool, args] of [["show_version", { id: 4 }], ["restore_version", { id: 4 }], ["set_baseline", { version_id: 4 }]] as const) {
      const out = await dispatch({ tool, args });
      expect(JSON.stringify(out), tool).not.toContain("balance");
      expect((out as { error?: string }).error, tool).toMatch(/has no saved version 4/);
    }
  });

  it("everything else works as before", async () => {
    expect(await dispatch({ tool: "read_document", args: {} })).toHaveProperty("result");
    expect(await dispatch({ tool: "read_document", args: { path: "/proj/a.md" } })).toHaveProperty("result");
    expect(await dispatch({ tool: "get_ui_state", args: {} })).toHaveProperty("result");
  });
});
