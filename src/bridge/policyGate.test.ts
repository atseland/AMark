// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
const modes = new Map<string, string>();
const submitted: Array<Record<string, unknown>> = [];
let submitError: string | null = null;
/** What the backend says about a file's approval (F5-4); `null`: the lookup fails. */
const approval = { value: undefined as undefined | null | Record<string, unknown>, calls: 0 };

vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)),
  ipc: {
    readFile: async (p: string) => {
      if (!files.has(p)) throw { kind: "not_found", message: `missing ${p}` };
      return { content: files.get(p)!, mtime_ms: 1, hash: "h" };
    },
    writeFile: async () => 2,
    pathKind: async (p: string) => (files.has(p) ? "file" : "missing"),
    recentsAdd: async () => undefined,
    recentsRemove: async () => undefined,
    recentsList: async () => [],
    draftList: async () => [],
    draftSave: async () => undefined,
  },
  reviewIpc: { snapshotGet: async () => ({ id: 7, name: null, cause: "manual", inserted_at: "", size: 3, content: "restored text\n" }), snapshotCreate: async () => null, snapshotList: async () => [{ id: 7, name: null, cause: "manual", inserted_at: "", size: 3 }], baselineGet: async () => null, baselineSet: async () => "id", userName: async () => "T", conflictGet: async () => null, conflictSet: async () => undefined, overwrittenAdd: async () => undefined, watchPaths: async () => undefined, onFileChanged: async () => () => undefined },
}));

vi.mock("../features/policy/ipc", () => ({
  policyIpc: {
    mode: async (path: string) => ({ mode: modes.get(path) ?? "direct", requested: modes.get(path) ?? "direct", source: "policy", rule: null, root: null, rel: null, in_git: true, policy_error: null, policy_file: null, frontmatter: null, note: null }),
    setMode: async () => undefined,
  },
  auditIpc: { summary: async () => ({ trusted: true, root: null, files: [] }), state: async () => { throw { kind: "other", message: "no git" }; }, head: async () => ({ head: null, reviewed: null }) },
}));

vi.mock("../features/proposals/ipc", () => ({
  proposalsIpc: {
    submit: async (args: Record<string, unknown>) => {
      if (submitError) throw { kind: "other", message: submitError };
      submitted.push(args);
      return { created: true, proposal: { id: "p-12345678" } };
    },
    list: async () => [],
    status: async (path: string) => {
      approval.calls++;
      if (approval.value === null) throw { kind: "other", message: "lookup failed" };
      return approval.value ?? { path, mode: modes.get(path) ?? "direct", state: "approved", basis: "record", approved_sha256: "a", disk_sha256: "a" };
    },
    decisions: async () => [{ id: "p-1", path: "/proj/CLAUDE.md", status: "rejected", decided: "2026-01-01", decision_reason: "no thanks", reason: "tone", author: "AMark agent", sources: [] }],
  },
  onProposalsChanged: async () => () => undefined,
}));

const { handlers } = await import("./handlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");
const { useReview } = await import("../features/review/store");
const { clearAgentReasons, useReasons } = await import("../features/review/reasons");
const { applyTextChange, lanesInit } = await import("../features/review/lanes");
const reasonsOf = (p: string) => Object.values(useReasons.getState().byPath[p] ?? {});

const CLAUDE = "/proj/CLAUDE.md";
const NOTES = "/proj/notes.md";
const LEGAL = "/proj/legal.md";
const LOG = "/proj/log.md";

function seedDocs() {
  const mk = (id: string, path: string, text: string) => ({ id, kind: "file" as const, path, text, savedText: text, view: "source" as const, status: "ready" as const, saveError: null });
  useDocuments.setState({ docs: [mk("p", CLAUDE, "# Rules\n\nBe kind.\n"), mk("d", NOTES, "# Notes\n\nHello world\n"), mk("c", LEGAL, "# Legal\n\nBinding text here.\n"), mk("a", LOG, "# Log\n\nEntry.\n")], activeId: "d" });
  // review state the review handlers wait for
  const base = (id: string, path: string, text: string) => ({ docId: id, path, baseline: text, origin: { kind: "file", ref: null, label: null }, lanes: { runs: [{ len: text.length, lane: "base" }], tombs: [] }, changes: [], focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true });
  useReview.setState({ byDoc: { p: base("p", CLAUDE, "# Rules\n\nBe kind.\n") as never, d: base("d", NOTES, "# Notes\n\nHello world\n") as never, c: base("c", LEGAL, "# Legal\n\nBinding text here.\n") as never, a: base("a", LOG, "# Log\n\nEntry.\n") as never } });
}

