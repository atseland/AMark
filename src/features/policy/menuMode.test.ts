// @vitest-environment jsdom
/**
 * Security review L5: Review > Agent Mode names the document it acts on, acts on the one that was
 * active when the item was chosen, and asks before the agent gets more room.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ setCalls: [] as Array<[string, string]>, labels: [] as Array<[string, string]> }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: async () => true }));
vi.mock("./ipc", () => ({
  policyIpc: {
    mode: async () => ({ mode: "direct" }),
    setMode: async (path: string, mode: string) => {
      h.setCalls.push([path, mode]);
      return { mode, requested: mode, source: "policy", rule: null, root: null, rel: null, in_git: false, policy_error: null, policy_file: null, frontmatter: null, note: null };
    },
  },
  auditIpc: { summary: async () => ({ trusted: true, root: null, files: [] }) },
}));
vi.mock("../../lib/ipc", () => ({
  errorMessage: (e: unknown) => String(e),
  ipc: { canonicalPath: async (p: string) => p, setMenuLabel: async (id: string, text: string) => void h.labels.push([id, text]) },
}));

import { useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import type { AgentMode, ModeInfo } from "./ipc";
import { looser, menuDocLine, setConfirmLooser, setModeFromMenu, startAgentModeMenu } from "./menuMode";
import { usePolicy } from "./store";

const file = (id: string, path: string): Doc => ({ id, kind: "file", path, text: "# T\n", savedText: "# T\n", view: "source", status: "ready", saveError: null });
const info = (mode: AgentMode) => ({ mode, requested: mode }) as ModeInfo;
const asked: Array<{ title: string; from: AgentMode | undefined; to: AgentMode }> = [];
let yes = true;
/** Runs while the question is open (the user has not answered yet). */
let meanwhile: (() => void) | null = null;
const notices = () => useUi.getState().notices.map((n) => n.message);

beforeEach(() => {
  h.setCalls.length = 0;
  h.labels.length = 0;
  asked.length = 0;
  yes = true;
  meanwhile = null;
  setConfirmLooser(async (title, from, to) => {
    asked.push({ title, from, to });
    meanwhile?.();
    return yes;
  });
  useUi.setState({ notices: [] });
  useDocuments.setState({ docs: [file("a", "/w/spec.md"), file("b", "/w/secrets.md")], activeId: "a" });
  usePolicy.setState({ byPath: { "/w/spec.md": info("propose"), "/w/secrets.md": info("comment") }, auditCounts: {}, auditUntrusted: false });
});

describe("Review > Agent Mode", () => {
  it("knows which change gives the agent more room; an unknown mode counts as the strictest", () => {
    expect(looser("propose", "direct")).toBe(true);
    expect(looser("comment", "propose")).toBe(true);
    expect(looser("audit", "direct")).toBe(true);
    expect(looser("direct", "audit")).toBe(false);
    expect(looser("propose", "propose")).toBe(false);
    expect(looser("propose", "comment")).toBe(false);
    expect(looser(undefined, "propose")).toBe(true);
    expect(looser(undefined, "comment")).toBe(false);
  });

  it("round 2, 8: names a file by enough of its path when another open document has the same name", async () => {
    useDocuments.setState({ docs: [file("a", "/w/team/notes.md"), file("b", "/w/private/notes.md"), file("c", "/w/spec.md")], activeId: "a" });
    usePolicy.setState({ byPath: { "/w/team/notes.md": info("comment"), "/w/private/notes.md": info("comment"), "/w/spec.md": info("comment") } });
    expect(menuDocLine()).toBe("team/notes.md: Comment");
    await setModeFromMenu("propose");
    expect(asked.map((a) => a.title)).toEqual(["team/notes.md"]);
    expect(notices().at(-1)).toContain("team/notes.md");
    // A name no other open document has stays short.
    useDocuments.setState({ activeId: "c" });
    expect(menuDocLine().split(":")[0]).toBe("spec.md");
    // The same folder name further up: as much of the path as tells them apart.
    useDocuments.setState({ docs: [file("a", "/w/x/docs/notes.md"), file("b", "/w/y/docs/notes.md")], activeId: "b" });
    expect(menuDocLine().startsWith("y/docs/notes.md")).toBe(true);
  });

  it("makes a stricter mode at once, and says for which file", async () => {
    await setModeFromMenu("comment");
    expect(asked).toEqual([]);
    expect(h.setCalls).toEqual([["/w/spec.md", "comment"]]);
    expect(notices()).toEqual(["Agent mode of spec.md: Comment."]);
  });

  it("asks before a looser mode, naming the file, and changes nothing on No", async () => {
    yes = false;
    await setModeFromMenu("direct");
    expect(asked).toEqual([{ title: "spec.md", from: "propose", to: "direct" }]);
    expect(h.setCalls).toEqual([]);
    yes = true;
    await setModeFromMenu("direct");
    expect(h.setCalls).toEqual([["/w/spec.md", "direct"]]);
  });

  it("acts on the document that was active when the item was chosen, whatever tab is active by the answer", async () => {
    meanwhile = () => useDocuments.setState({ activeId: "b" }); // an agent switches tabs under the question
    await setModeFromMenu("direct");
    expect(asked[0]!.title).toBe("spec.md");
    expect(h.setCalls).toEqual([["/w/spec.md", "direct"]]);
    expect(notices()).toEqual(["Agent mode of spec.md: Direct."]);
  });

  it("names the active document and its mode in the menu, and follows a tab switch", () => {
    expect(menuDocLine()).toBe("spec.md: Propose");
    const stop = startAgentModeMenu();
    expect(h.labels).toEqual([["agent_mode_doc", "spec.md: Propose"]]);
    useDocuments.setState({ activeId: "b" });
    expect(h.labels.at(-1)).toEqual(["agent_mode_doc", "secrets.md: Comment"]);
    usePolicy.setState({ byPath: { "/w/secrets.md": info("direct") } });
    expect(h.labels.at(-1)).toEqual(["agent_mode_doc", "secrets.md: Direct"]);
    useDocuments.setState({ docs: [], activeId: null });
    expect(h.labels.at(-1)).toEqual(["agent_mode_doc", "No document"]);
    stop();
  });
});
