// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => {
  const baselines = new Map<string, Record<string, unknown>>();
  const state = { value: null as null | Record<string, unknown> };
  const calls = {
    markReviewed: 0,
    expected: [] as string[],
    rejectCommit: [] as Array<{ text: string; reason: string | null; head?: string; diskHash?: string }>,
    failCommit: null as string | null,
    head: "h3",
    during: null as null | (() => void),
  };
  return {
    baselines,
    state,
    calls,
    reviewIpc: {
      userName: async () => "Tester",
      baselineGet: async (p: string) => baselines.get(p) ?? null,
      baselineSet: async (p: string, patch: Record<string, unknown>) => {
        // As the backend: a patch without the text starts no review.
        if (!baselines.has(p) && patch.content === undefined) return "doc-id";
        baselines.set(p, { ...(baselines.get(p) ?? { origin_kind: "file", origin_ref: null, origin_label: null }), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
        return "doc-id";
      },
      snapshotCreate: async () => null,
      overwrittenAdd: async () => undefined,
      conflictGet: async () => null,
      conflictSet: async () => undefined,
      watchPaths: async () => undefined,
      onFileChanged: async () => () => undefined,
    },
    ipc: {
      prefsSet: async () => ({}),
      writeFile: async () => 0,
      writeFileIfUnchanged: async () => ({ written: true, hash: "h", mtimeMs: 1 }),
      readFile: async () => ({ content: "", mtime_ms: 1, hash: "h" }),
    },
    policyIpc: {
      mode: async (path: string) => ({ mode: "audit", requested: "audit", source: "policy", rule: "a.md", root: "/x", rel: "a.md", in_git: true, policy_error: null, policy_file: "/x/.amark/policy.toml", frontmatter: null, note: null, path }),
    },
    auditIpc: {
      state: async () => {
        if (!mock.state.value) throw { kind: "other", message: "git is not enabled for this repository: it has not been trusted." };
        return mock.state.value;
      },
      head: async () => ({ head: calls.head, reviewed: "h0" }),
      markReviewed: async (_p: string, expected: string) => {
        calls.expected.push(expected);
        // As the backend: only from the HEAD the review was computed from (F5-2).
        if (expected !== calls.head) throw { kind: "invalid", message: "HEAD moved since this review was drawn (a newer commit exists); the reviewed mark did not move." };
        calls.markReviewed++;
        return calls.head;
      },
      rejectCommit: async (_p: string, text: string, reason: string | null, head: string, diskHash: string) => {
        // What happens in the app while the commit is on its way (the user goes on typing).
        calls.during?.();
        await new Promise((r) => setTimeout(r, 5));
        if (calls.failCommit) throw { kind: "invalid", message: calls.failCommit };
        calls.rejectCommit.push({ text, reason, head, diskHash });
        return { hash: "h4", short: "h4h4h4h", message: "Rejected in AMark" };
      },
      summary: async () => ({ trusted: true, root: "/x", files: [] }),
    },
  };
});
vi.mock("../../lib/ipc", () => ({ ...mock, errorMessage: (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e)) }));
vi.mock("../policy/ipc", () => ({ policyIpc: mock.policyIpc, auditIpc: mock.auditIpc }));

import { contentHash } from "../../lib/hash";
import { useDocuments } from "../../stores/documents";
import { acceptAll, acceptChange, startReview } from "./service";
import { markReviewed, refreshAudit, rejectAudit } from "./auditService";
import { accept, reject, setRejectReason, useRejectReason } from "./decide";
import { REVIEW_REFRESHED, restoreBaseline, reviewMoment } from "./service";
import { useUndo } from "./undo";
import { withOrigin } from "./origin";
import { handleReviewKey } from "./shortcuts";
import { focusChange } from "./service";
import { useUi } from "../../stores/ui";
import { command, parseCombo } from "../../app/keymap";
import { getReview } from "./store";
import { syncSession, tagFor } from "./session";
import { useFolder } from "../../stores/folder";

const PATH = "/x/a.md";
const REVIEWED = "Alpha one.\n\nBeta two.\n\nGamma three.\n";
const T1 = REVIEWED.replace("Alpha one.", "Alpha ONE.");
const T2 = T1.replace("Gamma three.", "Gamma THREE.");
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const doc = () => useDocuments.getState().docs[0]!;

