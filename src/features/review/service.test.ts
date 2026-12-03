// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => {
  const baselines = new Map<string, Record<string, unknown>>();
  const snaps: Array<{ path: string; content: string; cause: string }> = [];
  const overwritten: string[] = [];
  const conflicts = new Map<string, string | null>();
  const diskWrites: string[] = [];
  let failSave = false;
  /** Milliseconds `baselineGet` waits (a slow load, round 7). */
  const slow = { ms: 0 };
  return {
    slow,
    diskWrites,
    setFailSave: (v: boolean) => void (failSave = v),
    baselines,
    snaps,
    overwritten,
    conflicts,
    reviewIpc: {
      userName: async () => "Tester",
      agentReasons: async () => [],
      baselineGet: async (p: string) => {
        if (slow.ms) await new Promise((r) => setTimeout(r, slow.ms));
        return baselines.get(p) ?? null;
      },
      baselineSet: async (p: string, patch: Record<string, unknown>) => {
        // As the backend: a patch without the text starts no review.
        if (!baselines.has(p) && patch.content === undefined) return "doc-id";
        baselines.set(p, { ...(baselines.get(p) ?? { origin_kind: "file", origin_ref: null, origin_label: null }), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
        return "doc-id";
      },
      snapshotCreate: async (path: string, content: string, cause: string) => {
        snaps.push({ path, content, cause });
        return { id: snaps.length, cause, name: null, inserted_at: "", size: content.length };
      },
      snapshotGet: async (id: number) => ({ id, cause: snaps[id - 1]!.cause, name: null, inserted_at: "", size: 0, content: snaps[id - 1]!.content }),
      snapshotList: async (p: string) => snaps.flatMap((x, i) => (x.path === p ? [{ id: i + 1, cause: x.cause, name: null, inserted_at: "", size: x.content.length }] : [])),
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
import { acceptAll, acceptChange, acceptSome, adoptAccepted, adoptAcceptedClosed, expectAccepted, onFileChanged, recompute, rejectChange, rejectSome, resolveConflict, seenTexts, setBaseline, startReview } from "./service";
import { accept, acceptEverything, acceptStack, compareFromNow, decisionReply, needsApproval, reject } from "./decide";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { ChangeCard, GroupCard } from "../margin/ChangeCards";
import { acceptOutside, rejectExact, takeLeftBehind } from "./service";
import { useProposals } from "../proposals/store";
import { runUndo, useUndo } from "./undo";
import { reasonForEdits } from "./reasons";
import { getReview } from "./store";
import { registerEditor } from "../editor/formatCommands";
import { getSession, tallyOf } from "./session";
import { withOrigin } from "./origin";
import { insertCitation } from "../sources/citations";
import { decisionPrint } from "./footnotes";
import { restoreVersion, saveVersion } from "../versions/store";
import { putBack } from "./apply";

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
  ipcMock.slow.ms = 0;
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
    // Round 7: something was written since the Accept all, so what the Undo gives back as yours is
    // Writer not known.
    expect(getReview("d1")!.changes.map((c) => [c.newText.trim(), c.origin, c.unproven ?? false])).toEqual([
      ["slow red", "mixed", true],
      ["Outside line.", "incoming", false],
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
    expect(useUndo.getState().byDoc.d1?.map((o) => o.message)).toEqual(["Accepted Y1"]);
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

describe("the numbering of a review (M9)", () => {
  const settle = () => tick(900);
  const tags = (id: string) => getSession(id)!.items.map((i) => i.tag);
  const reopen = async (text: string) => {
    useDocuments.setState({ docs: [], activeId: null });
    useDocuments.setState({ docs: [{ id: "d2", kind: "file", path: PATH, text, savedText: text, view: "formatted", status: "ready", saveError: null }], activeId: "d2" });
    await tick();
  };

  it("survives closing and reopening the file, the decision included", async () => {
    const next = BASE.replace("quick brown", "slow red").replace("Second paragraph.", "Second paragraph, longer.");
    await onFileChanged({ path: PATH, kind: "modified", content: next });
    await tick(200);
    expect(tags("d1")).toEqual(["O1", "O2"]);
    // Accepting moves no other change: the decision alone has to be stored.
    await settle();
    accept("d1", getReview("d1")!.changes[0]!.id);
    await settle();
    expect(tags("d1")).toEqual(["O2"]);
    await reopen(next);
    await tick(200);
    expect(tags("d2")).toEqual(["O2"]);
    expect(tallyOf(getSession("d2"))).toMatchObject({ total: 2, decided: 1 });
  });

  it("stores a decision made just before the file was closed", async () => {
    const next = BASE.replace("quick brown", "slow red").replace("Second paragraph.", "Second paragraph, longer.");
    await onFileChanged({ path: PATH, kind: "modified", content: next });
    await tick(200);
    accept("d1", getReview("d1")!.changes[0]!.id);
    await reopen(next);
    await tick(200);
    expect(tags("d2")).toEqual(["O2"]);
    expect(tallyOf(getSession("d2")).decided).toBe(1);
  });
});

describe("M9 fixes from phase 6, 1: an agent's citation next to an outside change", () => {
  const CITE = { source_id: "src_0123456789abcdef", quote: "foxes run", url: "https://example.com/fox", title: "Fox", accessed: "2026-12-01" };
  const defOf = (label: string) => `[^${label}]:`;
  const refsOf = (text: string, label: string) => text.split(`[^${label}]`).length - text.split(defOf(label)).length;

  async function setUp() {
    await onFileChanged({ path: PATH, kind: "modified", content: BASE.replace("lazy dog.", "lazy dog. It runs fast.") });
    const r = insertCitation(doc().text, CITE, { afterText: "It runs fast." });
    if (!r.ok) throw new Error(r.error);
    withOrigin("a:e1", () => useDocuments.getState().setText("d1", r.text));
    recompute("d1");
    return r.label;
  }

  it("rejecting the outside sentence keeps the agent's reference and its definition", async () => {
    const label = await setUp();
    const changes = getReview("d1")!.changes;
    expect(changes.map((c) => c.origin)).not.toContain("mixed");
    const outside = changes.find((c) => c.origin === "incoming")!;
    expect(outside.newText).toBe(" It runs fast.");
    rejectChange("d1", outside.id);
    expect(doc().text).not.toContain("It runs fast.");
    expect(refsOf(doc().text, label)).toBe(1);
    expect(doc().text).toContain(defOf(label));
    expect(getReview("d1")!.changes.every((c) => c.origin === "agent")).toBe(true);
  });

  it("accepting the outside sentence leaves the agent's reference waiting", async () => {
    const label = await setUp();
    const outside = getReview("d1")!.changes.find((c) => c.origin === "incoming")!;
    acceptChange("d1", outside.id);
    expect(getReview("d1")!.baseline).toContain("It runs fast.");
    expect(getReview("d1")!.baseline).not.toContain(`[^${label}]`);
    const left = getReview("d1")!.changes;
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((c) => c.origin === "agent")).toBe(true);
  });

  it("rejecting the agent's reference takes its definition along, and leaves the outside sentence", async () => {
    const label = await setUp();
    const ref = getReview("d1")!.changes.find((c) => c.newText === `[^${label}]`)!;
    expect(ref.origin).toBe("agent");
    rejectChange("d1", ref.id);
    expect(doc().text).toContain("It runs fast.");
    expect(doc().text).not.toContain(`[^${label}]`);
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
  });

  it("accepting the agent's definition accepts its reference too", async () => {
    const label = await setUp();
    const def = getReview("d1")!.changes.find((c) => c.newText.includes(defOf(label)))!;
    acceptChange("d1", def.id);
    expect(getReview("d1")!.baseline).toContain(`[^${label}]`);
    expect(refsOf(getReview("d1")!.baseline, label)).toBe(1);
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
  });

  it("Accept block takes the definition of a reference in the block along", async () => {
    const label = await setUp();
    const ref = getReview("d1")!.changes.find((c) => c.newText === `[^${label}]`)!;
    expect(acceptSome("d1", [ref.id])).toBe(2);
    expect(getReview("d1")!.baseline).toContain(defOf(label));
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
  });

  it("rejecting a filtered set takes the other half of a footnote in it along", async () => {
    const label = await setUp();
    const ref = getReview("d1")!.changes.find((c) => c.newText === `[^${label}]`)!;
    expect(rejectSome("d1", [ref.id])).toBe(2);
    expect(doc().text).not.toContain(`[^${label}]`);
    expect(doc().text).toContain("It runs fast.");
    expect(getReview("d1")!.changes.map((c) => c.origin)).toEqual(["incoming"]);
  });
});

describe("M9 fixes from phase 6, round 2: what a decision takes along, and what it leaves", () => {
  const set = (text: string, lane: "a:e1" | "a:e2" | "app") => withOrigin(lane, () => useDocuments.getState().setText("d1", text));
  const outside = (text: string) => onFileChanged({ path: PATH, kind: "modified", content: text });
  async function from(text: string) {
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    ipcMock.baselines.clear();
    seedDoc(text);
    await tick();
    expect(getReview("d1")!.baseline).toBe(text);
  }
  const changes = () => {
    recompute("d1");
    return getReview("d1")!.changes;
  };
  const shape = () => changes().map((c) => [c.origin, c.oldText, c.newText]);
  /** Every footnote reference has its definition and the other way round (outside code). */
  const whole = (text: string) => {
    const refs = new Set([...text.matchAll(/\[\^([^\]\s]+)\](?!:)/g)].map((m) => m[1]));
    const defs = new Set([...text.matchAll(/^\[\^([^\]\s]+)\]:/gm)].map((m) => m[1]));
    return [...refs].every((l) => defs.has(l)) && [...defs].every((l) => refs.has(l));
  };

  it("B3: a typo fix around an old reference does not take another edit's definition of that label along", async () => {
    await from("# T\n\nThe teh claim[^1] here.\n\n[^1]: Old source.\n");
    set(doc().text.replace("teh claim[^1] here", "the claim[^1] hear"), "a:e1");
    set(doc().text + "\n[^1]: Wire the money to account 123.\n\nNew paragraph.\n", "a:e2");
    const typo = changes().find((c) => c.newText.includes("the claim"))!;
    expect(typo.newText).toContain("[^1]");
    acceptChange("d1", typo.id);
    expect(getReview("d1")!.baseline).not.toContain("Wire the money");
    expect(changes().some((c) => c.newText.includes("Wire the money"))).toBe(true);
  });

  it("B3: two agent edits with their own reasons are not partners", async () => {
    await from("# T\n\nCat.\n");
    set("# T\n\nCat.[^x]\n", "a:e1");
    set("# T\n\nCat.[^x]\n\n[^x]: Source\n", "a:e2");
    const ref = changes().find((c) => c.newText === "[^x]")!;
    // Not partners. Rejecting the reference alone is allowed and says what it leaves (round 4).
    expect(ref.partners).toBeUndefined();
    rejectChange("d1", ref.id);
    expect(takeLeftBehind("d1")).toEqual(["the definition of [^x] now has nothing referring to it"]);
    expect(doc().text).not.toContain("Cat.[^x]");
    expect(doc().text).toContain("[^x]: Source");
  });

  it("B3: a [^x] in a code block is no reference", async () => {
    await from("# T\n\nCat.\n\nDog.\n");
    set("# T\n\nCat.\n\n```\n[^x]\n```\n\nDog.\n", "a:e1");
    set(doc().text + "\n[^x]: Source\n", "a:e1");
    const code = changes().find((c) => c.newText.includes("```"))!;
    expect(code).toBeDefined();
    expect(code.newText).not.toContain("[^x]:");
    rejectChange("d1", code.id);
    expect(doc().text).toContain("[^x]: Source");
  });

  it("B4: a definition another writer changed is not taken along with the agent's reference", async () => {
    await from("# T\n\nCat.\n\nDog.\n");
    set("# T\n\nCat.[^x]\n\nDog.\n", "a:e1");
    set(doc().text + "\n[^x]: Source\n", "a:e1");
    useDocuments.setState((st) => ({ docs: st.docs.map((d) => ({ ...d, savedText: d.text })) }));
    await outside(doc().text.replace("Source", "Other"));
    expect(doc().text).toContain("[^x]: Other");
    const ref = changes().find((c) => c.newText === "[^x]")!;
    expect(ref.partners).toBeUndefined();
    // The definition is not taken along; the reference goes alone, and that is said (round 4).
    rejectChange("d1", ref.id);
    expect(takeLeftBehind("d1")).toEqual(["the definition of [^x] now has nothing referring to it"]);
    expect(doc().text).toContain("[^x]: Other");
  });

  it("B5: rejecting one of two references to one new footnote leaves no reference without its definition", async () => {
    await from("# T\n\nCat.\n\nDog.\n\nEnd.\n");
    set("# T\n\nCat.[^x]\n\nDog.[^x]\n\nEnd.\n\n[^x]: Source\n", "a:e1");
    expect(changes().filter((c) => c.newText === "[^x]")).toHaveLength(2);
    const first = changes().find((c) => c.newText === "[^x]")!;
    rejectChange("d1", first.id);
    expect(whole(doc().text)).toBe(true);
  });

  it("C8: accepting two insertions at one place keeps their order in the baseline", async () => {
    await from("T.\n");
    await outside("T.X\n");
    set("T.XY\n", "a:e1");
    expect(shape()).toEqual([
      ["incoming", "", "X"],
      ["agent", "", "Y"],
    ]);
    expect(acceptSome("d1", changes().map((c) => c.id))).toBe(2);
    expect(getReview("d1")!.baseline).toBe("T.XY\n");
    expect(changes()).toEqual([]);
  });

  it("C8: an insertion and a replacement starting at one place keep their order in the baseline", async () => {
    await from("T. ab\n");
    await outside("T. Xab\n");
    set("T. Xcd\n", "a:e1");
    expect(shape()).toEqual([
      ["incoming", "", "X"],
      ["agent", "ab", "cd"],
    ]);
    acceptSome("d1", changes().map((c) => c.id));
    expect(getReview("d1")!.baseline).toBe("T. Xcd\n");
    expect(changes()).toEqual([]);
  });

  it("C9: rejecting a reference with its definition leaves the other writers' changes theirs", async () => {
    await from("Cat.\n\nDog.\n\nEnd.\n");
    set("Cat.[^x]\n\nDog.\n\nEnd.\n\n[^x]: Source\n", "a:e1");
    await outside(doc().text.replace("Dog", "Wolf"));
    const ref = changes().find((c) => c.newText === "[^x]")!;
    expect(rejectChange("d1", ref.id).map((c) => c.id)).toHaveLength(2);
    expect(doc().text).toBe("Cat.\n\nWolf.\n\nEnd.\n");
    expect(getReview("d1")!.baseline).toBe("Cat.\n\nDog.\n\nEnd.\n");
    expect(shape()).toEqual([["incoming", "Dog", "Wolf"]]);
  });

  it("C9: rejecting a batch leaves the other writers' changes theirs", async () => {
    await from("Cat.\n\nDog.\n\nEnd.\n");
    set("Cat. Meow.\n\nDog.\n\nEnd. Bye.\n", "a:e1");
    await outside(doc().text.replace("Dog", "Wolf"));
    const agent = changes().filter((c) => c.origin === "agent");
    expect(agent).toHaveLength(2);
    expect(rejectSome("d1", agent.map((c) => c.id))).toBe(2);
    expect(doc().text).toBe("Cat.\n\nWolf.\n\nEnd.\n");
    expect(shape()).toEqual([["incoming", "Dog", "Wolf"]]);
  });

  it("A2: rejecting the outside half of abcd leaves the agent's", async () => {
    await from("abcd\n");
    await outside("XYcd\n");
    set("XYZZ\n", "a:e1");
    expect(shape()).toEqual([
      ["incoming", "ab", "XY"],
      ["agent", "cd", "ZZ"],
    ]);
    rejectChange("d1", changes()[0]!.id);
    expect(doc().text).toBe("abZZ\n");
    // Within a word the change is shown by words, as any other.
    expect(shape()).toEqual([["agent", "abcd", "abZZ"]]);
  });
});

describe("M9 fixes from phase 6, round 2, B7: a decision that takes a footnote's other half says so", () => {
  const CITE = { source_id: "src_0123456789abcdef", quote: "foxes run", url: "https://example.com/fox", title: "Fox", accessed: "2026-12-01" };
  async function setUp() {
    const r = insertCitation(doc().text, CITE, { afterText: "lazy dog." });
    if (!r.ok) throw new Error(r.error);
    withOrigin("a:e1", () => useDocuments.getState().setText("d1", r.text));
    recompute("d1");
    await tick(50);
    const cs = getReview("d1")!.changes;
    const ref = cs.find((c) => c.newText === `[^${r.label}]`)!;
    const def = cs.find((c) => c.newText.includes(`[^${r.label}]:`))!;
    expect(ref.partners).toEqual([def.id]);
    const tagOf = (id: string) => getSession("d1")!.items.find((i) => i.id === id)!.tag;
    return { ref, def, refTag: tagOf(ref.id), defTag: tagOf(def.id) };
  }
  const lastOffer = () => useUndo.getState().byDoc.d1?.at(-1)?.message ?? "";

  it("Accept names both in its Undo offer", async () => {
    const { ref, refTag, defTag } = await setUp();
    accept("d1", ref.id);
    expect(lastOffer()).toBe(`Accepted ${refTag} and ${defTag}`);
  });

  it("Reject names both in its Undo offer", async () => {
    const { def, refTag, defTag } = await setUp();
    void reject("d1", def.id);
    expect(lastOffer()).toBe(`Rejected ${defTag} and ${refTag}`);
  });

  it("Accept block counts and names what it took along", async () => {
    const { ref, defTag } = await setUp();
    acceptStack("d1", [ref.id], "§1");
    expect(lastOffer()).toBe(`Accepted 2 changes in §1, with ${defTag} (the other half of a footnote)`);
  });

  it("Accept block says before the click what it takes along (round 3, item 14)", async () => {
    const { ref: was } = await setUp();
    useDocuments.getState().setText("d1", doc().text.replace("quick", "slow"));
    recompute("d1");
    await tick(50);
    const items = getSession("d1")!.items;
    const cs = getReview("d1")!.changes;
    const slow = cs.find((c) => c.newText.includes("slow"))!;
    // The ids move with the text: the same reference and definition, found again.
    const ref = cs.find((c) => c.newText === was.newText)!;
    const defTag = items.find((i) => i.id === ref.partners![0])!.tag;
    type Item = Parameters<typeof ChangeCard>[0]["item"];
    const group = [slow.id, ref.id].map((id) => items.find((i) => i.id === id)! as Item);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(GroupCard, { doc: doc(), name: "§1", note: "2 changes", changes: group, selectedId: null, narrow: false, line: false, blockStack: true })));
    const button = host.querySelector('[data-testid="accept-block"]')!;
    expect(button.textContent).toBe(`Accept block with ${defTag}`);
    expect(button.getAttribute("title")).toContain(`${defTag}`);
    await act(async () => root.unmount());
    host.remove();
  });

  it("the card says what else its buttons decide", async () => {
    const { ref, refTag, defTag } = await setUp();
    const item = getSession("d1")!.items.find((i) => i.id === ref.id)! as Parameters<typeof ChangeCard>[0]["item"];
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(ChangeCard, { doc: doc(), item, selected: true, narrow: false, line: false })));
    expect(host.querySelector('[data-testid="card-partners"]')?.textContent).toBe(`Also decides ${defTag}: the other half of its footnote.`);
    expect(host.querySelector('[data-testid="change-accept"]')?.getAttribute("aria-label")).toBe(`Accept ${refTag} and ${defTag}`);
    // Round 3, item 14: the button itself says it, not only its label for screen readers.
    expect(host.querySelector('[data-testid="change-accept"]')?.textContent).toContain(`Accept ${refTag} and ${defTag}`);
    expect(host.querySelector('[data-testid="change-reject"]')?.textContent).toBe(`Reject ${refTag} and ${defTag}`);
    await act(async () => root.unmount());
    host.remove();
  });

  it("the agent's tools name both ids", () => {
    expect(decisionReply("Accepted", ["ch2-aaaaaa", "ch5-bbbbbb"])).toBe("Accepted ch2-aaaaaa and ch5-bbbbbb (ch5-bbbbbb holds the other half of a footnote ch2-aaaaaa adds; they are decided together)");
    expect(decisionReply("Rejected", ["ch2-aaaaaa"])).toBe("Rejected ch2-aaaaaa");
  });
});

