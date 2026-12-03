// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => {
  const baselines = new Map<string, Record<string, unknown>>();
  const snaps: Array<{ path: string; content: string; cause: string }> = [];
  const overwritten: string[] = [];
  const conflicts = new Map<string, string | null>();
  const diskWrites: string[] = [];
  let failSave = false;
  return {
    diskWrites,
    setFailSave: (v: boolean) => void (failSave = v),
    baselines,
    snaps,
    overwritten,
    conflicts,
    reviewIpc: {
      userName: async () => "Tester",
      baselineGet: async (p: string) => baselines.get(p) ?? null,
      baselineSet: async (p: string, patch: Record<string, unknown>) => {
        baselines.set(p, { ...(baselines.get(p) ?? { origin_kind: "file", origin_ref: null, origin_label: null }), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
        return "doc-id";
      },
      snapshotCreate: async (path: string, content: string, cause: string) => {
        snaps.push({ path, content, cause });
        return { id: snaps.length, cause, name: null, inserted_at: "", size: content.length };
      },
      overwrittenAdd: async (_p: string, body: string) => void overwritten.push(body),
      conflictGet: async (p: string) => conflicts.get(p) ?? null,
      conflictSet: async (p: string, j: string | null) => void conflicts.set(p, j),
      watchPaths: async () => undefined,
      onFileChanged: async () => () => undefined,
    },
    ipc: {
      prefsSet: async () => ({}),
      writeFile: async () => 0,
      writeFileIfUnchanged: async (_p: string, _h: string, c: string) => {
        diskWrites.push(c);
        return { written: !failSave, hash: "h", mtimeMs: 1 };
      },
      readFile: async () => ({ content: "", mtime_ms: 1, hash: "h" }),
    },
  };
});
vi.mock("../../lib/ipc", () => ({ ...ipcMock, errorMessage: (e: unknown) => String(e) }));

import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { acceptAll, acceptChange, adoptAccepted, adoptAcceptedClosed, expectAccepted, onFileChanged, recompute, rejectChange, resolveConflict, startReview } from "./service";
import { accept, acceptEverything, compareFromNow, needsApproval, reject } from "./decide";
import { acceptOutside } from "./service";
import { useProposals } from "../proposals/store";
import { runUndo, useUndo } from "./undo";
import { reasonForEdits } from "./reasons";
import { getReview } from "./store";
import { registerEditor } from "../editor/formatCommands";

const PATH = "/x/a.md";
const BASE = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph.\n";

function seedDoc(text = BASE) {
  useDocuments.setState({
    docs: [{ id: "d1", kind: "file", path: PATH, text, savedText: text, view: "formatted", status: "ready", saveError: null }],
    activeId: "d1",
  });
}
const doc = () => useDocuments.getState().docs[0]!;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  ipcMock.baselines.clear();
  ipcMock.snaps.length = 0;
  ipcMock.overwritten.length = 0;
  ipcMock.conflicts.clear();
  useDocuments.setState({ docs: [], activeId: null });
  await startReview();
  seedDoc();
  await tick();
});

