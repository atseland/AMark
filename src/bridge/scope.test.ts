import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/ipc", () => ({
  ipc: { canonicalPath: (p: string) => Promise.resolve(p) },
  errorMessage: (e: unknown) => String(e),
}));
vi.mock("../features/policy/store", () => ({ refreshMode: () => Promise.resolve({ mode: "direct" }) }));
vi.mock("../features/proposals/ipc", () => ({ proposalsIpc: {} }));
vi.mock("../features/proposals/store", () => ({ refreshProposals: () => Promise.resolve() }));

const { agentWriteScope, assertAgentMayWrite } = await import("./scope");
const { gateWrite } = await import("./policyGate");
const { useFolder } = await import("../stores/folder");
import type { Doc } from "../stores/documents";

const file = (path: string, openedBy?: "agent") => ({ kind: "file" as const, path, ...(openedBy ? { openedBy } : {}) });
const doc = (path: string, openedBy?: "agent"): Doc => ({ id: "d1", kind: "file", path, text: "", savedText: "", view: "source", status: "ready", saveError: null, ...(openedBy ? { openedBy } : {}) });

describe("what the agent's document tools may change", () => {
  const folder = "/Users/me/project";

  it("Markdown and text documents in the open folder", () => {
    for (const p of ["notes.md", "docs/deep/a.markdown", "x.MD", "todo.txt", "page.mdx"]) {
      expect(agentWriteScope(file(`${folder}/${p}`, "agent"), folder), p).toEqual({ ok: true });
    }
    expect(agentWriteScope({ kind: "draft", path: null }, null)).toEqual({ ok: true });
  });

  it("a document the user opened, wherever it is", () => {
    expect(agentWriteScope(file("/Users/me/other/notes.md"), folder)).toEqual({ ok: true });
    expect(agentWriteScope(file("/Users/me/other/notes.md"), null)).toEqual({ ok: true });
  });

  it("not a file the agent opened by itself outside the open folder", () => {
    for (const f of [folder, null]) {
      const v = agentWriteScope(file("/Users/me/other/notes.md", "agent"), f);
      expect(v.ok).toBe(false);
    }
    // A sibling folder with the same prefix is not inside.
    expect(agentWriteScope(file("/Users/me/project-private/notes.md", "agent"), folder).ok).toBe(false);
  });

  it("never files that are not documents: shell profiles, scripts, settings", () => {
    for (const p of ["/Users/me/.zshrc", "/Users/me/.gitconfig", `${folder}/Makefile`, `${folder}/package.json`, `${folder}/run.sh`, `${folder}/.envrc`, `${folder}/a.md.sh`, "/Users/me/Library/LaunchAgents/x.plist"]) {
      // Also when the user opened it: the agent's own Edit tool asks for these.
      expect(agentWriteScope(file(p), folder).ok, p).toBe(false);
      expect(agentWriteScope(file(p, "agent"), folder).ok, p).toBe(false);
    }
  });

  it("never tool or agent configuration, even as Markdown inside the folder", () => {
    for (const p of [
      `${folder}/.git/hooks/pre-commit.md`,
      `${folder}/.git/description.txt`,
      `${folder}/.claude/commands/deploy.md`,
      `${folder}/.claude/skills/x/SKILL.md`,
      "/Users/me/.claude/CLAUDE.md",
      `${folder}/sub/.Claude/agents/a.md`,
      // Other spellings a disk that ignores case and Unicode form takes for the same folder.
      `${folder}/.amar\u212A/notes.md`,
      `${folder}/.cl\u200Daude/commands/deploy.md`,
      `${folder}/.\uFEFFgit/description.txt`,
      `${folder}/.cursor/rules/r.md`,
      `${folder}/.amark/notes.md`,
      `${folder}/.github/workflows/readme.md`,
    ]) {
      expect(agentWriteScope(file(p), folder).ok, p).toBe(false);
    }
    // A file merely named like one of those folders is fine.
    expect(agentWriteScope(file(`${folder}/docs/.git.md`), folder).ok).toBe(true);
  });

  describe("at the tool gate", () => {
    beforeEach(() => useFolder.setState({ folder }));

    it("every writing tool goes through it before anything else", async () => {
      await expect(gateWrite(doc(`${folder}/notes.md`, "agent"), "edit_document")).resolves.toBe("allow");
      await expect(gateWrite(doc("/Users/me/.zshrc", "agent"), "edit_document")).rejects.toThrow(/edit_document cannot change \/Users\/me\/\.zshrc: it is not a Markdown or text document/);
      await expect(gateWrite(doc("/Users/me/.claude/CLAUDE.md", "agent"), "insert_text")).rejects.toThrow(/inside a \.claude folder/);
      await expect(gateWrite(doc("/Users/me/other/notes.md", "agent"), "add_comment", { commentOk: true })).rejects.toThrow(/outside the folder open in AMark/);
    });

    it("tells the agent what to do instead", () => {
      expect(() => assertAgentMayWrite(doc("/Users/me/.zshrc", "agent"), "edit_document")).toThrow(/Nothing was changed\..*Edit or Write tool/);
    });
  });
});