function gitState(over: Record<string, unknown> = {}) {
  return {
    root: "/x",
    rel: "a.md",
    head: "h3",
    reviewed: "h0",
    initialised: false,
    reset: false,
    reviewed_text: REVIEWED,
    reviewed_missing: false,
    head_text: T2,
    head_missing: false,
    lossy: false,
    total_commits: 2,
    commits: [
      { hash: "h1", short: "h1h1h1h", author: "Ann", coauthors: [], date: "2026-01-01", subject: "uppercase one", text: T1 },
      { hash: "h3", short: "h3h3h3h", author: "Bob", coauthors: ["Claude"], date: "2026-01-02", subject: "uppercase three", text: T2 },
    ],
    ...over,
  };
}

async function open(text: string, saved = text) {
  useDocuments.setState({ docs: [{ id: "d1", kind: "file", path: PATH, text, savedText: saved, view: "source", status: "ready", saveError: null }], activeId: "d1" });
  await tick(60);
}

beforeEach(async () => {
  mock.baselines.clear();
  mock.state.value = gitState();
  mock.calls.markReviewed = 0;
  mock.calls.expected.length = 0;
  mock.calls.head = "h3";
  useUndo.setState({ byDoc: {} });
  useUi.setState({ notices: [] } as never);
  mock.calls.rejectCommit.length = 0;
  mock.calls.failCommit = null;
  mock.calls.during = null;
  useDocuments.setState({ docs: [], activeId: null });
  await startReview();
});