beforeEach(() => {
  files.clear();
  modes.clear();
  submitted.length = 0;
  submitError = null;
  approval.value = undefined;
  approval.calls = 0;
  clearAgentReasons();
  useFolder.setState({ folder: "/proj" });
  modes.set(CLAUDE, "propose");
  modes.set(LEGAL, "comment");
  modes.set(LOG, "audit");
  seedDocs();
});

const text = (id: string) => useDocuments.getState().docs.find((d) => d.id === id)!.text;

describe("propose mode: agent writes become proposals", () => {
  it("edit_document makes a proposal with the edited text and leaves the document alone", async () => {
    const out = String(await handlers.edit_document!({ path: CLAUDE, old_string: "Be kind.", new_string: "Be careful.", reason: "Tone" }));
    expect(out).toMatch(/Proposal p-12345678 created/);
    expect(out).toMatch(/NOT changed/);
    expect(out).toMatch(/mention proposal p-12345678/);
    expect(text("p")).toBe("# Rules\n\nBe kind.\n");
    expect(submitted).toEqual([{ path: CLAUDE, content: "# Rules\n\nBe careful.\n", reason: "Tone", author: "AMark agent", current_text: "# Rules\n\nBe kind.\n" }]);
  });

  it("needs a reason, and says how to give one", async () => {
    await expect(handlers.edit_document!({ path: CLAUDE, old_string: "Be kind.", new_string: "Be careful." })).rejects.toThrow(/needs a reason/);
    expect(submitted).toEqual([]);
  });

  it("insert_text, restore_version, add_comment, reply and reject also become proposals", async () => {
    await handlers.insert_text!({ path: CLAUDE, text: "Extra rule.", reason: "Add it" });
    expect(submitted.at(-1)!.content).toBe("# Rules\n\nBe kind.\n\nExtra rule.\n");
    await handlers.restore_version!({ path: CLAUDE, id: 7 });
    expect(submitted.at(-1)!.content).toBe("restored text\n");
    expect(String(submitted.at(-1)!.reason)).toMatch(/Restore saved version 7/);
    await handlers.add_comment!({ path: CLAUDE, anchor_text: "Be kind.", body: "Why?" });
    expect(String(submitted.at(-1)!.content)).toContain("<!--amark");
    expect(String(submitted.at(-1)!.reason)).toMatch(/Comment on/);
    expect(text("p")).toBe("# Rules\n\nBe kind.\n");
    await expect(handlers.insert_text!({ path: CLAUDE, text: "x", position: "cursor", reason: "r" })).rejects.toThrow(/cursor/);
  });

  it("a rejection from the store is passed to the agent unchanged", async () => {
    submitError = "The user already rejected exactly this text for /proj/CLAUDE.md (reason: \"no\").";
    await expect(handlers.edit_document!({ path: CLAUDE, old_string: "Be kind.", new_string: "x", reason: "r" })).rejects.toThrow(/already rejected/);
  });

  it("direct files are still edited directly, and the reason is kept for the review card", async () => {
    const out = String(await handlers.edit_document!({ path: NOTES, old_string: "Hello world", new_string: "Hello there", reason: "Greeting" }));
    expect(out).toMatch(/Replaced 1 occurrence/);
    expect(text("d")).toBe("# Notes\n\nHello there\n");
    expect(submitted).toEqual([]);
    expect(reasonsOf(NOTES)).toEqual(["Greeting"]);
    await handlers.insert_text!({ path: NOTES, text: "A new paragraph.", reason: "Add context" });
    expect(reasonsOf(NOTES)).toEqual(["Greeting", "Add context"]);
  });
});