describe("review service", () => {
  it("tracks a file with the opened text as baseline and attributes typing to the app", async () => {
    expect(getReview("d1")?.baseline).toBe(BASE);
    expect(ipcMock.baselines.get(PATH)?.content).toBe(BASE);
    useDocuments.getState().setText("d1", BASE.replace("quick brown", "slow red"));
    recompute("d1");
    const [c] = getReview("d1")!.changes;
    expect(c).toMatchObject({ kind: "replace", oldText: "quick brown", newText: "slow red", origin: "in-app" });
  });

  it("merges an outside write cleanly with typing in flight, as incoming", async () => {
    const typed = BASE.replace("Second paragraph.", "Second paragraph, edited.");
    useDocuments.getState().setText("d1", typed);
    const theirs = BASE + "\nAppended by another tool.\n";
    await onFileChanged({ path: PATH, kind: "modified", content: theirs });
    await tick();
    expect(doc().text).toBe(typed + "\nAppended by another tool.\n");
    expect(doc().savedText).toBe(theirs);
    expect(ipcMock.snaps.map((s) => s.cause)).toContain("outside write");
    expect(ipcMock.overwritten).toContain(typed);
    recompute("d1");
    const origins = getReview("d1")!.changes.map((c) => [c.newText.trim(), c.origin]);
    expect(origins).toEqual([
      [", edited", "in-app"],
      ["Appended by another tool.", "incoming"],
    ]);
  });

  it("takes the new disk text when nothing was edited locally", async () => {
    await onFileChanged({ path: PATH, kind: "modified", content: BASE.replace("lazy", "sleepy") });
    expect(doc().text).toContain("sleepy");
    expect(doc().text).toBe(doc().savedText);
    recompute("d1");
    expect(getReview("d1")!.changes[0]).toMatchObject({ oldText: "lazy", newText: "sleepy", origin: "incoming" });
  });

  it("ignores an unchanged disk text and reports a removed file", async () => {
    await onFileChanged({ path: PATH, kind: "modified", content: BASE });
    expect(ipcMock.snaps).toHaveLength(0);
    await onFileChanged({ path: PATH, kind: "removed", content: null });
    expect(getReview("d1")!.missing).toBe(true);
    await onFileChanged({ path: PATH, kind: "modified", content: BASE + "x" });
    expect(getReview("d1")!.missing).toBe(false);
  });

  it("keeps the editor text on a conflict and offers theirs", async () => {
    const ours = BASE.replace("lazy dog", "LAZY HOUND");
    useDocuments.getState().setText("d1", ours);
    const theirs = BASE.replace("lazy dog", "DOG ON DISK");
    await onFileChanged({ path: PATH, kind: "modified", content: theirs });
    expect(doc().text).toBe(ours);
    expect(getReview("d1")!.conflict?.theirs).toBe(theirs);
    expect(ipcMock.conflicts.get(PATH)).toContain("DOG ON DISK");
    // the foreign text is a durable, protected version BEFORE anything can overwrite it
    expect(ipcMock.snaps).toContainEqual({ path: PATH, content: theirs, cause: "outside-write (conflict)" });
    expect(await resolveConflict("d1", "theirs")).toBe(true);
    expect(doc().text).toBe(theirs);
    // "yours" is kept as a version before it is replaced
    expect(ipcMock.snaps.some((s) => s.content === ours && s.cause.startsWith("outside-write (conflict)"))).toBe(true);
    expect(getReview("d1")!.conflict).toBeNull();
    expect(ipcMock.conflicts.get(PATH)).toBeNull();
  });

  it("clears a conflict only after the chosen resolution was saved", async () => {
    const ours = BASE.replace("lazy dog", "LAZY HOUND");
    useDocuments.getState().setText("d1", ours);
    await onFileChanged({ path: PATH, kind: "modified", content: BASE.replace("lazy dog", "DOG ON DISK") });
    ipcMock.setFailSave(true);
    expect(await resolveConflict("d1", "mine")).toBe(false);
    expect(getReview("d1")!.conflict).not.toBeNull();
    ipcMock.setFailSave(false);
    expect(await resolveConflict("d1", "mine")).toBe(true);
    expect(ipcMock.diskWrites.at(-1)).toBe(ours);
    expect(getReview("d1")!.conflict).toBeNull();
  });

  it("an outside write sees edits the Formatted view has not published yet (flush first)", async () => {
    const pending = BASE.replace("Second paragraph.", "Second paragraph, typed a moment ago.");
    let published = false;
    const un = registerEditor("d1", "formatted", {
      flush: () => {
        if (!published) useDocuments.getState().setText("d1", pending);
        published = true;
      },
      applyText: (t: string) => useDocuments.getState().setText("d1", t),
    } as never);
    const theirs = BASE + "\nAppended by another tool.\n";
    try {
      await onFileChanged({ path: PATH, kind: "modified", content: theirs });
    } finally {
      un();
    }
    expect(doc().text).toBe(pending + "\nAppended by another tool.\n");
  });

  it("accepts into the baseline and rejects by reverting the text", async () => {
    const cur = BASE.replace("quick brown", "slow red").replace("Second paragraph.", "Second paragraph, edited.");
    useDocuments.getState().setText("d1", cur);
    recompute("d1");
    expect(getReview("d1")!.changes).toHaveLength(2);
    acceptChange("d1", getReview("d1")!.changes[0]!.id);
    expect(getReview("d1")!.baseline).toContain("slow red");
    expect(getReview("d1")!.changes).toHaveLength(1);
    rejectChange("d1", getReview("d1")!.changes[0]!.id);
    expect(doc().text).toBe(BASE.replace("quick brown", "slow red"));
    expect(getReview("d1")!.changes).toHaveLength(0);
  });

  it("refuses a change id that outlived a change to the text", async () => {
    useDocuments.getState().setText("d1", BASE.replace("quick brown", "slow red"));
    recompute("d1");
    const stale = getReview("d1")!.changes[0]!.id;
    // the text moves: the hunk with that number is now a different one
    useDocuments.getState().setText("d1", BASE.replace("quick brown", "slow red").replace("lazy dog", "tired cat"));
    recompute("d1");
    expect(() => rejectChange("d1", stale)).toThrow(/moved|list/i);
    expect(() => acceptChange("d1", "ch1")).toThrow();
    expect(doc().text).toContain("tired cat");
  });

  it("detects changes made while the app was closed as incoming", async () => {
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    const changed = BASE.replace("Second paragraph.", "Second paragraph rewritten.");
    ipcMock.baselines.set(PATH, { content: BASE, origin_kind: "file", origin_ref: null, origin_label: null, lanes: null, disk_text: BASE });
    seedDoc(changed);
    await tick();
    expect(ipcMock.snaps).toEqual([{ path: PATH, content: BASE, cause: "outside write" }]);
    recompute("d1");
    expect(getReview("d1")!.changes[0]).toMatchObject({ newText: " rewritten", origin: "incoming" });
  });
});