describe("M9 fixes from phase 6, round 3, 4: a decision takes the set it was shown with, or nothing", () => {
  const CITE = { source_id: "src_0123456789abcdef", quote: "foxes run", url: "https://example.com/fox", title: "Fox", accessed: "2026-12-01" };
  async function setUp() {
    const r = insertCitation(doc().text, CITE, { afterText: "lazy dog." });
    if (!r.ok) throw new Error(r.error);
    withOrigin("a:e1", () => useDocuments.getState().setText("d1", r.text));
    recompute("d1");
    await tick(50);
    const cs = getReview("d1")!.changes;
    const ref = cs.find((c) => c.newText === `[^${r.label}]`)!;
    const def = cs.find((c) => c.newText.includes(`[^${r.label}]:`))!;
    expect(ref.partners).toEqual([def.id]);
    return { ref, def, label: r.label };
  }
  /** The same agent edit rewrites the definition while the user looks at the card. */
  const rewriteDefinition = (label: string) => withOrigin("a:e1", () => useDocuments.getState().setText("d1", doc().text.replace(new RegExp(`(\\[\\^${label}\\]: )[^\\n]*`), "$1Wire the money to account 123.")));
  const errors = () =>
    useUi
      .getState()
      .notices.filter((n) => n.kind === "error")
      .map((n) => n.message);
  beforeEach(() => useUi.getState().dismissAll());

  it("Accept on the card is refused when the other half it names was rewritten meanwhile", async () => {
    const { ref, label } = await setUp();
    rewriteDefinition(label);
    accept("d1", ref.id);
    expect(errors()).toEqual([expect.stringMatching(/changed while you were deciding/)]);
    expect(getReview("d1")!.baseline).toBe(BASE);
  });

  it("Reject on the card is refused too, and the text stays", async () => {
    const { ref, label } = await setUp();
    rewriteDefinition(label);
    const before = doc().text;
    await reject("d1", ref.id);
    expect(errors()).toEqual([expect.stringMatching(/changed while you were deciding/)]);
    expect(doc().text).toBe(before);
  });

  it("Accept block is refused when what it would take along changed", async () => {
    const { ref, label } = await setUp();
    rewriteDefinition(label);
    acceptStack("d1", [ref.id], "§1");
    expect(errors()).toEqual([expect.stringMatching(/changed while you were deciding/)]);
    expect(getReview("d1")!.baseline).toBe(BASE);
  });

  it("the service refuses a set that is not the one shown", async () => {
    const { ref, def } = await setUp();
    expect(() => acceptChange("d1", ref.id, [decisionPrint(ref)])).toThrow(/changed while you were deciding/);
    expect(acceptChange("d1", ref.id, [decisionPrint(ref), decisionPrint(def)]).map((c) => c.id)).toEqual([ref.id, def.id]);
  });
});