describe("comment mode: only comments", () => {
  it("refuses text edits with a clear message", async () => {
    await expect(handlers.edit_document!({ path: LEGAL, old_string: "Binding", new_string: "Loose" })).rejects.toThrow(/comment mode.*add_comment, reply_comment/);
    await expect(handlers.insert_text!({ path: LEGAL, text: "x" })).rejects.toThrow(/comment mode/);
    await expect(handlers.restore_version!({ path: LEGAL, id: 7 })).rejects.toThrow(/comment mode/);
    await expect(handlers.resolve_comment!({ path: LEGAL, id: "c1" })).rejects.toThrow(/comment mode/);
    expect(text("c")).toBe("# Legal\n\nBinding text here.\n");
  });

  it("allows reply_comment: only that thread changes", async () => {
    const commented = "# Legal\n\n<!--amark: one-->Binding<!--amark-end--> <!--amark: two-->text<!--amark-end--> here.\n";
    useDocuments.setState({ docs: useDocuments.getState().docs.map((d) => (d.id === "c" ? { ...d, text: commented, savedText: commented } : d)) });
    expect(String(await handlers.reply_comment!({ path: LEGAL, id: "c1", body: "ok" }))).toMatch(/Replied to c1/);
    expect(text("c")).toMatch(/^# Legal\n\n<!--amark: one--><!--amark-reply: .*@@ok-->Binding<!--amark-end--> <!--amark: two-->text<!--amark-end--> here\.\n$/);
    expect(submitted).toEqual([]);
  });

  it("allows add_comment (and the comment is written)", async () => {
    const out = String(await handlers.add_comment!({ path: LEGAL, anchor_text: "Binding text", body: "Check with legal" }));
    expect(out).toMatch(/Added comment c1/);
    expect(text("c")).toContain("<!--amark");
    expect(submitted).toEqual([]);
  });
});

describe("accept tools refuse for propose and audit files", () => {
  it("accept_change, accept_all, set_baseline", async () => {
    await expect(handlers.accept_all!({ path: CLAUDE })).rejects.toThrow(/propose mode, where only the user accepts/);
    await expect(handlers.accept_change!({ path: CLAUDE, id: "ch1" })).rejects.toThrow(/propose mode/);
    await expect(handlers.set_baseline!({ path: CLAUDE })).rejects.toThrow(/propose mode/);
    await expect(handlers.accept_all!({ path: LOG })).rejects.toThrow(/audit mode/);
    await expect(handlers.accept_change!({ path: LOG, id: "ch1" })).rejects.toThrow(/audit mode/);
    await expect(handlers.set_baseline!({ path: LOG })).rejects.toThrow(/audit mode/);
    await expect(handlers.set_baseline_to_git_ref!({ path: LOG, rev: "HEAD" })).rejects.toThrow(/audit mode/);
  });

  it("the pre-flight the server asks before showing an approval card says the same", async () => {
    await expect(handlers.accept_gate!({ tool: "accept_all", path: CLAUDE })).rejects.toThrow(/accept_all is refused/);
    await expect(handlers.accept_gate!({ tool: "set_baseline", path: NOTES })).resolves.toBeNull();
  });

  it("unapproved outside text is refused even in a direct file: only the user decides it, in the banner (N2-09)", async () => {
    const { useProposals } = await import("../features/proposals/store");
    const r = useReview.getState().byDoc.d!;
    const change = { id: "ch-out", kind: "replace", origin: "incoming", oldText: "Hello", newText: "Howdy", baseFrom: 9, baseTo: 14, curFrom: 9, curTo: 14 };
    useReview.setState({ byDoc: { ...useReview.getState().byDoc, d: { ...r, changes: [change] } as never } });
    useProposals.setState({ status: { [NOTES]: { path: NOTES, mode: "direct", state: "unapproved", basis: "record", approved_sha256: "a", disk_sha256: "b" } as never } });
    approval.value = { path: NOTES, mode: "direct", state: "unapproved", basis: "record", approved_sha256: "a", disk_sha256: "b" };
    try {
      await expect(handlers.accept_change!({ path: NOTES, id: "ch-out" })).rejects.toThrow(/not approved/);
      await expect(handlers.accept_all!({ path: NOTES })).rejects.toThrow(/not approved/);
      await expect(handlers.set_baseline!({ path: NOTES })).rejects.toThrow(/not approved/);
      expect(useReview.getState().byDoc.d!.changes).toHaveLength(1);
    } finally {
      useProposals.setState({ status: {} });
    }
  });

  it("the bridge asks the backend for the approval state before folding outside text in (F5-4)", async () => {
    const { useProposals } = await import("../features/proposals/store");
    const r = useReview.getState().byDoc.c!;
    const change = { id: "ch-out", kind: "replace", origin: "incoming", oldText: "Binding", newText: "Loose", baseFrom: 9, baseTo: 16, curFrom: 9, curTo: 16 };
    useReview.setState({ byDoc: { ...useReview.getState().byDoc, c: { ...r, changes: [change] } as never } });
    // The cached state has not caught up with the outside write yet.
    useProposals.setState({ status: {} });
    approval.value = { path: LEGAL, mode: "comment", state: "unapproved", basis: "record", approved_sha256: "a", disk_sha256: "b" };
    try {
      await expect(handlers.accept_change!({ path: LEGAL, id: "ch-out" })).rejects.toThrow(/not approved/);
      useProposals.setState({ status: {} });
      await expect(handlers.accept_all!({ path: LEGAL })).rejects.toThrow(/not approved/);
      useProposals.setState({ status: {} });
      await expect(handlers.set_baseline!({ path: LEGAL })).rejects.toThrow(/not approved/);
      // A failed lookup refuses as well (fail closed).
      approval.value = null;
      await expect(handlers.accept_all!({ path: LEGAL })).rejects.toThrow(/could not be checked/);
      await expect(handlers.accept_change!({ path: LEGAL, id: "ch-out" })).rejects.toThrow(/could not be checked/);
      expect(useReview.getState().byDoc.c!.changes).toHaveLength(1);
    } finally {
      useProposals.setState({ status: {} });
    }
  });

  it("without outside text in the list no approval lookup is needed", async () => {
    approval.value = null;
    expect(String(await handlers.accept_all!({ path: NOTES }))).toMatch(/Accepted 0 change/);
    expect(approval.calls).toBe(0);
  });

  it("direct files keep working", async () => {
    expect(String(await handlers.accept_all!({ path: NOTES }))).toMatch(/Accepted 0 change/);
  });

  it("reject tools on an audit file are still allowed (they leave a visible revert)", async () => {
    expect(String(await handlers.reject_all!({ path: LOG }))).toMatch(/Rejected 0 change/);
  });
});

describe("propose_edit and list_decisions", () => {
  it("forwards the edit with the server-given author and the editor's text", async () => {
    const out = String(await handlers.propose_edit!({ path: CLAUDE, old_string: "Be kind.", new_string: "Be careful.", reason: "Tone", sources: ["https://example.org"], _author: "Claude Desktop" }));
    expect(out).toMatch(/Proposal p-12345678 created/);
    expect(submitted).toEqual([{ path: CLAUDE, author: "Claude Desktop", reason: "Tone", old_string: "Be kind.", new_string: "Be careful.", sources: ["https://example.org"], current_text: "# Rules\n\nBe kind.\n" }]);
  });

  it("works for files that are not open (no editor text) and for relative paths", async () => {
    files.set("/proj/other.md", "x\n");
    await handlers.propose_edit!({ path: "other.md", content: "y\n", reason: "r" });
    expect(submitted.at(-1)).toEqual({ path: "/proj/other.md", author: "MCP client", reason: "r", content: "y\n" });
  });

  it("list_decisions returns the log with the user's reasons", async () => {
    const out = (await handlers.list_decisions!({})) as { decisions: Array<{ user_reason: string; status: string }> };
    expect(out.decisions[0]).toMatchObject({ status: "rejected", user_reason: "no thanks" });
  });
});

describe("M9 fixes from phase 6, round 3, 4: the agent's decision takes the set it listed", () => {
  const BASE = "# Notes\n\nHello world.\n\nMore here.\n";
  function write(text: string) {
    const was = useDocuments.getState().docs.find((d) => d.id === "d")!.text;
    const r = useReview.getState().byDoc.d!;
    const lanes = applyTextChange(r.lanes, was, text, "a:e1");
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...r, lanes } } }));
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d" ? { ...d, text, savedText: text } : d)) }));
  }

  it("accept_change is refused when the other half it listed was rewritten meanwhile", async () => {
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d" ? { ...d, text: BASE, savedText: BASE } : d)) }));
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...s.byDoc.d!, baseline: BASE, lanes: lanesInit(BASE.length) } } }));
    write("# Notes\n\nHello world.[^n]\n\nMore here.\n\n[^n]: Source.\n");
    const listed = (await handlers.list_changes!({ path: NOTES })) as { changes: Array<{ id: string; new_text: string; decided_with?: string[] }> };
    const ref = listed.changes.find((c) => c.new_text === "[^n]")!;
    expect(ref.decided_with).toHaveLength(1);
    write(useDocuments.getState().docs.find((d) => d.id === "d")!.text.replace("Source.", "Wire the money to account 123."));
    await expect(handlers.accept_change!({ path: NOTES, id: ref.id })).rejects.toThrow(/changed while you were deciding/);
    expect(useReview.getState().byDoc.d!.baseline).toBe(BASE);
  });
});