describe("accepting a proposal (M7, A2-01)", () => {
  const by = { author: "Claude", reason: "tighter wording" };
  const next = BASE.replace("Second paragraph.", "A second, better paragraph.");

  it("goes into the baseline: nothing to decide a second time, and nothing claimed as typing", async () => {
    expect(adoptAccepted(PATH, next, BASE, by)).toBe(true);
    await tick();
    recompute("d1");
    expect(doc().text).toBe(next);
    expect(doc().savedText).toBe(next);
    expect(getReview("d1")!.changes).toEqual([]);
    expect(getReview("d1")!.baseline).toBe(next);
    // What the user changes there afterwards is the user's alone.
    useDocuments.getState().setText("d1", next.replace("better", "best"));
    recompute("d1");
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["in-app"]);
  });

  it("leaves a change that was already waiting where it was", async () => {
    const typed = BASE.replace("quick brown", "slow red");
    useDocuments.getState().setText("d1", typed);
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => ({ ...d, savedText: typed })) }));
    expect(adoptAccepted(PATH, typed.replace("Second paragraph.", "A second, better paragraph."), typed, by)).toBe(true);
    await tick();
    recompute("d1");
    expect(getReview("d1")!.changes.map((c) => [c.oldText, c.newText, c.origin])).toEqual([["quick brown", "slow red", "in-app"]]);
  });

  it("stays listed as the agent's, with the reason, when it rewrites text that is itself waiting", async () => {
    const typed = BASE.replace("quick brown", "slow red");
    useDocuments.getState().setText("d1", typed);
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => ({ ...d, savedText: typed })) }));
    expect(adoptAccepted(PATH, typed.replace("slow red", "careful grey"), typed, by)).toBe(true);
    await tick();
    recompute("d1");
    const [c] = getReview("d1")!.changes;
    expect(c!.newText).toBe("careful grey");
    expect(c!.origin).not.toBe("in-app");
    expect(c!.authors ?? [c!.origin]).toContain("agent");
    expect(reasonForEdits(PATH, c!.agentEdits)).toBe("Accepted proposal from Claude: tighter wording");
  });

  it("the watcher reporting the accepted write first is not an outside change", async () => {
    const cancel = expectAccepted(PATH, BASE, next, by);
    await onFileChanged({ path: PATH, kind: "modified", content: next });
    cancel();
    await tick();
    recompute("d1");
    expect(getReview("d1")!.changes).toEqual([]);
    expect(ipcMock.snaps).toEqual([]);
  });

  it("in a file that is not open, moves the stored review along", async () => {
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    ipcMock.baselines.set(PATH, { content: BASE, origin_kind: "file", origin_ref: null, origin_label: null, lanes: null, disk_text: BASE });
    await adoptAcceptedClosed(PATH, BASE, next, by);
    expect(ipcMock.baselines.get(PATH)).toMatchObject({ content: next, disk_text: next });
    seedDoc(next);
    await tick();
    recompute("d1");
    expect(getReview("d1")!.changes).toEqual([]);
  });
});

describe("bulk actions can be taken back (M7, A2-06)", () => {
  const edited = BASE.replace("quick brown", "slow red");

  it("accept all offers Undo, which brings the changes back with their authors", async () => {
    await onFileChanged({ path: PATH, kind: "modified", content: edited });
    recompute("d1");
    acceptEverything("d1");
    expect(getReview("d1")!.changes).toEqual([]);
    runUndo("d1");
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
    expect(useUndo.getState().byDoc.d1).toBeUndefined();
  });

  it("a rejection of everything that is undone does not turn outside text into typing", async () => {
    await onFileChanged({ path: PATH, kind: "modified", content: edited });
    recompute("d1");
    void reject("d1", "all");
    expect(doc().text).toBe(BASE);
    runUndo("d1");
    expect(doc().text).toBe(edited);
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
  });

  it("comparing from now on offers the earlier baseline back", () => {
    useDocuments.getState().setText("d1", edited);
    recompute("d1");
    compareFromNow("d1");
    expect(getReview("d1")!.changes).toEqual([]);
    runUndo("d1");
    expect(getReview("d1")!.baseline).toBe(BASE);
    expect(getReview("d1")!.changes).toHaveLength(1);
    expect(acceptAll("d1")).toBe(1);
  });
});