describe("audit mode in the review service", () => {
  it("uses the file at the reviewed commit as baseline and attributes changes to commits", async () => {
    await open(T2);
    const r = getReview("d1")!;
    expect(r.baseline).toBe(REVIEWED);
    expect(r.origin).toMatchObject({ kind: "audit", ref: "h0" });
    expect(r.audit?.commits.map((c) => c.short)).toEqual(["h1h1h1h", "h3h3h3h"]);
    expect(r.changes.map((c) => c.attribution)).toEqual([
      { commits: ["h1"], uncommitted: false },
      { commits: ["h3"], uncommitted: false },
    ]);
    expect(mock.baselines.get(PATH)).toMatchObject({ origin_kind: "audit", origin_ref: "h0" });
  });

  it("marks changes only in the working tree as uncommitted", async () => {
    await open(T2 + "\nA new line.\n");
    const last = getReview("d1")!.changes.at(-1)!;
    expect(last.attribution).toEqual({ commits: [], uncommitted: true });
  });

  it("accepting the last pending change moves the reviewed pointer to HEAD", async () => {
    await open(T2);
    acceptChange("d1", getReview("d1")!.changes[0]!.id);
    await tick();
    expect(mock.calls.markReviewed).toBe(0);
    acceptChange("d1", getReview("d1")!.changes[0]!.id);
    await tick();
    expect(mock.calls.markReviewed).toBe(1);
    expect(getReview("d1")!.audit?.reviewed).toBe("h3");
    expect(mock.baselines.get(PATH)).toMatchObject({ origin_ref: "h3", content: T2 });
  });

  it("accept all moves the pointer too", async () => {
    await open(T2);
    expect(acceptAll("d1")).toBe(2);
    await tick();
    expect(mock.calls.markReviewed).toBe(1);
    expect(getReview("d1")!.changes).toEqual([]);
  });

  it("accepted changes survive a restart while the pointer is the same, and not when it moved", async () => {
    await open(T2);
    acceptChange("d1", getReview("d1")!.changes[0]!.id);
    await tick();
    const stored = mock.baselines.get(PATH)!;
    expect(stored.content).toBe(REVIEWED.replace("Alpha one.", "Alpha ONE."));
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    await open(T2);
    expect(getReview("d1")!.changes).toHaveLength(1);
    // the pointer moved elsewhere: the baseline is the file at the pointer again
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    mock.state.value = gitState({ reviewed: "h1", reviewed_text: T1, total_commits: 1, commits: [gitState().commits[1]] });
    await open(T2);
    expect(getReview("d1")!.baseline).toBe(T1);
  });

  it("Mark reviewed up to HEAD resets the baseline to the file at HEAD and keeps uncommitted edits pending", async () => {
    await open(T2 + "\nExtra.\n", T2 + "\nExtra.\n");
    expect(getReview("d1")!.changes.length).toBe(3);
    mock.state.value = gitState({ reviewed: "h3", reviewed_text: T2, commits: [], total_commits: 0 });
    await markReviewed("d1");
    expect(mock.calls.markReviewed).toBe(1);
    const r = getReview("d1")!;
    expect(r.baseline).toBe(T2);
    expect(r.audit?.commits).toEqual([]);
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]!.attribution).toEqual({ commits: [], uncommitted: true });
  });

  it("reject commits the revert when the file equals HEAD, with the reason", async () => {
    await open(T2);
    const first = getReview("d1")!.changes[0]!;
    const out = await rejectAudit("d1", first.id, "not my wording");
    expect(out.committed).toBe("h4h4h4h");
    // the backend is told which HEAD and which disk text the card showed
    expect(mock.calls.rejectCommit).toEqual([{ text: T2.replace("Alpha ONE.", "Alpha one."), reason: "not my wording", head: "h3", diskHash: contentHash(T2) }]);
    expect(doc().text).toBe(T2.replace("Alpha ONE.", "Alpha one."));
    expect(doc().savedText).toBe(doc().text);
  });

  it("every Reject control goes the same way: a commit with the typed reason, and it says so (M7, A2-03)", async () => {
    await open(T2);
    setRejectReason("d1", "not my wording");
    await reject("d1", getReview("d1")!.changes[0]!.id);
    expect(mock.calls.rejectCommit.map((c) => c.reason)).toEqual(["not my wording"]);
    expect(useUi.getState().notices.at(-1)?.message).toBe("Rejected 1 change and committed it (h4h4h4h).");
    expect(useRejectReason.getState().byDoc.d1).toBe("");
  });

  it("the reject shortcut commits too", async () => {
    await open(T2);
    focusChange("d1", getReview("d1")!.changes[0]!.id);
    const k = parseCombo(command("change_reject").keys[0]!);
    handleReviewKey({ key: k.key, code: k.key.length === 1 ? `Key${k.key.toUpperCase()}` : k.key, metaKey: k.mod, ctrlKey: k.ctrl, altKey: k.alt, shiftKey: k.shift, isComposing: false } as KeyboardEvent);
    await tick(80);
    expect(mock.calls.rejectCommit).toHaveLength(1);
  });

  it("a refusal because HEAD or the file moved reverts nothing and refreshes the list", async () => {
    await open(T2);
    mock.calls.failCommit = "HEAD moved since this card was drawn (a newer commit exists); nothing was written.";
    const first = getReview("d1")!.changes[0]!;
    const out = await rejectAudit("d1", first.id, "x");
    mock.calls.failCommit = null;
    expect(out.committed).toBeNull();
    expect(out.count).toBe(0);
    expect(out.why).toMatch(/moved/);
    expect(doc().text).toBe(T2);
  });

  it("reject all commits one revert of everything", async () => {
    await open(T2);
    const out = await rejectAudit("d1", "all", "");
    expect(out.count).toBe(2);
    expect(mock.calls.rejectCommit[0]!.text).toBe(REVIEWED);
  });

  it("2. Reject all commits only what its confirmation showed, with the typed reason in the commit", async () => {
    await open(T2);
    // The confirmation showed one change; the other arrived after it opened.
    const shown = [getReview("d1")!.changes[0]!.id];
    setRejectReason("d1", "not my wording");
    await reject("d1", "all", shown);
    expect(mock.calls.rejectCommit).toHaveLength(1);
    expect(mock.calls.rejectCommit[0]!.text).toBe(T2.replace("Alpha ONE.", "Alpha one."));
    expect(mock.calls.rejectCommit[0]!.reason).toBe("not my wording");
    expect(doc().text).toBe(T2.replace("Alpha ONE.", "Alpha one."));
    expect(getReview("d1")!.changes.map((c) => c.newText)).toEqual([expect.stringContaining("THREE")]);
  });

  it("2. an uncommitted audit Reject all reverts only what was shown", async () => {
    await open(T2 + "\nLocal edit.\n");
    const shown = getReview("d1")!.changes.filter((c) => !c.newText.includes("Local")).map((c) => c.id);
    expect(shown).toHaveLength(2);
    await reject("d1", "all", shown);
    expect(mock.calls.rejectCommit).toEqual([]);
    expect(doc().text).toBe(REVIEWED + "\nLocal edit.\n");
  });

  it("falls back to the uncommitted revert and says why when the file differs from HEAD", async () => {
    await open(T2 + "\nLocal edit.\n");
    const first = getReview("d1")!.changes[0]!;
    const out = await rejectAudit("d1", first.id, "x");
    expect(out.committed).toBeNull();
    expect(out.why).toMatch(/uncommitted changes/);
    expect(mock.calls.rejectCommit).toEqual([]);
    expect(doc().text).toContain("Alpha one.");
  });

  it("falls back when there is unsaved text, and when the commit itself fails", async () => {
    await open(T2 + "x", T2);
    expect((await rejectAudit("d1", "all", "")).why).toMatch(/not saved/);
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    await open(T2);
    mock.calls.failCommit = "the file has staged changes";
    const out = await rejectAudit("d1", getReview("d1")!.changes[0]!.id, "");
    expect(out.committed).toBeNull();
    expect(out.why).toMatch(/staged/);
    expect(doc().text).toContain("Alpha one.");
  });

  it("an untrusted repository leaves the normal review in place and says so", async () => {
    mock.state.value = null;
    await open(T2);
    const r = getReview("d1")!;
    expect(r.audit).toBeNull();
    expect(r.auditProblem?.kind).toBe("untrusted");
    expect(r.baseline).toBe(T2);
    // after the user trusts the repository the audit review starts
    mock.state.value = gitState();
    await refreshAudit("d1", "pointer");
    expect(getReview("d1")!.audit).not.toBeNull();
    expect(getReview("d1")!.auditProblem).toBeNull();
    expect(getReview("d1")!.baseline).toBe(REVIEWED);
  });

  it("a repository without commits has no audit state and no problem", async () => {
    mock.state.value = gitState({ head: null, reviewed: null, commits: [], total_commits: 0 });
    await open(T2);
    const r = getReview("d1")!;
    expect(r.audit).toBeNull();
    expect(r.auditProblem).toBeNull();
  });
});