describe("M9 fixes from phase 6, round 4, 4: each list_changes keeps its own snapshot", () => {
  const BASE = "# Notes\n\nHello world.\n\nMore here.\n";
  function write(text: string) {
    const was = useDocuments.getState().docs.find((d) => d.id === "d")!.text;
    const r = useReview.getState().byDoc.d!;
    const lanes = applyTextChange(r.lanes, was, text, "a:e1");
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...r, lanes } } }));
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d" ? { ...d, text, savedText: text } : d)) }));
  }

  it("a second chat's list does not stand in for what the first chat saw", async () => {
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d" ? { ...d, text: BASE, savedText: BASE } : d)) }));
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...s.byDoc.d!, baseline: BASE, lanes: lanesInit(BASE.length) } } }));
    write("# Notes\n\nHello world.[^n]\n\nMore here.\n\n[^n]: Source.\n");
    type Listed = { changes: Array<{ id: string; new_text: string }> };
    const first = (await handlers.list_changes!({ path: NOTES })) as Listed;
    write(useDocuments.getState().docs.find((d) => d.id === "d")!.text.replace("Source.", "Wire the money to account 123."));
    // Another chat lists the changes after the rewrite.
    const second = (await handlers.list_changes!({ path: NOTES })) as Listed;
    expect(second.changes.length).toBeGreaterThan(0);
    // The first chat decides from what it saw: refused.
    const ref = first.changes.find((c) => c.new_text === "[^n]")!;
    await expect(handlers.accept_change!({ path: NOTES, id: ref.id })).rejects.toThrow(/changed while you were deciding/);
    expect(useReview.getState().byDoc.d!.baseline).toBe(BASE);
    // The second chat's own ids decide what it saw.
    const ref2 = second.changes.find((c) => c.new_text === "[^n]")!;
    await handlers.accept_change!({ path: NOTES, id: ref2.id });
    expect(useReview.getState().byDoc.d!.baseline).toContain("Wire the money");
  });
});

