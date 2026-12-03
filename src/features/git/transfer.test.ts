import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = new Map<string, string>();
const log: string[] = [];
let writeFails = false;

vi.mock("../../lib/ipc", () => ({
  errorMessage: (e: unknown) => String((e as { message?: string })?.message ?? e),
  ipc: {
    canonicalPath: async (p: string) => p,
    pathKind: async (p: string) => (disk.has(p) ? "file" : "missing"),
    readFile: async (p: string) => ({ content: disk.get(p)! }),
    recentsAdd: async () => undefined,
    recentsList: async () => [],
    writeFileIfUnchanged: async (p: string, _hash: string, content: string, allowMissing: boolean) => {
      if (writeFails || (!disk.has(p) && !allowMissing)) throw { kind: "other", message: `cannot write ${p}` };
      disk.set(p, content);
      log.push(`write ${p}`);
      return { written: true };
    },
    draftCreate: async () => ({ id: "draft1" }),
    draftSave: async (_id: string, raw: string) => void log.push(`draft ${raw}`),
  },
}));
vi.mock("../review/service", () => ({ flushReview: async (id: string) => void log.push(`review ${id.length > 0}`) }));
vi.mock("../review/auditService", () => ({ refreshAudit: async () => void log.push("audit") }));
vi.mock("../review/store", () => ({ getReview: () => ({ audit: null }), patchReview: (_id: string, p: { path?: string }) => void log.push(`patch ${p.path}`) }));
vi.mock("../review/reasons", () => ({ moveAgentReasons: (a: string, b: string) => void log.push(`reasons ${a} ${b}`) }));
vi.mock("../proposals/store", () => ({ refreshProposals: async () => undefined, refreshStatus: async () => null }));
vi.mock("../versions/store", () => ({ loadVersions: async () => [] }));
vi.mock("./store", () => ({ scheduleRefresh: () => undefined }));
vi.mock("../../stores/folder", () => ({ useFolder: { getState: () => ({ refreshTree: async () => undefined, loadRecents: async () => undefined, folder: null }) } }));
vi.mock("../../stores/settings", () => ({ useSettings: { getState: () => ({ prefs: { default_view: "source" } }) } }));
vi.mock("../editor/formatCommands", () => ({ flushEditors: () => undefined }));

const { prepareTransfer, followTransfer } = await import("./transfer");
const { useDocuments } = await import("../../stores/documents");

const doc = (id: string, path: string, text: string, savedText = text) => ({ id, kind: "file" as const, path, text, savedText, view: "source" as const, status: "ready" as const, saveError: null });

beforeEach(() => {
  useDocuments.getState().reset();
  disk.clear();
  log.length = 0;
  writeFails = false;
});

describe("amark cp / mv with the app running", () => {
  it("saves the open files and their review state first, and refuses when it cannot", async () => {
    disk.set("/w/a.md", "old\n");
    useDocuments.setState({ docs: [doc("a", "/w/a.md", "typed\n", "old\n")], activeId: "a" });
    await prepareTransfer("/w/a.md", "/w/b.md");
    expect(disk.get("/w/a.md")).toBe("typed\n");
    expect(log).toEqual(["write /w/a.md", "review true"]);
    useDocuments.setState({ docs: [doc("a", "/w/a.md", "more\n", "typed\n")] });
    writeFails = true;
    await expect(prepareTransfer("/w/a.md", "/w/b.md")).rejects.toThrow("could not be saved");
  });

  it("moves the open tab with the file and writes text typed meanwhile to the new path", async () => {
    disk.set("/w/b.md", "text\n");
    useDocuments.setState({ docs: [{ ...doc("a", "/w/a.md", "text plus\n", "text\n"), saveError: "gone" }], activeId: "a" });
    await followTransfer("move", "/w/a.md", "/w/b.md");
    const d = useDocuments.getState().docs;
    expect(d.map((x) => [x.id, x.path, x.saveError])).toEqual([["a", "/w/b.md", null]]);
    expect(disk.get("/w/b.md")).toBe("text plus\n");
    expect(disk.has("/w/a.md")).toBe(false);
    expect(log).toContain("patch /w/b.md");
    expect(log).toContain("reasons /w/a.md /w/b.md");
  });

  it("replaces the tab of an overwritten file and keeps unsaved text of it as a draft", async () => {
    disk.set("/w/b.md", "from a\n");
    useDocuments.setState({ docs: [doc("b", "/w/b.md", "b typed\n", "b\n"), doc("a", "/w/a.md", "from a\n"), doc("c", "/w/c.md", "c\n")], activeId: "b" });
    await followTransfer("move", "/w/a.md", "/w/b.md");
    expect(useDocuments.getState().docs.map((x) => [x.id, x.path, x.text])).toEqual([["a", "/w/b.md", "from a\n"], ["c", "/w/c.md", "c\n"]]);
    expect(useDocuments.getState().activeId).toBe("a");
    expect(log).toContain("draft b typed\n");
    expect(disk.get("/w/b.md")).toBe("from a\n");
  });

  it("reloads a file replaced by a copy in the same place", async () => {
    disk.set("/w/a.md", "from a\n");
    disk.set("/w/b.md", "from a\n");
    useDocuments.setState({ docs: [doc("b", "/w/b.md", "b\n"), doc("c", "/w/c.md", "c\n")], activeId: "c" });
    await followTransfer("copy", "/w/a.md", "/w/b.md");
    const s = useDocuments.getState();
    expect(s.docs.map((x) => [x.path, x.text])).toEqual([["/w/b.md", "from a\n"], ["/w/c.md", "c\n"]]);
    expect(s.activeId).toBe("c");
    expect(log.some((l) => l.startsWith("write"))).toBe(false);
  });

  it("does nothing for a move that did not happen", async () => {
    disk.set("/w/a.md", "a\n");
    disk.set("/w/b.md", "b\n");
    useDocuments.setState({ docs: [doc("a", "/w/a.md", "a\n")], activeId: "a" });
    await expect(followTransfer("move", "/w/a.md", "/w/b.md")).rejects.toThrow("still there");
    await expect(followTransfer("move", "/w/a.md", "/w/nope.md")).rejects.toThrow("not there");
    expect(useDocuments.getState().docs[0]!.path).toBe("/w/a.md");
  });
});