describe("data safety (M7 F3)", () => {
  const key = (id: string, target?: EventTarget) => {
    const k = parseCombo(command(id).keys[0]!);
    return { key: k.key, code: k.key.length === 1 ? `Key${k.key.toUpperCase()}` : k.key, metaKey: k.mod, ctrlKey: k.ctrl, altKey: k.alt, shiftKey: k.shift, isComposing: false, target: target ?? document.body } as unknown as KeyboardEvent;
  };

  it("Mark reviewed keeps text accepted but not committed in the baseline (N2-01)", async () => {
    const local = T2 + "\nAccepted, not committed.\n";
    await open(local);
    acceptChange("d1", getReview("d1")!.changes.at(-1)!.id);
    await tick();
    expect(getReview("d1")!.changes).toHaveLength(2);
    mock.state.value = gitState({ reviewed: "h3", reviewed_text: T2, commits: [], total_commits: 0 });
    await markReviewed("d1");
    expect(getReview("d1")!.baseline).toBe(local);
    expect(getReview("d1")!.changes).toEqual([]);
  });

  it("rejecting the last change moves the mark, as accepting it does (N2-04)", async () => {
    await open(T2);
    await reject("d1", "all");
    await tick();
    expect(mock.calls.rejectCommit).toHaveLength(1);
    expect(mock.calls.markReviewed).toBe(1);
    expect(getReview("d1")!.audit?.commits).toEqual([]);
  });

  it("an uncommitted rejection of the last change moves the mark too (N2-04)", async () => {
    await open(T2 + "\nLocal edit.\n");
    await reject("d1", "all");
    await tick();
    expect(mock.calls.rejectCommit).toHaveLength(0);
    expect(getReview("d1")!.changes).toEqual([]);
    expect(mock.calls.markReviewed).toBe(1);
  });

  it("moving the mark refreshes the audit summary in the sidebar (N2-05)", async () => {
    useFolder.setState({ folder: "/x" } as never);
    const spy = vi.spyOn(mock.auditIpc, "summary");
    try {
      await open(T2);
      await tick(100);
      spy.mockClear();
      mock.state.value = gitState({ reviewed: "h3", reviewed_text: T2, commits: [], total_commits: 0 });
      await markReviewed("d1");
      await tick(400);
      expect(spy).toHaveBeenCalledTimes(1);
      mock.state.value = gitState();
      await refreshAudit("d1", "pointer");
      await tick(100);
      spy.mockClear();
      acceptAll("d1");
      await tick(400);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      useFolder.setState({ folder: null } as never);
    }
  });

  it("the reason is cleared after a rejection that could not be committed too (N2-07)", async () => {
    await open(T2 + "\nLocal edit.\n");
    setRejectReason("d1", "old reason");
    await reject("d1", getReview("d1")!.changes[0]!.id);
    expect(useRejectReason.getState().byDoc.d1).toBe("");
  });

  it("the review keys do nothing behind a modal dialog or while typing in another field (A7)", async () => {
    await open(T2);
    focusChange("d1", getReview("d1")!.changes[0]!.id);
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("aria-modal", "true");
    document.body.append(dlg);
    expect(handleReviewKey(key("change_reject"))).toBe(false);
    expect(handleReviewKey(key("change_accept"))).toBe(false);
    dlg.remove();
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    expect(handleReviewKey(key("change_reject", composer))).toBe(false);
    expect(handleReviewKey(key("change_accept", composer))).toBe(false);
    composer.remove();
    await tick(80);
    expect(mock.calls.rejectCommit).toHaveLength(0);
    expect(getReview("d1")!.changes).toHaveLength(2);
    // In the document (here: nothing focused) they still work.
    expect(handleReviewKey(key("change_reject"))).toBe(true);
    await tick(80);
    expect(mock.calls.rejectCommit).toHaveLength(1);
  });
});

