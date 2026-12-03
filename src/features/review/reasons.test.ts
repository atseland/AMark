// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const stored: Array<{ path: string; editId: string; reason: string }> = [];
vi.mock("../../lib/ipc", () => ({
  reviewIpc: {
    agentReasonSet: async (path: string, editId: string, reason: string) => void stored.push({ path, editId, reason }),
    agentReasons: async (path: string) => stored.filter((r) => r.path === path).map((r) => ({ id: r.editId, reason: r.reason })),
  },
}));

const { clearAgentReasons, legacyReasonFor, loadReasons, moveAgentReasons, reasonForEdits, recordAgentReason, useReasons } = await import("./reasons");
const { agentEditIds, applyTextChange, lanesIn, lanesInit } = await import("./lanes");
const { computeChanges, originFromLanes } = await import("./changes");

beforeEach(() => {
  stored.length = 0;
  clearAgentReasons();
  localStorage.clear();
});

describe("agent reasons (database, keyed by edit id)", () => {
  it("stores the reason under the edit id and finds it through the card's lanes", async () => {
    await recordAgentReason("/a.md", "e1", "Fix the date");
    expect(stored).toEqual([{ path: "/a.md", editId: "e1", reason: "Fix the date" }]);
    expect(reasonForEdits("/a.md", ["e1"])).toBe("Fix the date");
    expect(reasonForEdits("/b.md", ["e1"])).toBeNull();
    expect(reasonForEdits("/a.md", [])).toBeNull();
  });

  it("two edits that write the same text keep their own reasons (the old text match could not)", async () => {
    const base = "x\n";
    let lanes = lanesInit(base.length);
    const one = "x\nsame words\n";
    lanes = applyTextChange(lanes, base, one, "a:first");
    const two = "x\nsame words\nsame words\n";
    lanes = applyTextChange(lanes, one, two, "a:second");
    await recordAgentReason("/a.md", "first", "First reason");
    await recordAgentReason("/a.md", "second", "Second reason");
    const { changes } = computeChanges({
      baseline: base,
      current: two,
      granularity: "block",
      originOf: (f, t, sl) => originFromLanes(lanesIn(lanes, f, t, sl)),
      agentEditsOf: (f, t, sl) => agentEditIds(lanesIn(lanes, f, t, sl)),
    });
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every((c) => c.origin === "agent")).toBe(true);
    const ids = changes.flatMap((c) => c.agentEdits ?? []);
    expect(new Set(ids)).toEqual(new Set(["first", "second"]));
    const reasons = changes.map((c) => reasonForEdits("/a.md", c.agentEdits));
    expect(reasons).toContain("Second reason");
  });

  it("a pure deletion finds its reason through the tombstone", async () => {
    const base = "keep this. drop this part. end";
    const next = "keep this. end";
    const lanes = applyTextChange(lanesInit(base.length), base, next, "a:del");
    await recordAgentReason("/a.md", "del", "Drop the aside");
    const { changes } = computeChanges({ baseline: base, current: next, granularity: "word", agentEditsOf: (f, t, sl) => agentEditIds(lanesIn(lanes, f, t, sl)) });
    expect(changes).toHaveLength(1);
    expect(reasonForEdits("/a.md", changes[0]!.agentEdits)).toBe("Drop the aside");
  });

  it("loads from the database, follows a move, and ignores empty reasons", async () => {
    stored.push({ path: "/a.md", editId: "e9", reason: "From before a restart" });
    await loadReasons("/a.md");
    expect(reasonForEdits("/a.md", ["e9"])).toBe("From before a restart");
    moveAgentReasons("/a.md", "/b.md");
    expect(reasonForEdits("/b.md", ["e9"])).toBe("From before a restart");
    expect(useReasons.getState().byPath["/a.md"]).toBeUndefined();
    await recordAgentReason("/b.md", "e10", "   ");
    expect(reasonForEdits("/b.md", ["e10"])).toBeNull();
  });

  it("reads pre-M6 reasons from localStorage as a text-matched fallback", () => {
    localStorage.setItem("amark.agentReasons", JSON.stringify([{ path: "/a.md", reason: "Old reason", oldText: "2025", newText: "2026", at: Date.now() }]));
    clearAgentReasons(); // drops the cache so the storage is read again
    expect(legacyReasonFor("/a.md", "2025", "2026")).toBe("Old reason");
    expect(legacyReasonFor("/a.md", "", "unrelated text")).toBeNull();
  });
});
