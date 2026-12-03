import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const exportRun = vi.fn(async (req: { output: string; format: string }) => ({ path: req.output, format: req.format, warnings: [], skipped: [], bytes: 10 }));
let tools = { pandoc: { path: "/bin/pandoc", version: "pandoc 3" }, typst: { path: "/bin/typst", version: "typst 0" }, install_hint: "Install them with: brew install pandoc typst" };

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  ipc: {
    readFile: async (p: string) => {
      if (!files.has(p)) throw { kind: "not_found", message: `missing ${p}` };
      return { content: files.get(p)!, mtime_ms: 1 };
    },
  },
  searchIpc: {
    names: async (_root: string, q: string) => [{ path: "/proj/docs/guide.md", rel: "docs/guide.md", score: 1, positions: [], q }],
    text: async () => ({
      files: [{ path: "/proj/a.md", rel: "a.md", count: 2, matches: [{ line: 3, text: "  a needle  ", ranges: [[4, 10]] }] }],
      summary: { files: 1, matches: 2, files_scanned: 3, truncated: false, cancelled: false },
    }),
  },
  exportIpc: { status: async () => tools, run: (r: { output: string; format: string }) => exportRun(r) },
}));

const { m3bHandlers: h } = await import("./m3bHandlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");

beforeEach(() => {
  files.clear();
  exportRun.mockClear();
  tools = { pandoc: { path: "/bin/pandoc", version: "pandoc 3" }, typst: { path: "/bin/typst", version: "typst 0" }, install_hint: "Install them with: brew install pandoc typst" };
  useFolder.setState({ folder: "/proj" });
  const text = "# Title\n\nHello Needle and needle\n\n## Part\n\nmore needle\n";
  useDocuments.setState({
    docs: [{ id: "d1", kind: "file", path: "/proj/a.md", text, savedText: text, view: "source", status: "ready", saveError: null }],
    activeId: "d1",
  });
});

describe("find_in_document", () => {
  it("finds matches in the unsaved text with line and column", async () => {
    const r = (await h.find_in_document!({ query: "needle" })) as { total: number; matches: Array<{ line: number; column: number; match: string }> };
    expect(r.total).toBe(3);
    expect(r.matches.map((m) => [m.line, m.column, m.match])).toEqual([
      [3, 7, "Needle"],
      [3, 18, "needle"],
      [7, 6, "needle"],
    ]);
  });
  it("honours flags, max_results and reads closed files from disk", async () => {
    const r = (await h.find_in_document!({ query: "needle", case_sensitive: true, max_results: 1 })) as { total: number; shown: number };
    expect([r.total, r.shown]).toEqual([2, 1]);
    files.set("/proj/b.md", "xx needle");
    const b = (await h.find_in_document!({ query: "needle", path: "b.md" })) as { total: number };
    expect(b.total).toBe(1);
  });
  it("reports bad regexes and missing query", async () => {
    await expect(h.find_in_document!({ query: "(", regex: true })).rejects.toThrow(/regular expression/i);
    await expect(h.find_in_document!({})).rejects.toThrow(/query/);
  });
});

describe("get_outline", () => {
  it("lists headings with depth limit", async () => {
    const r = (await h.get_outline!({})) as { headings: Array<{ level: number; text: string; line: number }> };
    expect(r.headings).toEqual([
      { level: 1, text: "Title", line: 1 },
      { level: 2, text: "Part", line: 5 },
    ]);
    const shallow = (await h.get_outline!({ max_depth: 1 })) as { headings: unknown[] };
    expect(shallow.headings).toHaveLength(1);
  });
});

describe("search_files", () => {
  it("returns matching lines grouped by file, or fuzzy names", async () => {
    const r = (await h.search_files!({ query: "needle" })) as { results: Array<{ file: string; lines: Array<{ line: number; text: string }> }> };
    expect(r.results[0]).toMatchObject({ file: "a.md", lines: [{ line: 3, text: "a needle" }] });
    const n = (await h.search_files!({ query: "gde", names_only: true })) as { files: string[] };
    expect(n.files).toEqual(["docs/guide.md"]);
  });
  it("needs a folder", async () => {
    useFolder.setState({ folder: null });
    await expect(h.search_files!({ query: "x" })).rejects.toThrow(/folder/i);
  });
});

describe("export_document", () => {
  it("writes next to the document by default", async () => {
    const r = (await h.export_document!({ format: "docx" })) as { output: string };
    expect(r.output).toBe("/proj/a.docx");
    expect(exportRun).toHaveBeenCalledWith(expect.objectContaining({ includeComments: true, includeTrackChanges: true, resourceDir: "/proj" }));
  });
  it("says to brew install when pandoc or typst is missing", async () => {
    tools = { ...tools, typst: { path: null as never, version: null as never } };
    await expect(h.export_document!({ format: "pdf" })).rejects.toThrow(/brew install pandoc typst/);
    await expect(h.export_document!({ format: "docx" })).resolves.toBeTruthy();
    await expect(h.export_document!({ format: "rtf" })).rejects.toThrow(/format/);
  });
});
