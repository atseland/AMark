// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeSourcesMock, QUOTE, SRC, SRC2 } from "../features/sources/testMock";

const modes = new Map<string, string>();
const submitted: Array<Record<string, unknown>> = [];
const h = vi.hoisted(() => ({ mock: null as unknown }));

vi.mock("../features/sources/ipc", async () => {
  const { makeSourcesMock: make } = await import("../features/sources/testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});
vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  ipc: { canonicalPath: async (p: string) => p, privatePaths: async (paths: string[]) => paths.map(() => false), readFile: async () => ({ content: "", mtime_ms: 1, hash: "h" }), writeFile: async () => 2, pathKind: async () => "file", recentsAdd: async () => undefined, recentsList: async () => [], draftSave: async () => undefined },
  reviewIpc: { watchPaths: async () => undefined },
  bridgeIpc: {},
}));
vi.mock("../features/policy/ipc", () => ({
  policyIpc: { mode: async (path: string) => ({ mode: modes.get(path) ?? "direct", requested: "direct", source: "policy", rule: null, root: null, rel: null, in_git: true, policy_error: null, policy_file: null, frontmatter: null, note: null }) },
  auditIpc: {},
}));
vi.mock("../features/proposals/ipc", () => ({
  proposalsIpc: {
    submit: async (args: Record<string, unknown>) => (submitted.push(args), { created: true, proposal: { id: "p-12345678" } }),
    list: async () => [],
  },
  onProposalsChanged: async () => () => undefined,
}));

const { dispatch } = await import("./index");
const { handlers } = await import("./handlers");
const { accessDate } = await import("./citationHandlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");
const { resetSources } = await import("../features/sources/status");
const { parseCitations } = await import("../features/sources/citations");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;

const NOTES = "/proj/notes.md";
const CLAUDE = "/proj/CLAUDE.md";
const LEGAL = "/proj/legal.md";
const START = "# Notes\n\nThe tool was released in 2019.\n";
const mk = (id: string, path: string) => ({ id, kind: "file" as const, path, text: START, savedText: START, view: "source" as const, status: "ready" as const, saveError: null });
const text = (id: string) => useDocuments.getState().docs.find((d) => d.id === id)!.text;
const add = (args: Record<string, unknown>) => handlers.add_citation!({ path: NOTES, source_id: SRC, quote: QUOTE, after_text: "released in 2019.", ...args });

beforeEach(() => {
  modes.clear();
  submitted.length = 0;
  mock.reset();
  resetSources();
  mock.add(SRC, `Notes. ${QUOTE} End.`, { title: "Release notes" });
  useFolder.setState({ folder: "/proj" });
  useDocuments.setState({ docs: [mk("n", NOTES), mk("p", CLAUDE), mk("c", LEGAL)], activeId: "n" });
  modes.set(CLAUDE, "propose");
  modes.set(LEGAL, "comment");
});