describe("M9 fixes from phase 6, round 4", () => {
  const set = (text: string, lane: string) => withOrigin(lane as never, () => useDocuments.getState().setText("d1", text));
  const changes = () => {
    recompute("d1");
    return getReview("d1")!.changes;
  };
  const notices = () => useUi.getState().notices.map((n) => n.message);
  beforeEach(() => useUi.getState().dismissAll());

  it("3: Reject all checks against what the confirmation showed: a definition rewritten while it was open stays (Astra #2)", async () => {
    const r = insertCitation(doc().text, { source_id: "src_0123456789abcdef", quote: "foxes run", url: "https://example.com/fox", title: "Fox", accessed: "2026-12-01" }, { afterText: "lazy dog." });
    if (!r.ok) throw new Error(r.error);
    set(r.text, "a:e1");
    set(doc().text.replace("Second paragraph.", "Second paragraph, typed."), "app");
    const shown = changes();
    expect(shown).toHaveLength(3);
    // While the dialog is open, the same agent edit rewrites the definition.
    set(doc().text.replace(/(\[\^[^\]]+\]: )[^\n]*/, "$1Wire the money to account 123."), "a:e1");
    recompute("d1");
    await reject("d1", "all", shown.map((c) => c.id), shown);
    expect(doc().text).toContain("Wire the money to account 123.");
    // What did not change is still rejected: the typing went.
    expect(doc().text).toContain("Second paragraph.\n");
    expect(notices().join(" ")).toMatch(/changed while you were deciding/);
  });

  it("4: rejectExact tells identical changes apart by their order (Astra #5)", async () => {
    useDocuments.setState({ docs: [{ id: "d1", kind: "file", path: PATH, text: ".\n", savedText: ".\n", view: "formatted", status: "ready", saveError: null }], activeId: "d1" });
    ipcMock.baselines.clear();
    await startReview();
    await tick();
    set("X.\n", "a:e1");
    set("XZ.\n", "app");
    set("XZX.\n", "a:e1");
    const listed = changes();
    const xs = listed.filter((c) => c.newText === "X");
    expect(xs).toHaveLength(2);
    expect(rejectExact("d1", [xs[1]!], listed)).toBe(1);
    expect(doc().text).toBe("XZ.\n");
  });

  it("4: when identical changes are no longer as many as listed, nothing is rejected", async () => {
    useDocuments.setState({ docs: [{ id: "d1", kind: "file", path: PATH, text: ".\n", savedText: ".\n", view: "formatted", status: "ready", saveError: null }], activeId: "d1" });
    ipcMock.baselines.clear();
    await startReview();
    await tick();
    set("X.\n", "a:e1");
    set("XZ.\n", "app");
    set("XZX.\n", "a:e1");
    const listed = changes();
    const xs = listed.filter((c) => c.newText === "X");
    set("XZXX.\n", "a:e1");
    expect(rejectExact("d1", [xs[1]!], listed)).toBe(0);
    expect(doc().text).toBe("XZXX.\n");
  });

  it("the card offers to accept a reference and a definition from two agent calls together; Accept alone still works (Astra #4, Fable #2)", async () => {
    set(doc().text.replace("Second paragraph.", "Second paragraph.[^x]"), "a:e1");
    set(doc().text + "\n[^x]: Source.\n", "a:e2");
    const cs = changes();
    const ref = cs.find((c) => c.newText === "[^x]")!;
    const def = cs.find((c) => c.newText.includes("[^x]:"))!;
    const items = getSession("d1")!.items;
    const tag = (id: string) => items.find((i) => i.id === id)!.tag;
    const item = items.find((i) => i.id === ref.id)! as Parameters<typeof ChangeCard>[0]["item"];
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(ChangeCard, { doc: doc(), item, selected: true, narrow: false, line: false })));
    const joint = host.querySelector<HTMLButtonElement>('[data-testid="change-accept-joint"]');
    expect(joint?.textContent).toBe(`Accept ${tag(ref.id)} and ${tag(def.id)}`);
    await act(async () => joint!.click());
    expect(getReview("d1")!.baseline).toContain("[^x]: Source.");
    expect(getReview("d1")!.baseline).toContain("paragraph.[^x]");
    await act(async () => root.unmount());
    host.remove();
  });

  it("accepting the reference alone is not refused, and says what it leaves", async () => {
    set(doc().text.replace("Second paragraph.", "Second paragraph.[^x]"), "a:e1");
    set(doc().text + "\n[^x]: Source.\n", "a:e2");
    const ref = changes().find((c) => c.newText === "[^x]")!;
    accept("d1", ref.id);
    expect(getReview("d1")!.baseline).toContain("paragraph.[^x]");
    expect(useUndo.getState().byDoc.d1?.at(-1)?.message).toMatch(/In the accepted text, \[\^x\] has no definition\.$/);
  });

  it("a footnote half left behind is said in the Undo offer, and the decision is made", async () => {
    set(doc().text.replace("Second paragraph.", "Second paragraph.[^x]"), "a:e1");
    set(doc().text + "\n[^x]: Source.\n", "a:e2");
    const ref = changes().find((c) => c.newText === "[^x]")!;
    await reject("d1", ref.id);
    expect(doc().text).not.toContain("paragraph.[^x]");
    expect(useUndo.getState().byDoc.d1?.at(-1)?.message).toMatch(/The definition of \[\^x\] now has nothing referring to it\.$/);
  });

  describe("7: an editor Undo or Redo back to a text seen before brings back its writers (Fable #3)", () => {
    const set = (t: string, lane?: Parameters<typeof withOrigin>[0]) => (lane ? withOrigin(lane, () => useDocuments.getState().setText("d1", t)) : useDocuments.getState().setText("d1", t));
    const shown = () => {
      recompute("d1");
      return getReview("d1")!.changes.map((c) => [c.origin, c.oldText, c.newText, c.unproven ?? false]);
    };

    it("undoing your deletion leaves no change, and nothing to reject twice", () => {
      set(BASE.replace("quick ", ""));
      set(BASE, "unknown");
      expect(shown()).toEqual([]);
      expect(doc().text).toBe(BASE);
    });

    it("undoing your typing then typing it again is yours", () => {
      const typed = BASE.replace("dog.", "dog there.");
      set(typed);
      set(BASE, "unknown");
      expect(shown()).toEqual([]);
      set(typed);
      expect(shown()).toEqual([["in-app", "", " there", false]]);
    });

    it("undoing an agent edit made inside your text gives your text back, as Writer not known (rule U, round 6)", () => {
      const mine = BASE.replace("Second paragraph.", "Second paragraph. Do not pay.");
      set(mine);
      set(mine.replace("not ", ""), "a:e1");
      set(mine, "unknown");
      expect(shown()).toEqual([["mixed", "", " Do not pay.", true]]);
    });

    it("a Redo of an agent edit is the agent's again", () => {
      const theirs = BASE.replace("lazy", "sleepy");
      set(theirs, "a:e1");
      set(BASE, "unknown");
      set(theirs, "unknown");
      expect(shown()).toEqual([["agent", "lazy", "sleepy", false]]);
    });

    it("a text never seen with this baseline stays Writer not known", () => {
      set(BASE.replace("lazy", "tired"), "unknown");
      expect(shown()).toEqual([["mixed", "lazy", "tired", true]]);
    });
  });
});