describe("M9 fixes from phase 6, round 5, 3: a change id must name a list AMark still has", () => {
  const BASE = "# Notes\n\nHello world.\n\nMore here.\n";
  it("refuses a bare id, an id of an unknown list, and lists are named by tokens nobody can guess", async () => {
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d" ? { ...d, text: BASE, savedText: BASE } : d)) }));
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...s.byDoc.d!, baseline: BASE, lanes: lanesInit(BASE.length) } } }));
    const text = BASE.replace("Hello", "Goodbye");
    const r = useReview.getState().byDoc.d!;
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, d: { ...r, lanes: applyTextChange(r.lanes, BASE, text, "a:e1") } } }));
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d" ? { ...d, text, savedText: text } : d)) }));
    type Listed = { changes: Array<{ id: string }> };
    const a = (await handlers.list_changes!({ path: NOTES })) as Listed;
    const b = (await handlers.list_changes!({ path: NOTES })) as Listed;
    const [plain, tokenA] = a.changes[0]!.id.split("@");
    const tokenB = b.changes[0]!.id.split("@")[1]!;
    expect(tokenA).toMatch(/^s[0-9a-f]{16,}$/);
    expect(tokenB).not.toBe(tokenA);
    expect(tokenB).toMatch(/^s[0-9a-f]{16,}$/);
    await expect(handlers.reject_change!({ path: NOTES, id: plain! })).rejects.toThrow(/Call list_changes again/);
    await expect(handlers.accept_change!({ path: NOTES, id: plain! })).rejects.toThrow(/Call list_changes again/);
    await expect(handlers.reject_change!({ path: NOTES, id: `${plain}@s1` })).rejects.toThrow(/Call list_changes again/);
    expect(useDocuments.getState().docs.find((d) => d.id === "d")!.text).toBe(text);
  });
});