describe("add_citation", () => {
  it("writes the footnote and names the label and status", async () => {
    const out = String(await add({}));
    const [c] = parseCitations(text("n"));
    expect(out).toContain(`[^${c!.label}], status verified`);
    expect(out).toMatch(/reference on line 3/);
    expect(c).toMatchObject({ source_id: SRC, quote: QUOTE, title: "Release notes", url: "https://example.org/notes", accessed: accessDate("2026-12-02T12:00:00Z") });
    expect(text("n").startsWith(`# Notes\n\nThe tool was released in 2019.[^${c!.label}]\n\n[^${c!.label}]: [Release notes]`)).toBe(true);
    expect(submitted).toEqual([]);
  });

  it("takes a line instead, and needs exactly one of the two", async () => {
    await add({ after_text: undefined, line: 3 });
    expect(parseCitations(text("n"))).toHaveLength(1);
    await expect(add({ line: 3 })).rejects.toThrow(/either after_text .* or line/);
    await expect(add({ after_text: undefined })).rejects.toThrow(/either after_text/);
  });

  it("refuses a quote that is not on the page, a short one and an unknown source, changing nothing", async () => {
    await expect(add({ quote: "Version 2.0 shipped in April 2020." })).rejects.toThrow(/not on the captured page.*Quote exactly what the page says.*get_source/);
    await expect(add({ quote: "Notes." })).rejects.toThrow(/too short.*12 characters/);
    await expect(add({ source_id: SRC2 })).rejects.toThrow(/no captured source.*capture_source/);
    await expect(add({ after_text: "not in the text" })).rejects.toThrow(/after_text was not found.*Nothing was changed/);
    expect(text("n")).toBe(START);
    expect(submitted).toEqual([]);
  });

  it("makes a proposal for a propose file, with the citation on it", async () => {
    const out = String(await add({ path: CLAUDE }));
    expect(out).toMatch(/Proposal p-12345678 created.*NOT changed/);
    expect(out).toMatch(/Citation \[\^amark-[0-9a-f]{8}\], status verified/);
    expect(text("p")).toBe(START);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ path: CLAUDE, current_text: START, author: "AMark agent", citations: [{ source_id: SRC, quote: QUOTE }], sources: ["https://example.org/notes"] });
    expect(String(submitted[0]!.reason)).toContain("Version 1.0 shipped");
    expect(parseCitations(String(submitted[0]!.content))).toHaveLength(1);
  });

  it("is refused for a comment file and outside the agent's write scope", async () => {
    await expect(add({ path: LEGAL })).rejects.toThrow(/comment mode/);
    const out = await dispatch({ tool: "add_citation", args: { path: "/elsewhere/.claude/x.md", source_id: SRC, quote: QUOTE, line: 1 } });
    expect("error" in out && out.error).toMatch(/cannot change/);
    expect(text("c")).toBe(START);
  });

  it("does not apply when the request was cancelled meanwhile", async () => {
    await expect(handlers.add_citation!({ path: NOTES, source_id: SRC, quote: QUOTE, line: 3 }, { cancelled: () => true, throwIfCancelled: () => { throw new Error("cancelled"); } })).rejects.toThrow("cancelled");
    expect(text("n")).toBe(START);
  });

  /** Runs `during` once, in the middle of the handler's last source lookup (the status). */
  function duringStatusLookup(during: () => void | Promise<void>): () => void {
    const ipc = mock.module.sourcesIpc;
    const original = ipc.lastChecks;
    let done = false;
    ipc.lastChecks = async (ids: string[]) => {
      if (!done) {
        done = true;
        await during();
      }
      return original(ids);
    };
    return () => (ipc.lastChecks = original);
  }

  it("keeps what was typed while the source was looked up", async () => {
    const restore = duringStatusLookup(() => useDocuments.getState().setText("n", `${text("n")}\nTyped meanwhile.\n`));
    try {
      const out = String(await add({}));
      const [c] = parseCitations(text("n"));
      expect(text("n")).toContain("Typed meanwhile.");
      expect(text("n")).toContain(`released in 2019.[^${c!.label}]`);
      expect(out).toContain(`[^${c!.label}]`);
    } finally {
      restore();
    }
  });

  it("keeps both of two concurrent citations", async () => {
    mock.add(SRC2, "Another page. A second quoted sentence.", { title: "Other" });
    const [a, b] = await Promise.all([add({}), add({ source_id: SRC2, quote: "A second quoted sentence.", after_text: "# Notes" })]);
    const list = parseCitations(text("n"));
    expect(list.map((c) => c.source_id).sort()).toEqual([SRC, SRC2].sort());
    for (const c of list) expect(text("n").split(`[^${c.label}]`)).toHaveLength(3);
    expect(`${a}${b}`).toContain(`[^${list[0]!.label}]`);
    expect(`${a}${b}`).toContain(`[^${list[1]!.label}]`);
  });

  it("obeys the mode the document has when it is written, not when the call came in", async () => {
    const restore = duringStatusLookup(() => void modes.set(NOTES, "propose"));
    try {
      expect(String(await add({}))).toMatch(/Proposal p-12345678 created/);
      expect(text("n")).toBe(START);
    } finally {
      restore();
    }
    modes.delete(NOTES);
    resetSources();
    const again = duringStatusLookup(() => void modes.set(NOTES, "comment"));
    try {
      await expect(add({})).rejects.toThrow(/comment mode/);
      expect(text("n")).toBe(START);
    } finally {
      again();
    }
  });

  it("refuses, changing nothing, when the place was edited away meanwhile", async () => {
    const restore = duringStatusLookup(() => useDocuments.getState().setText("n", "# Notes\n\nRewritten.\n"));
    try {
      await expect(add({})).rejects.toThrow(/after_text was not found.*Nothing was changed/);
      expect(text("n")).toBe("# Notes\n\nRewritten.\n");
    } finally {
      restore();
    }
  });

  it("propose_edit passes citations on to the proposal store", async () => {
    await handlers.propose_edit!({ path: CLAUDE, content: "x\n", reason: "r", citations: [{ source_id: SRC, quote: QUOTE }] });
    expect(submitted[0]!.citations).toEqual([{ source_id: SRC, quote: QUOTE }]);
  });
});