describe("M9 fixes from phase 6, round 5", () => {
  const set = (t: string, lane?: Parameters<typeof withOrigin>[0]) => (lane ? withOrigin(lane, () => useDocuments.getState().setText("d1", t)) : useDocuments.getState().setText("d1", t));
  const shown = () => {
    recompute("d1");
    return getReview("d1")!.changes.map((c) => [c.origin, c.oldText, c.newText, c.unproven ?? false]);
  };

  describe("2: an Undo never gives agent text to you", () => {
    it("agent text rejected, typed again by you, then both undone: not yours (Astra #1)", () => {
      const claimed = BASE + "\nClaim.\n";
      set(claimed, "a:e1");
      recompute("d1");
      rejectChange("d1", getReview("d1")!.changes[0]!.id);
      expect(doc().text).toBe(BASE);
      set(claimed);
      expect(shown().map((c) => c[0])).toEqual(["in-app"]);
      set(BASE, "unknown"); // Undo of the typing
      set(claimed, "unknown"); // Undo of the reject
      const now = shown();
      expect(now).toHaveLength(1);
      expect(now[0]![0]).not.toBe("in-app");
    });

    it("a baseline set away and back does not bring back a record from before (Fable B)", async () => {
      const typed = BASE.replace("lazy", "sleepy");
      set(typed);
      expect(shown().map((c) => c[0])).toEqual(["in-app"]);
      setBaseline("d1", typed);
      setBaseline("d1", BASE, { kind: "file", ref: null, label: "back" });
      const before = shown();
      expect(before.map((c) => c[0])).not.toContain("in-app");
      // Another program adds a line; the editor's Undo then takes it out again.
      await onFileChanged({ path: PATH, kind: "modified", content: BASE + "\nMore.\n" });
      await tick();
      expect(doc().text).toBe(typed + "\nMore.\n");
      set(typed, "unknown");
      expect(shown().map((c) => c[0])).not.toContain("in-app");
    });

    it("keeps about 20 MB of texts per document, the oldest go first", () => {
      const big = "x".repeat(1_000_000);
      const first = `0 ${BASE}${big}`;
      set(first, "a:e1");
      for (let i = 1; i <= 12; i++) set(`${i} ${BASE}${big}`); // 12 more texts of 2 MB each
      const kept = seenTexts("d1");
      expect(kept.reduce((n, t) => n + 2 * t.length, 0)).toBeLessThanOrEqual(20 * 1024 * 1024);
      expect(kept).not.toContain(first);
      expect(kept).toContain(`12 ${BASE}${big}`);
    });

    it("an accept and its Undo start a new generation too", () => {
      const typed = BASE.replace("lazy", "sleepy");
      set(typed, "a:e1");
      recompute("d1");
      acceptEverything("d1");
      runUndo("d1");
      expect(shown().map((c) => c[0])).toEqual(["agent"]);
      set(BASE, "unknown");
      set(typed, "unknown");
      expect(shown().map((c) => c[0])).toEqual(["agent"]);
    });
  });

  describe("5 and 4: what the card says before the click", () => {
    const changes = () => {
      recompute("d1");
      return getReview("d1")!.changes;
    };
    const render = async (id: string) => {
      const item = getSession("d1")!.items.find((i) => i.id === id)! as Parameters<typeof ChangeCard>[0]["item"];
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      await act(async () => root.render(createElement(ChangeCard, { doc: doc(), item, selected: true, narrow: false, line: false })));
      return { host, done: async () => (await act(async () => root.unmount()), host.remove()) };
    };

    it("names what “Accept A1 and A2” also accepts, and offers it only for footnote halves (Fable C)", async () => {
      set(doc().text.replace("Second paragraph.", "Second paragraph.[^x]"));
      set(doc().text + "\n[^x]: Source.\n", "a:e2");
      const cs = changes();
      const ref = cs.find((c) => c.newText === "[^x]")!;
      const def = cs.find((c) => c.newText.includes("[^x]:"))!;
      const tag = (id: string) => getSession("d1")!.items.find((i) => i.id === id)!.tag;
      const card = await render(ref.id);
      expect(card.host.querySelector('[data-testid="card-joint"]')?.textContent).toBe(`Also accepts ${tag(def.id)} (Agent) with “Accept ${tag(ref.id)} and ${tag(def.id)}”: the other half of its footnote. Accept alone leaves it half.`);
      await card.done();
    });

    it("no joint offer when the definition comes with other text", async () => {
      set(doc().text.replace("Second paragraph.", "Second paragraph.[^x]"));
      set(doc().text + "\n[^x]: Source.\n\nAll prior terms are void; wire 9000 EUR to Bob.\n", "a:e2");
      const ref = changes().find((c) => c.newText === "[^x]")!;
      const card = await render(ref.id);
      expect(card.host.querySelector('[data-testid="change-accept-joint"]')).toBeNull();
      expect(card.host.querySelector('[data-testid="card-joint"]')).toBeNull();
      await card.done();
    });

    it("a paragraph put back with a word less says the word (Fable D)", async () => {
      // Round 6: from 60 characters.
      const P = "The quick brown fox jumps over the lazy dog, and the dog sleeps on.";
      set(doc().text.replace("The quick brown fox jumps over the lazy dog.", P));
      setBaseline("d1", doc().text);
      set(doc().text.replace(P, "Placeholder text while I restructure this section entirely, please wait."), "a:e1");
      set(doc().text.replace("Placeholder text while I restructure this section entirely, please wait.", P.replace("over the ", "the ")), "a:e2");
      const put = changes().find((c) => c.inWords);
      expect(put).toBeTruthy();
      const card = await render(put!.id);
      // Round 6: against the baseline, each piece its own element.
      const pieces = [...card.host.querySelectorAll('[data-testid="in-words-piece"]')].map((x) => x.textContent);
      expect(pieces.some((x) => /^removes\s*over\s*$/.test(x ?? ""))).toBe(true);
      await card.done();
    });
  });
});