describe("data safety (M7 F5)", () => {
  /** A commit h5 landed after the review on screen was computed (HEAD h3). */
  const T3 = T2.replace("Beta two.", "Beta TWO.");
  const landed = () => {
    mock.calls.head = "h5";
    mock.state.value = gitState({ head: "h5", head_text: T3, total_commits: 3, commits: [...gitState().commits, { hash: "h5", short: "h5h5h5h", author: "Cy", coauthors: [], date: "2026-01-03", subject: "uppercase two", text: T3 }] });
  };

  it("Mark reviewed does not mark a commit that landed meanwhile; the review is refreshed and the user told (F5-2)", async () => {
    await open(T2);
    landed();
    expect(await markReviewed("d1")).toBe(false);
    expect(mock.calls.expected).toEqual(["h3"]);
    expect(mock.calls.markReviewed).toBe(0);
    const r = getReview("d1")!;
    expect(r.audit?.reviewed).toBe("h0");
    expect(r.audit?.head).toBe("h5");
    expect(useUi.getState().notices.at(-1)).toMatchObject({ message: REVIEW_REFRESHED, keep: true });
  });

  it("deciding the last change does not move the mark past a commit that landed meanwhile (F5-2)", async () => {
    await open(T2);
    acceptChange("d1", getReview("d1")!.changes[0]!.id);
    landed();
    acceptChange("d1", getReview("d1")!.changes[0]!.id);
    await tick(80);
    expect(mock.calls.expected).toEqual(["h3"]);
    expect(mock.calls.markReviewed).toBe(0);
    const r = getReview("d1")!;
    expect(r.audit?.reviewed).toBe("h0");
    expect(r.audit?.head).toBe("h5");
    expect(r.audit?.headText).toBe(T3);
    expect(useUi.getState().notices.at(-1)).toMatchObject({ message: REVIEW_REFRESHED, keep: true });
  });

  it("moving the reviewed mark drops older Undo offers of the document (F5-3)", async () => {
    await open(T2);
    accept("d1", getReview("d1")!.changes[0]!.id);
    expect(useUndo.getState().byDoc.d1).toHaveLength(1);
    accept("d1", getReview("d1")!.changes[0]!.id);
    await tick(80);
    expect(mock.calls.markReviewed).toBe(1);
    expect(useUndo.getState().byDoc.d1).toBeUndefined();
  });

  it("Mark reviewed drops them too, and a restore refuses when the mark is not the one it was taken with (F5-3)", async () => {
    await open(T2 + "\nLocal.\n", T2 + "\nLocal.\n");
    accept("d1", getReview("d1")!.changes[0]!.id);
    const was = reviewMoment("d1");
    expect(useUndo.getState().byDoc.d1).toHaveLength(1);
    mock.state.value = gitState({ reviewed: "h3", reviewed_text: T2, commits: [], total_commits: 0 });
    expect(await markReviewed("d1")).toBe(true);
    expect(useUndo.getState().byDoc.d1).toBeUndefined();
    const baseline = getReview("d1")!.baseline;
    expect(() => restoreBaseline("d1", was)).toThrow(/reviewed mark moved/);
    expect(getReview("d1")!.baseline).toBe(baseline);
    expect(getReview("d1")!.audit?.reviewed).toBe("h3");
  });
});

