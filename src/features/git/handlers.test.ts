import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
let outcome: Record<string, unknown> = {};
let blame: Record<string, unknown> = {};
vi.mock("./ipc", () => ({
  gitIpc: {
    commit: async (p: string, m: string, ok: boolean) => (calls.push(`commit ${p} ${m} ${ok}`), outcome),
    blame: async () => blame,
  },
}));
let flushOk = true;
vi.mock("../../stores/documents", () => ({
  useDocuments: { getState: () => ({ docs: [{ id: "d1", kind: "file", path: "/r/a.md", text: "x", savedText: "x" }], flush: async () => (calls.push("flush"), flushOk) }) },
  activeDoc: () => undefined,
}));
vi.mock("../../stores/folder", () => ({ useFolder: { getState: () => ({ folder: "/r" }) } }));
vi.mock("../../bridge/handlers", () => ({ NO_CTX: { cancelled: () => false, throwIfCancelled: () => undefined }, resolvePath: (p: string) => p }));
vi.mock("../../bridge/reviewHandlers", () => ({ tracked: async () => undefined }));
vi.mock("../../bridge/policyGate", () => ({ gateAccept: async () => undefined }));
vi.mock("./actions", () => ({ setBaselineToGitRef: async () => undefined }));
vi.mock("./file", async () => ({
  blameGroups: (b: { commits: unknown[]; lines: Array<{ commit: number }> }) => [{ commit: b.commits[0], lines: b.lines }],
}));

const { gitHandlers } = await import("./handlers");

beforeEach(() => {
  calls.length = 0;
  flushOk = true;
  outcome = { committed: true, needs_confirmation: false, short: "abc1234", paths: ["a.md"] };
});

describe("agent git tools", () => {
  it("git_commit saves the open tab first and never confirms over other staged files", async () => {
    await expect(gitHandlers.git_commit!({ path: "/r/a.md", message: "m" })).resolves.toBe("Committed a.md as abc1234.");
    expect(calls).toEqual(["flush", "commit /r/a.md m false"]);
    outcome = { committed: false, needs_confirmation: true, other_staged: ["b.md"], other_staged_count: 1 };
    await expect(gitHandlers.git_commit!({ path: "/r/a.md", message: "m" })).rejects.toThrow(/staged changes \(b\.md\).*ask the user/);
    calls.length = 0;
    await expect(gitHandlers.git_commit!({ path: "/r/a.md", message: "  " })).rejects.toThrow("message is required");
    flushOk = false;
    await expect(gitHandlers.git_commit!({ path: "/r/a.md", message: "m" })).rejects.toThrow("nothing was committed");
    expect(calls).toEqual(["flush"]);
    flushOk = true;
    calls.length = 0;
    const cancelled = { cancelled: () => true, throwIfCancelled: () => { throw new Error("cancelled"); } };
    await expect(gitHandlers.git_commit!({ path: "/r/a.md", message: "m" }, cancelled)).rejects.toThrow("cancelled");
    expect(calls).toEqual(["flush"]);
  });

  it("git_blame groups lines by commit and says when there is none", async () => {
    blame = { unavailable: "The file is not committed yet.", commits: [], lines: [], truncated: false };
    await expect(gitHandlers.git_blame!({ path: "/r/a.md" })).resolves.toMatchObject({ blame: null, message: "The file is not committed yet." });
    blame = { unavailable: null, truncated: false, commits: [{ hash: "h", short: "h123456", author: "Ann", time: 0, subject: "s", uncommitted: false }], lines: [{ line: 1, commit: 0, text: "a" }, { line: 2, commit: 0, text: "b" }] };
    await expect(gitHandlers.git_blame!({ path: "/r/a.md" })).resolves.toMatchObject({ commits: [{ hash: "h123456", author: "Ann", date: "1970-01-01T00:00:00.000Z" }], lines: [{ from: 1, to: 2, commit: 0 }] });
  });
});