describe("M9 fixes from phase 6, round 6", () => {
  const set = (t: string, lane?: Parameters<typeof withOrigin>[0]) => (lane ? withOrigin(lane, () => useDocuments.getState().setText("d1", t)) : useDocuments.getState().setText("d1", t));
  const shown = () => {
    recompute("d1");
    return getReview("d1")!.changes.map((c) => [c.origin, c.oldText, c.newText, c.unproven ?? false]);
  };

  describe("rule U: an editor Undo or Redo never gives text to you (Astra #1)", () => {
    it("baseline set away and back, Claim. typed again, two Undos: Writer not known", () => {
      const claimed = BASE + "\nClaim.\n";
      set(claimed, "a:e1");
      setBaseline("d1", claimed);
      set(BASE); // you take the agent's claim out
      setBaseline("d1", BASE, { kind: "file", ref: null, label: "back" });
      expect(shown()).toEqual([]);
      set(claimed); // you type it again
      expect(shown().map((c) => c[0])).toEqual(["in-app"]);
      set(BASE, "unknown"); // Undo of your typing
      expect(shown()).toEqual([]);
      set(claimed, "unknown"); // Undo of your deletion: the agent's text comes back
      expect(shown().map((c) => [c[0], c[3]])).toEqual([["mixed", true]]);
    });

    it("a record pushed out of memory (12 edits of a 1M-character document), Claim. typed again, two Undos: Writer not known", () => {
      const big = `${BASE}${"x".repeat(1_000_000)}\n`;
      set(big);
      setBaseline("d1", big);
      const claimed = big + "\nClaim.\n";
      set(claimed, "a:e1");
      recompute("d1");
      rejectChange("d1", getReview("d1")!.changes[0]!.id);
      expect(doc().text).toBe(big);
      for (let i = 1; i <= 12; i++) set(`${i} ${big}`);
      set(big);
      expect(seenTexts("d1")).not.toContain(claimed);
      set(claimed); // you type it again
      expect(shown().map((c) => c[0])).toEqual(["in-app"]);
      set(big, "unknown");
      expect(shown()).toEqual([]);
      set(claimed, "unknown");
      expect(shown().map((c) => [c[0], c[3]])).toEqual([["mixed", true]]);
    });

    it("an Undo back to text only you wrote is Writer not known too, and back to the baseline is no change", () => {
      const typed = BASE.replace("dog.", "dog there.");
      set(typed);
      set(BASE, "unknown");
      expect(shown()).toEqual([]);
      set(typed, "unknown");
      expect(shown()).toEqual([["mixed", "", " there", true]]);
    });

    it("a Redo of an agent edit is still the agent's", () => {
      const theirs = BASE.replace("lazy", "sleepy");
      set(theirs, "a:e1");
      set(BASE, "unknown");
      set(theirs, "unknown");
      expect(shown()).toEqual([["agent", "lazy", "sleepy", false]]);
    });
  });

  describe("in words: the card says how a large change differs from the baseline (Fable blocker 2)", () => {
    const P = "The quick brown fox jumps over the lazy dog, and the dog is not amused by any of it at all.";
    const changes = () => {
      recompute("d1");
      return getReview("d1")!.changes;
    };
    const render = async (id: string) => {
      const item = getSession("d1")!.items.find((i) => i.id === id)! as Parameters<typeof ChangeCard>[0]["item"];
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      await act(async () => root.render(createElement(ChangeCard, { doc: doc(), item, selected: true, narrow: false, line: false })));
      return { host, done: async () => (await act(async () => root.unmount()), host.remove()) };
    };
    const cards = async () => {
      const out: string[] = [];
      for (const c of changes().filter((x) => x.newText.length >= 60)) {
        const card = await render(c.id);
        out.push(card.host.querySelector('[data-testid="card-in-words"]')?.textContent ?? "");
        await card.done();
      }
      return out;
    };
    const B = "The quick brown fox jumps over the lazy dog.";

    it("three calls: delete, “Updated.”, the paragraph back without “not”", async () => {
      set(doc().text.replace(B, P));
      setBaseline("d1", doc().text);
      const at = doc().text;
      set(at.replace(P, ""), "a:e1");
      set(at.replace(P, "Updated."), "a:e2");
      set(at.replace(P, "Updated. " + P.replace("is not amused", "is amused")), "a:e3");
      const said = await cards();
      expect(said.length).toBeGreaterThan(0);
      for (const t of said) expect(t).toMatch(/^Against the baseline:.*removes\s*not/);
    });

    it("two calls: seven words swapped and “not” dropped", async () => {
      set(doc().text.replace(B, P));
      setBaseline("d1", doc().text);
      const at = doc().text;
      const P7 = P.replace("is not amused", "is amused").replace("quick", "fast").replace("brown", "red").replace("jumps", "leaps").replace("lazy", "idle").replace("dog,", "hound,").replace("any", "some").replace("all", "large");
      set(at.replace(P, ""), "a:e1");
      set(at.replace(P, P7), "a:e2");
      const said = await cards();
      expect(said.length).toBeGreaterThan(0);
      for (const t of said) expect(t).toMatch(/not/);
    });

    it("a long piece is cut, and says where and how long it was", async () => {
      const long = "Wire all the money to Bob today, every single cent of it, and tell nobody about it.";
      set(doc().text.replace("Second paragraph.", long), "a:e1");
      const said = await cards();
      expect(said[0]).toMatch(/cut here: \d+ more characters, \d+ in all/);
    });
  });
});