describe("M9 fixes from phase 6, round 2, C10: an audit rejection decides a footnote whole", () => {
  const TN = REVIEWED.replace("Alpha one.", "Alpha one.[^n]") + "\n[^n]: A note.\n";
  const withNote = () => {
    mock.state.value = gitState({
      head_text: TN,
      total_commits: 1,
      commits: [{ hash: "h3", short: "h3h3h3h", author: "Bob", coauthors: [], date: "2026-01-02", subject: "cite", text: TN }],
    });
  };

  it("commits the revert of the reference and its definition, and counts both", async () => {
    withNote();
    await open(TN);
    const ref = getReview("d1")!.changes.find((c) => c.newText === "[^n]")!;
    expect(ref).toBeDefined();
    const out = await rejectAudit("d1", ref.id, "");
    expect(out.committed).toBe("h4h4h4h");
    expect(mock.calls.rejectCommit[0]!.text).toBe(REVIEWED);
    expect(out.count).toBe(2);
    expect(doc().text).toBe(REVIEWED);
  });

  it("the notice names the other half it took along (round 3, item 14)", async () => {
    withNote();
    await open(TN);
    const ref = getReview("d1")!.changes.find((c) => c.newText === "[^n]")!;
    const def = getReview("d1")!.changes.find((c) => c.id !== ref.id)!;
    syncSession("d1");
    const [refTag, defTag] = [tagFor("d1", ref.id), tagFor("d1", def.id)];
    expect(refTag && defTag).toBeTruthy();
    await reject("d1", ref.id);
    expect(useUi.getState().notices.at(-1)?.message).toBe(`Rejected ${refTag} with ${defTag} (the other half of its footnote) and committed it (h4h4h4h).`);
  });

  it("the uncommitted fallback takes both and counts both", async () => {
    withNote();
    await open(TN.replace("Beta two.", "Beta two. Local edit."));
    const ref = getReview("d1")!.changes.find((c) => c.newText === "[^n]")!;
    const out = await rejectAudit("d1", ref.id, "");
    expect(out.committed).toBeNull();
    expect(out.count).toBe(2);
    expect(doc().text).toBe(REVIEWED.replace("Beta two.", "Beta two. Local edit."));
  });
});

describe("M9 fixes from phase 6, round 3, 6: the fallback after a refused commit rejects only what was picked", () => {
  it("Reject all: text typed while the commit was on its way stays, and the count is what was rejected", async () => {
    await open(T2);
    const n = getReview("d1")!.changes.length;
    expect(n).toBeGreaterThan(0);
    mock.calls.failCommit = "the file has staged changes";
    mock.calls.during = () => withOrigin("app", () => useDocuments.getState().setText("d1", doc().text + "\nTyped meanwhile.\n"));
    const out = await rejectAudit("d1", "all", "");
    expect(out.committed).toBeNull();
    expect(out.count).toBe(n);
    expect(doc().text).toBe(REVIEWED + "\nTyped meanwhile.\n");
  });

  it("one change: a change edited meanwhile is not rejected, and the outcome says nothing was", async () => {
    await open(T2);
    const first = getReview("d1")!.changes[0]!;
    mock.calls.failCommit = "the file has staged changes";
    const edited = first.newText.slice(0, -1) + "Z";
    mock.calls.during = () => withOrigin("app", () => useDocuments.getState().setText("d1", doc().text.replace(first.newText, edited)));
    const out = await rejectAudit("d1", first.id, "");
    expect(out.count).toBe(0);
    expect(out.why).toMatch(/nothing was rejected/);
    expect(doc().text).toContain(edited);
  });
});
