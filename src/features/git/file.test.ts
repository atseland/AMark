import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileState } from "./ipc";

const base: FileState = {
  root: "/r",
  rel: "a.md",
  branch: "main",
  has_commits: true,
  in_head: true,
  untracked: false,
  ignored: false,
  staged: false,
  unstaged: true,
  conflicted: false,
  in_progress: null,
  renamed_from: null,
  other_staged: [],
  other_staged_count: 0,
  blocked: null,
};
const calls: string[] = [];
let others = false;
let stateError: string | null = null;

vi.mock("./ipc", () => ({
  gitIpc: {
    fileState: async () => {
      if (stateError) throw { kind: "other", message: stateError };
      calls.push("state");
      return base;
    },
    stage: async (p: string) => void calls.push(`stage ${p}`),
    unstage: async (p: string) => void calls.push(`unstage ${p}`),
    commit: async (p: string, m: string, ok: boolean) => {
      calls.push(`commit ${p} ${m} ${ok}`);
      return others && !ok
        ? { committed: false, hash: null, short: null, needs_confirmation: true, other_staged: ["b.md"], other_staged_count: 1, paths: [] }
        : { committed: true, hash: "abc", short: "abc", needs_confirmation: false, other_staged: [], other_staged_count: 0, paths: ["a.md"] };
    },
    blame: async () => ({ commits: [], lines: [], truncated: false, unavailable: null }),
  },
}));
vi.mock("./store", async () => {
  const { create } = await import("zustand");
  return { refreshGit: async () => void calls.push("refresh"), useGit: create(() => ({ epoch: 0 })) };
});
let flushOk = true;
const doc = { id: "d1", kind: "file", path: "/r/a.md", text: "x", savedText: "x" };
vi.mock("../../stores/documents", () => ({
  useDocuments: { getState: () => ({ docs: [doc], flush: async () => (calls.push("flush"), flushOk) }) },
}));
vi.mock("../../lib/ipc", () => ({ errorMessage: (e: unknown) => String((e as { message?: string })?.message ?? e) }));

const f = await import("./file");

beforeEach(() => {
  calls.length = 0;
  others = false;
  flushOk = true;
  stateError = null;
  doc.text = "x";
  f.useFileGit.setState({ state: {}, error: {}, message: {}, confirm: {}, blame: {}, busy: false });
});

describe("git for the current file", () => {
  it("saves the document before git looks at it", async () => {
    await f.stageFile("d1");
    expect(calls.slice(0, 2)).toEqual(["flush", "stage /r/a.md"]);
    calls.length = 0;
    await f.unstageFile("d1");
    expect(calls.slice(0, 2)).toEqual(["flush", "unstage /r/a.md"]);
    calls.length = 0;
    flushOk = false;
    await expect(f.stageFile("d1")).rejects.toThrow("could not be saved");
    expect(calls).toEqual(["flush"]);
    expect(f.useFileGit.getState().busy).toBe(false);
  });

  it("needs a message, asks before committing next to other staged files, then commits", async () => {
    await expect(f.commitFile("d1")).rejects.toThrow("commit message");
    f.setMessage("/r/a.md", "  second  ");
    others = true;
    const first = await f.commitFile("d1");
    expect(first.committed).toBe(false);
    expect(f.useFileGit.getState().confirm["/r/a.md"]?.other_staged).toEqual(["b.md"]);
    expect(f.useFileGit.getState().message["/r/a.md"]).toBe("  second  ");
    calls.length = 0;
    const second = await f.commitFile("d1", true);
    expect(second.committed).toBe(true);
    expect(calls).toContain("commit /r/a.md second true");
    expect(calls).toContain("refresh");
    expect(f.useFileGit.getState().confirm["/r/a.md"]).toBeUndefined();
    expect(f.useFileGit.getState().message["/r/a.md"]).toBe("");
  });

  it("stays quiet for files outside git and untrusted repositories, and shows other errors", async () => {
    for (const message of ["git is not enabled for this repository: it has not been trusted.", "/x is not in a git repository"]) {
      stateError = message;
      await f.loadFileState("/r/a.md");
      expect(f.useFileGit.getState().state["/r/a.md"]).toBeNull();
      expect(f.useFileGit.getState().error["/r/a.md"]).toBeUndefined();
    }
    stateError = "git status timed out";
    await f.loadFileState("/r/a.md");
    expect(f.useFileGit.getState().error["/r/a.md"]).toBe("git status timed out");
  });

  it("describes the state and groups blame by commit", () => {
    expect(f.stateLine(base)).toBe("Changed, not staged");
    expect(f.stateLine({ ...base, unstaged: false })).toBe("No uncommitted changes");
    expect(f.stateLine({ ...base, staged: true })).toBe("Partly staged");
    expect(f.stateLine({ ...base, unstaged: false, staged: true, renamed_from: "old.md" })).toBe("Renamed from old.md · Staged");
    expect(f.stateLine({ ...base, untracked: true, in_head: false })).toBe("New file, not tracked");
    expect(f.hasChanges({ ...base, unstaged: false })).toBe(false);
    expect(f.hasChanges({ ...base, ignored: true })).toBe(false);
    const c = (short: string) => ({ hash: short, short, author: "A", time: 1, subject: "s", uncommitted: false });
    const l = (line: number, commit: number) => ({ line, commit, text: "t" });
    const groups = f.blameGroups({ commits: [c("a"), c("b")], lines: [l(1, 0), l(2, 0), l(3, 1), l(4, 0)], truncated: false, unavailable: null });
    expect(groups.map((g) => [g.commit.short, g.lines.map((x) => x.line)])).toEqual([["a", [1, 2]], ["b", [3]], ["a", [4]]]);
  });
});
