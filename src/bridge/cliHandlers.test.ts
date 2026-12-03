import { beforeEach, describe, expect, it, vi } from "vitest";

const snapshots = new Map<number, { id: number; name: string | null; cause: string; inserted_at: string; size: number; content: string }>();
let gitFail = false;
const commits = [
  { hash: "bbbb2222", short: "bbbb222", author: "A", date: "2026-03-02T10:00:00+00:00", subject: "second", path: "a.md" },
  { hash: "aaaa1111", short: "aaaa111", author: "A", date: "2026-03-01T10:00:00+00:00", subject: "first", path: "a.md" },
];
const blobs: Record<string, string> = { HEAD: "# T\n\nB\n", "HEAD~1": "# T\n\nA\n" };

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  ipc: {
    pathKind: async (p: string) => (p === "/proj/gone.md" ? "missing" : "file"),
    recentsList: async () => [
      { path: "/proj/a.md", kind: "file", opened_at: "2026-03-02" },
      { path: "/proj/old.md", kind: "file", opened_at: "2026-03-01" },
      { path: "/proj/gone.md", kind: "file", opened_at: "2026-02-01" },
    ],
  },
  reviewIpc: {
    snapshotList: async () => [...snapshots.values()].map(({ content: _c, ...m }) => m),
    snapshotGet: async (id: number) => snapshots.get(id)!,
  },
}));
vi.mock("../features/git/ipc", () => ({
  gitIpc: {
    log: async () => {
      if (gitFail) throw { kind: "other", message: "git exploded" };
      return { root: "/proj", commits };
    },
    show: async (_p: string, rev: string) => {
      if (!(rev in blobs)) throw { kind: "not_found", message: `'${rev}' is not a commit` };
      return { rev, hash: "h" + rev, short: "abc1234", subject: "subject", date: "2026-03-01", path: "a.md", content: blobs[rev]! };
    },
  },
}));

const { cliHandlers: h, resolveRef } = await import("./cliHandlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");

const TEXT = "# T\n\nB changed\n";

beforeEach(() => {
  gitFail = false;
  snapshots.clear();
  snapshots.set(7, { id: 7, name: "draft one", cause: "manual", inserted_at: "2026-03-01T12:00:00Z", size: 10, content: "# T\n\nOld\n" });
  useFolder.setState({ folder: "/proj" });
  useDocuments.setState({
    docs: [{ id: "d1", kind: "file", path: "/proj/a.md", text: TEXT, savedText: TEXT, view: "source", status: "ready", saveError: null }],
    activeId: "d1",
  });
});

describe("refs", () => {
  const d = () => ({ ...useDocuments.getState().docs[0]!, path: "/proj/a.md" });
  it("resolves current, versions (7 and v7) and git revisions", async () => {
    expect((await resolveRef(d(), "current")).text).toBe(TEXT);
    expect((await resolveRef(d(), "7")).text).toBe("# T\n\nOld\n");
    expect((await resolveRef(d(), "v7")).ref).toBe("v7");
    const g = await resolveRef(d(), "git:HEAD~1");
    expect(g.text).toBe("# T\n\nA\n");
    expect(g.ref).toBe("git:HEAD~1");
  });
  it("explains unknown refs, missing versions and bad commits", async () => {
    await expect(resolveRef(d(), "yesterday")).rejects.toThrow(/Unknown ref/);
    await expect(resolveRef(d(), "99")).rejects.toThrow(/no saved version 99/);
    await expect(resolveRef(d(), "git:")).rejects.toThrow(/revision/);
    await expect(resolveRef(d(), "git:nope")).rejects.toMatchObject({ message: expect.stringContaining("not a commit") });
  });
});

describe("cli handlers", () => {
  it("diff has the amark.diff/1 shape and line numbers in the `to` text", async () => {
    const r = (await h.cli_diff!({ path: "/proj/a.md", from: "git:HEAD~1" })) as {
      schema: string;
      identical: boolean;
      from: { ref: string };
      to: { ref: string };
      changes: Array<{ id: string; kind: string; line: number; old_text: string; new_text: string }>;
    };
    expect(r.schema).toBe("amark.diff/1");
    expect(r.identical).toBe(false);
    expect([r.from.ref, r.to.ref]).toEqual(["git:HEAD~1", "current"]);
    expect(r.changes.length).toBeGreaterThan(0);
    expect(r.changes.every((c) => c.id.startsWith("ch") && c.line >= 1)).toBe(true);
    expect(r.changes.map((c) => c.new_text).join("")).toContain("B changed".slice(1));
    expect(r.changes[0]).not.toHaveProperty("origin");
  });
  it("diff of identical refs is empty and from is required", async () => {
    const r = (await h.cli_diff!({ path: "/proj/a.md", from: "current", to: "current" })) as { identical: boolean; changes: unknown[] };
    expect(r.identical).toBe(true);
    expect(r.changes).toEqual([]);
    await expect(h.cli_diff!({ path: "/proj/a.md" })).rejects.toThrow(/from is required/);
  });
  it("show returns the text of a ref", async () => {
    const r = (await h.cli_show!({ path: "/proj/a.md", at: "git:HEAD" })) as { schema: string; text: string; at: string };
    expect([r.schema, r.at, r.text]).toEqual(["amark.show/1", "git:HEAD", "# T\n\nB\n"]);
    const cur = (await h.cli_show!({ path: "/proj/a.md" })) as { text: string };
    expect(cur.text).toBe(TEXT);
  });
  it("versions lists saved versions and commits newest first, and survives git trouble", async () => {
    const r = (await h.cli_versions!({ path: "/proj/a.md" })) as { schema: string; git_repository: string | null; versions: Array<{ ref: string; kind: string }> };
    expect(r.schema).toBe("amark.versions/1");
    expect(r.versions.map((v) => v.ref)).toEqual(["current", "baseline", "git:bbbb222", "v7", "git:aaaa111"]);
    gitFail = true;
    const r2 = (await h.cli_versions!({ path: "/proj/a.md" })) as { git_repository: string | null; versions: Array<{ ref: string }> };
    expect(r2.git_repository).toBeNull();
    expect(r2.versions.map((v) => v.ref)).toEqual(["current", "baseline", "v7"]);
  });
  it("documents lists open and recent files with their state", async () => {
    const r = (await h.cli_documents!({})) as { documents: Array<{ path: string; state: string }> };
    expect(r.documents.map((d) => [d.path, d.state])).toEqual([
      ["/proj/a.md", "active"],
      ["/proj/old.md", "recent"],
      ["/proj/gone.md", "missing"],
    ]);
    const open = (await h.cli_documents!({ open_only: true })) as { documents: unknown[] };
    expect(open.documents).toHaveLength(1);
    const top = (await h.cli_documents!({ top: 2 })) as { documents: unknown[] };
    expect(top.documents).toHaveLength(2);
  });
});