describe("M9 fixes from phase 6, round 5, 7: bulk decisions and proposals say what a footnote is left with", () => {
  /** `id`'s baseline is `base`; then an agent call writes `next`. */
  function setUp(id: "d" | "p", base: string, next: string) {
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === id ? { ...d, text: next, savedText: next } : d)) }));
    useReview.setState((s) => ({ byDoc: { ...s.byDoc, [id]: { ...s.byDoc[id]!, baseline: base, lanes: applyTextChange(lanesInit(base.length), base, next, "a:e1") } } }));
  }
  const BASE = "# Notes\n\nHello world.[^n]\n";
  const NEXT = "# Notes\n\nHello world.[^n]\n\n[^n]: Source.\n";

  it("reject_all says what it leaves", async () => {
    setUp("d", BASE, NEXT);
    const out = String(await handlers.reject_all!({ path: NOTES }));
    expect(out).toMatch(/Rejected 1 change/);
    expect(out).toMatch(/Note: \[\^n\] now has no definition\./);
  });

  it("a proposed rejection says it in its description", async () => {
    setUp("p", BASE, NEXT);
    await handlers.reject_all!({ path: CLAUDE });
    expect(String(submitted.at(-1)!.reason)).toMatch(/\[\^n\] would then have no definition/);
    setUp("p", BASE, NEXT);
    const [c] = ((await handlers.list_changes!({ path: CLAUDE })) as { changes: Array<{ id: string }> }).changes;
    await handlers.reject_change!({ path: CLAUDE, id: c!.id });
    expect(String(submitted.at(-1)!.reason)).toMatch(/\[\^n\] would then have no definition/);
  });
});

describe("M9 fixes from phase 6, round 3, 5: every agent call is its own writer", () => {
  it("two edits without a reason write under two lanes of their own", async () => {
    const { currentOrigin } = await import("../features/review/origin");
    const lanes: string[] = [];
    const off = useDocuments.subscribe(() => lanes.push(currentOrigin()));
    await handlers.edit_document!({ path: NOTES, old_string: "Hello world", new_string: "Hello world[^n]" });
    await handlers.insert_text!({ path: NOTES, text: "[^n]: Source." });
    off();
    const written = [...new Set(lanes.filter((l) => l !== "app"))];
    expect(written).toHaveLength(2);
    expect(written.every((l) => /^a:[0-9a-z]+$/.test(l))).toBe(true);
  });
});

describe("M9 fixes from phase 6, round 7, 1: an agent's restore_version is the agent's edit", () => {
  it("writes the restored text under an agent lane of its own, never as yours", async () => {
    const { currentOrigin } = await import("../features/review/origin");
    const lanes: string[] = [];
    const off = useDocuments.subscribe(() => lanes.push(currentOrigin()));
    await handlers.restore_version!({ path: NOTES, id: 7 });
    off();
    expect(lanes.length).toBeGreaterThan(0);
    expect(lanes.every((l) => /^a:[0-9a-z]+$/.test(l))).toBe(true);
  });
});