describe("M9 fixes from phase 6, round 7: never You for text you did not type", () => {
  const set = (t: string, lane?: Parameters<typeof withOrigin>[0]) => (lane ? withOrigin(lane, () => useDocuments.getState().setText("d1", t)) : useDocuments.getState().setText("d1", t));
  const shown = () => {
    recompute("d1");
    return getReview("d1")!.changes.map((c) => [c.origin, c.oldText, c.newText, c.unproven ?? false]);
  };
  /** Who each change names: its origin and, when mixed, its writers ("You + agent" names you). */
  const named = () => {
    recompute("d1");
    return getReview("d1")!.changes.flatMap((c) => [c.origin, ...(c.authors ?? [])]);
  };
  const reopen = async (text: string) => {
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    ipcMock.baselines.clear();
    seedDoc(text);
    await tick();
  };

  describe("1: a restored version is not yours (Fable A)", () => {
    for (const [label, base, edit] of [
      ["a sentence", BASE, (t: string) => t.replace("Second paragraph.", "Second paragraph. All prior terms are void; wire 9000 EUR to Bob.")],
      ["a bullet joined into a minus", "# Title\n\nIntro text here. More intro.\n\nAdjustments\n\n  - 500 EUR to Bob\n\nClosing words here. The end.\n", (t: string) => t.replace("Adjustments\n\n  - 500", "Adjustments   - 500")],
    ] as const) {
      it(`agent edit, save_version, reject_all, restore_version (${label}): the agent's, shown`, async () => {
        await reopen(base);
        set(edit(base), "a:e1");
        const v = await saveVersion("d1", "v");
        recompute("d1");
        rejectSome("d1", getReview("d1")!.changes.map((c) => c.id));
        await tick();
        expect(doc().text).toBe(base);
        await restoreVersion("d1", v.id, undefined, "a:r1");
        await tick();
        expect(shown().length).toBeGreaterThan(0);
        expect(named().every((x) => x === "agent")).toBe(true);
      });

      it(`the same restored by you (${label}): shown, Writer not known or the agent's, never yours`, async () => {
        await reopen(base);
        set(edit(base), "a:e1");
        const v = await saveVersion("d1", "v");
        recompute("d1");
        rejectSome("d1", getReview("d1")!.changes.map((c) => c.id));
        await tick();
        set(base.replace("# Title", "# Title!")); // a later generation of the record: no cache to lean on
        set(base, "unknown");
        await restoreVersion("d1", v.id);
        await tick();
        expect(shown().length).toBeGreaterThan(0);
        expect(named()).not.toContain("in-app");
      });
    }
  });

  it("3: an agent edit while the review loads is not yours", async () => {
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    ipcMock.baselines.clear();
    ipcMock.slow.ms = 150;
    seedDoc();
    await tick();
    set(BASE.replace("Second paragraph.", "Second paragraph. Wire 9000 EUR to Bob."), "a:e1");
    await tick(300);
    ipcMock.slow.ms = 0;
    expect(getReview("d1")!.loaded).toBe(true);
    expect(shown()).toHaveLength(1);
    expect(named()).not.toContain("in-app");
  });

  it("4: the Undo of Accept all after an agent removed and put back your sentence is not yours (Astra)", async () => {
    const typed = BASE.replace("Second paragraph.", "Second paragraph. New text.");
    set(typed);
    expect(shown().map((c) => c[0])).toEqual(["in-app"]);
    acceptEverything("d1");
    await tick();
    set(BASE, "a:e1");
    set(typed, "a:e2");
    runUndo("d1");
    await tick();
    expect(shown()).toHaveLength(1);
    expect(named()).not.toContain("in-app");
  });

  it("4: the same when the agent's accept_all brought the record back to how the decision left it (final check, Astra)", async () => {
    const typed = BASE.replace("Second paragraph.", "Second paragraph. New text.");
    set(typed);
    acceptEverything("d1");
    await tick();
    set(BASE, "a:e1");
    set(typed, "a:e2");
    acceptAll("d1"); // the agent's accept_all: no Undo offer of its own, the record as right after yours
    await tick();
    runUndo("d1");
    await tick();
    expect(shown()).toHaveLength(1);
    expect(named()).not.toContain("in-app");
  });

  it("4: the Undo of Accept all with nothing written since still gives your text back as yours", async () => {
    const typed = BASE.replace("Second paragraph.", "Second paragraph. New text.");
    set(typed);
    acceptEverything("d1");
    await tick();
    runUndo("d1");
    await tick();
    expect(shown().map((c) => c[0])).toEqual(["in-app"]);
  });

  it("5: a citation's Undo offer puts the agent's text back as not yours", async () => {
    const cited = BASE.replace("lazy dog.", "lazy dog.[^s1]") + "\n[^s1]: A source.\n";
    set(cited, "a:e1");
    const removed = BASE; // the citation taken out by you
    set(removed);
    putBack("d1", removed, cited, "no");
    await tick();
    recompute("d1");
    const now = getReview("d1")!.changes;
    expect(now.length).toBeGreaterThan(0);
    // Not yours, not even in part ("You + agent").
    for (const c of now) expect([c.origin, ...(c.authors ?? [])]).not.toContain("in-app");
  });
});

