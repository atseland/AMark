// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  modes: new Map<string, Record<string, unknown>>(),
  setCalls: [] as Array<unknown[]>,
  summary: { trusted: true, root: "/r", files: [{ path: "/r/a.md", new_commits: 2 }, { path: "/r/b.md", new_commits: 0 }] } as unknown,
  fail: false,
}));
vi.mock("./ipc", () => ({
  policyIpc: {
    mode: async (p: string) => {
      if (ipc.fail) throw { kind: "other", message: "boom" };
      return ipc.modes.get(p) ?? { mode: "direct", requested: "direct", source: "default", rule: null, root: null, rel: null, in_git: false, policy_error: null, policy_file: null, frontmatter: null, note: null };
    },
    setMode: async (...a: unknown[]) => {
      ipc.setCalls.push(a);
      const info = { mode: a[1], requested: a[1], source: "policy", rule: "x.md", root: "/r", rel: "x.md", in_git: true, policy_error: null, policy_file: "/r/.amark/policy.toml", frontmatter: null, note: null };
      ipc.modes.set(a[0] as string, info);
      return info;
    },
  },
  auditIpc: { summary: async () => ipc.summary },
}));
vi.mock("../../lib/ipc", () => ({ errorMessage: (e: unknown) => String(e), ipc: { canonicalPath: async (p: string) => p } }));

import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { FRONT_MATTER_LIMIT, frontMatterHead, modeOf, newCommitsLabel, refreshAuditSummary, refreshMode, setMode, usePolicy } from "./store";

beforeEach(() => {
  ipc.modes.clear();
  ipc.setCalls.length = 0;
  ipc.fail = false;
  usePolicy.setState({ byPath: {}, auditCounts: {}, auditUntrusted: false });
  useDocuments.setState({ docs: [], activeId: null });
  useFolder.setState({ folder: null });
});

describe("policy store", () => {
  it("only sends a front matter head for documents that have one", () => {
    expect(frontMatterHead("# Title\n")).toBe("");
    expect(frontMatterHead("---\namark:\n  agent: audit\n---\nbody")).toContain("agent: audit");
    expect(frontMatterHead("﻿---\na: 1\n---\n")).not.toBe("");
    expect(frontMatterHead("---\n" + "x".repeat(40000)).length).toBe(FRONT_MATTER_LIMIT);
    // The amark key far past the old 4096 cutoff is still sent (the Rust parser applies the same 16 KiB limit).
    expect(frontMatterHead("---\n" + "k: v\n".repeat(1500) + "amark:\n  agent: propose\n---\n")).toContain("agent: propose");
  });

  it("a file is direct until its mode is known, then follows the stored mode", async () => {
    expect(modeOf("/r/a.md")).toBe("direct");
    ipc.modes.set("/r/a.md", { mode: "propose", requested: "propose", source: "policy", rule: "a.md", root: "/r", rel: "a.md", in_git: true, policy_error: null, policy_file: null, frontmatter: null, note: null });
    await refreshMode("/r/a.md", "text");
    expect(modeOf("/r/a.md")).toBe("propose");
    expect(modeOf(null)).toBe("direct");
  });

  it("a failed lookup is not an exception and keeps the old value", async () => {
    await refreshMode("/r/a.md", "x");
    ipc.fail = true;
    expect(await refreshMode("/r/a.md", "x")).toBeNull();
    expect(usePolicy.getState().byPath["/r/a.md"]?.mode).toBe("direct");
  });

  it("setMode writes through the command and stores the answer; drafts are refused", async () => {
    useDocuments.setState({
      docs: [
        { id: "d1", kind: "file", path: "/r/x.md", text: "t", savedText: "t", view: "source", status: "ready", saveError: null },
        { id: "d2", kind: "draft", path: null, text: "t", savedText: "t", view: "source", status: "ready", saveError: null },
      ],
      activeId: "d1",
    });
    useFolder.setState({ folder: "/r" });
    const info = await setMode("d1", "audit");
    expect(info?.mode).toBe("audit");
    expect(ipc.setCalls[0]).toEqual(["/r/x.md", "audit", "/r", ""]);
    expect(modeOf("/r/x.md")).toBe("audit");
    expect(await setMode("d2", "audit")).toBeNull();
    expect(ipc.setCalls).toHaveLength(1);
  });

  it("keeps the audit counts of the open folder", async () => {
    await refreshAuditSummary();
    expect(usePolicy.getState().auditCounts).toEqual({});
    useFolder.setState({ folder: "/r" });
    await refreshAuditSummary();
    expect(usePolicy.getState().auditCounts).toEqual({ "/r/a.md": 2, "/r/b.md": 0 });
    ipc.summary = { trusted: false, root: "/r", files: [] };
    await refreshAuditSummary();
    expect(usePolicy.getState().auditUntrusted).toBe(true);
  });

  it("labels the badge", () => {
    expect(newCommitsLabel(1)).toBe("1 new commit since reviewed");
    expect(newCommitsLabel(3)).toBe("3 new commits since reviewed");
  });
});
