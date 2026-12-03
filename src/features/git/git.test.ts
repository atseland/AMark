import { beforeEach, describe, expect, it, vi } from "vitest";

const entries = [
  { path: "a.md", abs_path: "/r/a.md", kind: "modified", index: ".", worktree: "M", orig_path: null },
  { path: "pic.png", abs_path: "/r/pic.png", kind: "modified", index: ".", worktree: "M", orig_path: null },
  { path: "gone.md", abs_path: "/r/gone.md", kind: "deleted", index: ".", worktree: "D", orig_path: null },
  { path: "z/b.md", abs_path: "/r/z/b.md", kind: "untracked", index: "?", worktree: "?", orig_path: null },
];
const repo = { root: "/r", trusted: true, branch: "main", detached: false, head: "abc", head_subject: "s", has_commits: true, base_branch: null };
const status = vi.fn(async () => ({ root: "/r", entries, truncated: false, branch: "main", oid: "x", ahead: null, behind: null }));
let notRepo = false;
let trusted = true;
const show = vi.fn(async (_p: string, rev: string) => ({ rev, hash: "h1", short: "h1", subject: "s", date: "d", path: "a.md", content: "old\n", lossy: false }));
const trustCall = vi.fn(async () => {
  trusted = true;
  return "/r";
});

vi.mock("./ipc", () => ({
  gitIpc: {
    repo: async () => (notRepo ? null : { ...repo, trusted }),
    show: (...a: unknown[]) => show(...(a as [string, string])),
    trust: () => trustCall(),
    status: (...a: unknown[]) => status(...(a as [])),
    log: async () => ({ root: "/r", commits: [] }),
    settingsGet: async () => ({ repo_root: "/r", base_branch: null, guessed_base_branch: "main" }),
  },
  cliIpc: { uiReady: async () => undefined },
}));
const setBaselineSpy = vi.fn();
vi.mock("../review/service", () => ({ setBaseline: (...a: unknown[]) => setBaselineSpy(...a) }));
vi.mock("../../bridge/reviewHandlers", async (orig) => ({ ...(await orig<object>()), tracked: async () => ({ id: "d1", path: "/r/a.md" }) }));
vi.mock("../../lib/ipc", () => ({
  errorMessage: (e: unknown) => String((e as { message?: string })?.message ?? e),
  ipc: { canonicalPath: async (p: string) => p },
}));

const store = await import("./store");
const { useDocuments } = await import("../../stores/documents");
const { useFolder } = await import("../../stores/folder");
const { handleGitKey } = await import("./start");

const opened: string[] = [];

beforeEach(() => {
  notRepo = false;
  trusted = true;
  opened.length = 0;
  status.mockClear();
  useFolder.setState({ folder: "/r" });
  useDocuments.setState({
    docs: [{ id: "d1", kind: "file", path: "/r/a.md", text: "", savedText: "", view: "source", status: "ready", saveError: null }],
    activeId: "d1",
    openFile: (async (p: string) => {
      opened.push(p);
      return "id";
    }) as never,
  });
  store.useGit.setState({ repo: null, status: null, mode: "working", error: null });
});

describe("changed files", () => {
  it("lists only openable Markdown changes for navigation", async () => {
    await store.refreshGit();
    expect(store.openableChanges(store.useGit.getState().status).map((e) => e.path)).toEqual(["a.md", "z/b.md"]);
  });
  it("next / previous wrap around from the active file", async () => {
    await store.refreshGit();
    await store.stepChangedFile(1);
    await store.stepChangedFile(-1);
    expect(opened).toEqual(["/r/z/b.md", "/r/z/b.md"]);
  });
  it("starts at the first (next) or last (previous) file when the active one is not changed", async () => {
    await store.refreshGit();
    useDocuments.setState({ activeId: null });
    await store.stepChangedFile(1);
    await store.stepChangedFile(-1);
    expect(opened).toEqual(["/r/a.md", "/r/z/b.md"]);
  });
  it("a folder outside a repository yields no repo and no status", async () => {
    notRepo = true;
    await store.refreshGit();
    expect(store.useGit.getState().repo).toBeNull();
    expect(store.useGit.getState().status).toBeNull();
  });
  it("base mode asks for the base branch (guessed when not stored)", async () => {
    store.useGit.setState({ mode: "base" });
    await store.refreshGit();
    expect(status).toHaveBeenCalledWith("/r", "main");
  });
  it("letters", () => {
    expect(["modified", "added", "untracked", "deleted", "renamed", "conflicted"].map((k) => store.statusLetter(k as never))).toEqual(["M", "A", "U", "D", "R", "!"]);
  });
});

describe("keys", () => {
  const ev = (code: string, extra: Partial<KeyboardEventInit> = {}) => new KeyboardEvent("keydown", { code, metaKey: true, altKey: true, ...extra });
  it("handles Mod-Alt-] and [ only", async () => {
    await store.refreshGit();
    expect(handleGitKey(ev("BracketRight"))).toBe(true);
    expect(handleGitKey(ev("BracketLeft"))).toBe(true);
    expect(handleGitKey(ev("BracketRight", { shiftKey: true }))).toBe(false);
    expect(handleGitKey(ev("KeyA"))).toBe(false);
    expect(handleGitKey(new KeyboardEvent("keydown", { code: "BracketRight", metaKey: true }))).toBe(false);
  });
});

describe("trust gate", () => {
  it("an untrusted repository is not asked for its status until trusted", async () => {
    trusted = false;
    await store.refreshGit();
    expect(store.useGit.getState().repo?.trusted).toBe(false);
    expect(store.useGit.getState().status).toBeNull();
    expect(status).not.toHaveBeenCalled();
    await store.trustRepo("/r");
    expect(trustCall).toHaveBeenCalled();
    expect(status).toHaveBeenCalled();
    expect(store.useGit.getState().status?.entries.length).toBeGreaterThan(0);
  });
  it("short names of full refs", () => {
    expect(store.shortRef("refs/heads/main")).toBe("main");
    expect(store.shortRef("refs/tags/v1")).toBe("tag v1");
    expect(store.shortRef("refs/remotes/origin/x")).toBe("origin/x");
    expect(store.shortRef(null)).toBe("");
  });
});

describe("set baseline", () => {
  it("a cancelled request never reaches setBaseline; a lossy blob is refused", async () => {
    const { set_baseline_to_git_ref } = await import("./handlers");
    const { useReview } = await import("../review/store");
    useReview.setState({ byDoc: { d1: { baseline: "x", origin: { kind: "manual" } } as never } });
    let cancelled = false;
    const ctx = {
      cancelled: () => cancelled,
      throwIfCancelled: () => {
        if (cancelled) throw new Error("cancelled");
      },
    };
    show.mockImplementationOnce(async (_p, rev) => {
      cancelled = true; // the agent gives up while git runs
      return { rev, hash: "h1", short: "h1", subject: "s", date: "d", path: "a.md", content: "old\n", lossy: false };
    });
    await expect(set_baseline_to_git_ref({ rev: "HEAD" }, ctx)).rejects.toThrow("cancelled");
    expect(setBaselineSpy).not.toHaveBeenCalled();
    cancelled = false;
    show.mockImplementationOnce(async (_p, rev) => ({ rev, hash: "h1", short: "h1", subject: "s", date: "d", path: "a.md", content: "o\ufffd", lossy: true }));
    await expect(set_baseline_to_git_ref({ rev: "HEAD" }, ctx)).rejects.toThrow("UTF-8");
  });
});