describe("data safety (M7 F3)", () => {
  const edited = BASE.replace("quick brown", "slow red");
  const outside = (text: string) => onFileChanged({ path: PATH, kind: "modified", content: text });

  it("Undo of Accept all keeps text written from outside since then as outside (A6)", async () => {
    useDocuments.getState().setText("d1", edited);
    recompute("d1");
    acceptEverything("d1");
    await outside(BASE + "\nOutside line.\n");
    expect(doc().text).toBe(edited + "\nOutside line.\n");
    runUndo("d1");
    recompute("d1");
    expect(getReview("d1")!.changes.map((c) => [c.newText.trim(), c.origin])).toEqual([
      ["slow red", "in-app"],
      ["Outside line.", "incoming"],
    ]);
  });

  it("Undo of Reject all keeps text written from outside since then as outside (A6)", async () => {
    await outside(edited);
    recompute("d1");
    void reject("d1", "all");
    expect(doc().text).toBe(BASE);
    await outside(BASE + "\nOutside line.\n");
    runUndo("d1");
    expect(doc().text).toBe(edited + "\nOutside line.\n");
    recompute("d1");
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming", "incoming"]);
  });

  it("offers stack and do not run out: a later offer keeps the earlier one, and each is undone in turn (N2-02)", () => {
    vi.useFakeTimers();
    try {
      useDocuments.getState().setText("d1", edited);
      recompute("d1");
      acceptEverything("d1");
      const typed = edited.replace("Second paragraph.", "Second paragraph, typed.");
      useDocuments.getState().setText("d1", typed);
      recompute("d1");
      void reject("d1", "all");
      expect(doc().text).toBe(edited);
      vi.advanceTimersByTime(10 * 60_000);
      expect(useUndo.getState().byDoc.d1?.map((o) => o.message)).toEqual(["Accepted 1 change.", "Reverted 1 change."]);
      runUndo("d1");
      expect(doc().text).toBe(typed);
      runUndo("d1");
      recompute("d1");
      expect(getReview("d1")!.changes.map((c) => c.newText.trim())).toEqual(["slow red", ", typed"]);
      expect(useUndo.getState().byDoc.d1).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a single Accept offers the same Undo (N2-03)", () => {
    useDocuments.getState().setText("d1", edited);
    recompute("d1");
    accept("d1", getReview("d1")!.changes[0]!.id);
    expect(getReview("d1")!.changes).toEqual([]);
    expect(useUndo.getState().byDoc.d1?.map((o) => o.message)).toEqual(["Accepted 1 change."]);
    runUndo("d1");
    expect(getReview("d1")!.changes.map((c) => [c.newText, c.origin])).toEqual([["slow red", "in-app"]]);
  });

  it("unapproved outside text is decided in the approval banner, not in the review list (N2-09)", async () => {
    useProposals.setState({ status: { [PATH]: { path: PATH, mode: "propose", state: "unapproved", basis: "record", approved_sha256: "a", disk_sha256: "b" } } });
    try {
      await outside(BASE.replace("Second paragraph.", "Second paragraph from outside."));
      useDocuments.getState().setText("d1", doc().text.replace("quick brown", "slow red"));
      recompute("d1");
      const [own, out] = getReview("d1")!.changes;
      expect([own!.origin, out!.origin]).toEqual(["in-app", "incoming"]);
      expect([needsApproval("d1", own), needsApproval("d1", out), needsApproval("d1")]).toEqual([false, true, true]);
      const before = doc().text;
      accept("d1", out!.id);
      void reject("d1", out!.id);
      acceptEverything("d1");
      void reject("d1", "all");
      expect(doc().text).toBe(before);
      expect(getReview("d1")!.changes).toHaveLength(2);
      expect(useUi.getState().notices.at(-1)?.message).toMatch(/banner/);
      // The user's own typing is still theirs to decide.
      accept("d1", own!.id);
      expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
      // Approving in the banner accepts the outside text in the review too.
      acceptOutside(PATH);
      expect(getReview("d1")!.changes).toEqual([]);
    } finally {
      useProposals.setState({ status: {} });
    }
  });
});