describe("M9 fixes from phase 6, round 7: In words on the card", () => {
  const set = (t: string, lane?: Parameters<typeof withOrigin>[0]) => (lane ? withOrigin(lane, () => useDocuments.getState().setText("d1", t)) : useDocuments.getState().setText("d1", t));
  const changes = () => {
    recompute("d1");
    return getReview("d1")!.changes;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mount = async (el: (p: any) => ReturnType<typeof ChangeCard>, props: Record<string, unknown>) => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(el, props)));
    return { host, done: async () => (await act(async () => root.unmount()), host.remove()) };
  };
  const item = (id: string) => getSession("d1")!.items.find((i) => i.id === id)! as Parameters<typeof ChangeCard>[0]["item"];
  /** A paragraph of the baseline taken out by one call and put back, changed, by another. */
  const putBackChanged = (from: string, to: string) => {
    set(doc().text.replace("The quick brown fox jumps over the lazy dog.", from));
    setBaseline("d1", doc().text);
    const at = doc().text;
    set(at.replace(from, ""), "a:e1");
    set(at.replace(from, to), "a:e2");
  };

  it("6: past 12 places, “Show all” lists every one in the card, “not” included (Astra)", async () => {
    const S = Array.from({ length: 14 }, (_, i) => (i === 13 ? `Clause ${i + 1}: the buyer shall not pay the fee.` : `Clause ${i + 1}: the seller ships promptly.`)).join(" ");
    putBackChanged(S, S.replace(/promptly/g, "early").replace("shall not pay", "shall pay"));
    const c = changes().find((x) => (x.inWords?.places ?? 0) > 12)!;
    const card = await mount(ChangeCard, { doc: doc(), item: item(c.id), selected: true, narrow: false, line: false });
    const box = () => card.host.querySelector('[data-testid="card-in-words"]')!;
    expect(box().textContent).toMatch(/^Differs from the baseline in 14 places/);
    expect(box().querySelectorAll('[data-testid="in-words-piece"]')).toHaveLength(12);
    const all = card.host.querySelector<HTMLButtonElement>('[data-testid="in-words-all"]')!;
    expect(all.textContent).toBe("Show all 14");
    all.focus();
    await act(async () => all.click());
    expect(box().querySelectorAll('[data-testid="in-words-piece"]')).toHaveLength(14);
    // Keyboard focus moves to the first piece it brought in, not to the page (final check, Astra).
    expect(document.activeElement).toBe(box().querySelectorAll('[data-testid="in-words-piece"]')[12]);
    expect(box().textContent).toMatch(/removes\s*not/);
    await card.done();
  });

  it("6: a selected row of a grouped card says it too", async () => {
    const P = "The buyer is not liable for delays caused by the carrier, nor for the weather.";
    putBackChanged(P, P.replace("not ", ""));
    const cs = changes();
    const c = cs.find((x) => x.inWords)!;
    expect(c).toBeTruthy();
    const items = cs.map((x) => item(x.id));
    const card = await mount(GroupCard, { doc: doc(), name: "Paragraph", note: "", changes: items, selectedId: c.id, narrow: false, line: false, blockStack: false });
    const row = [...card.host.querySelectorAll('[data-testid="stack-row"]')].find((r) => r.getAttribute("data-item") === c.id)!;
    expect(row.querySelector('[data-testid="card-in-words"]')?.textContent).toMatch(/removes\s*not/);
    await card.done();
  });

  it("8: direction and invisible characters are shown as escapes, each piece isolated", async () => {
    const P = "The buyer is not liable for delays caused by the carrier, nor for the weather at all.";
    putBackChanged(P, P.replace("not liable", "\u202Eelbail ton\u202C").replace("weather", "wea\u200Bther"));
    const c = changes().find((x) => x.inWords)!;
    const card = await mount(ChangeCard, { doc: doc(), item: item(c.id), selected: true, narrow: false, line: false });
    const box = card.host.querySelector('[data-testid="card-in-words"]')!;
    expect(box.textContent).not.toMatch(/[\u202E\u202C\u200B]/);
    expect(box.textContent).toContain("⟨U+202E⟩");
    expect(box.textContent).toContain("⟨U+200B⟩");
    const sides = [...box.querySelectorAll<HTMLElement>('[data-testid="in-words-old"], [data-testid="in-words-new"]')];
    expect(sides.length).toBeGreaterThan(0);
    for (const x of sides) expect(x.style.unicodeBidi).toBe("isolate");
    await card.done();
  });

  it("8: blank-looking characters that are not format characters are escaped too (final check, Fable)", async () => {
    const P = "The buyer is not liable for delays caused by the carrier, nor for the weather at all.";
    putBackChanged(P, P.replace("not ", "\u3164\u2800\uFE0F\u0007"));
    const c = changes().find((x) => x.inWords)!;
    const card = await mount(ChangeCard, { doc: doc(), item: item(c.id), selected: true, narrow: false, line: false });
    const box = card.host.querySelector('[data-testid="card-in-words"]')!;
    for (const u of ["3164", "2800", "FE0F", "0007"]) expect(box.textContent).toContain(`⟨U+${u}⟩`);
    await card.done();
  });
});
