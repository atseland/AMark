// @vitest-environment jsdom
/** M7 U4: the controls that decide about changes ask, warn and offer Undo as the audit asked. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ deleted: [] as number[], opened: [] as string[] }));
vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { pathKind: async () => "file", prefsSet: async () => ({}) },
  reviewIpc: {
    snapshotList: async () => [{ id: 7, cause: "manual", name: "Before the rewrite", inserted_at: "2026-12-02T10:00:00Z", size: 12 }],
    snapshotDelete: async (id: number) => void h.deleted.push(id),
    baselineSet: async () => "d",
    agentReasons: async () => [],
  },
  agentIpc: {},
  agentEvents: {},
  browserIpc: {},
}));
vi.mock("../git/ipc", () => ({ gitIpc: { repo: async () => ({ root: "/p", trusted: false }), log: async () => null, fileState: async () => null, refs: async () => [] } }));

const { ReviewBar } = await import("./ReviewBar");
const { ReviewMargin } = await import("../margin/ReviewMargin");
const { startSession, syncSession, useSession } = await import("./session");
const { VersionsPanel } = await import("../versions/VersionsPanel");
const { ConflictCard } = await import("../margin/ConflictCard");
const { PolicyBanner } = await import("../policy/PolicyBanner");
const { useDocuments } = await import("../../stores/documents");
const { usePolicy } = await import("../policy/store");
const { computeChanges } = await import("./changes");
const { lanesInit } = await import("./lanes");
const { useReview, getReview } = await import("./store");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "One.\n\nTwo.\n\nThree.\n";
const NOW = "Uno.\n\nTwo.\n\nTres.\n";
const doc = { id: "d", kind: "file" as const, path: "/p/a.md", text: NOW, savedText: NOW, view: "source" as const, status: "ready" as const, saveError: null };
let unmount: (() => Promise<void>) | null = null;

const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
async function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  await wait();
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}
const by = (el: Element, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (el: Element, id: string) => {
  await act(async () => by(el, id)!.click());
  await wait();
};

startSession();

function seed(over: Record<string, unknown> = {}) {
  useSession.setState({ byDoc: {} });
  useDocuments.setState({ docs: [doc], activeId: "d" });
  const { changes } = computeChanges({ baseline: BASE, current: NOW, originOf: (f) => (f === 0 ? "agent" : "in-app") });
  useReview.setState({
    byDoc: { d: { docId: "d", path: doc.path, baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(NOW.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true, ...over } },
  });
  syncSession("d");
}

afterEach(async () => {
  await unmount?.();
  unmount = null;
});

/** The conflict's item, as the review numbers it. */
const conflictItem = () => useSession.getState().byDoc.d!.items.find((x) => x.kind === "conflict") as never;
const inBody = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("review cards and bar", () => {
  it("name who changed what, without ids or kinds, and each card's tag can be reached by keyboard", async () => {
    seed();
    const el = await render(<ReviewMargin doc={doc} />);
    const cards = [...el.querySelectorAll<HTMLElement>('[data-testid="change-card"]')];
    expect(cards.map((c) => c.querySelector("button.am-tag")!.textContent)).toEqual(["A1", "Y2"]);
    expect(cards[0]!.textContent).not.toMatch(/ch1|in-app/);
    expect(cards[0]!.getAttribute("aria-label")).toMatch(/Agent change 1, replaced text\. Replaced text: removed .*One.*added .*Uno/);
    expect(cards[0]!.querySelector("button.am-tag")!.getAttribute("aria-label")).toBe("Agent change 1, replaced text: show it");
    expect(el.textContent).toContain("Git features are off for this repository");
  });

  it("asks before rejecting everything, with the number of changes and how many are the user's", async () => {
    seed();
    const el = await render(<ReviewBar doc={doc} />);
    expect(by(el, "bar-decided")!.textContent).toBe("0 of 2 decided");
    expect(by(el, "accept-all")!.textContent).toBe("Accept remaining 2");
    await click(el, "reject-all-bar");
    expect(inBody("reject-all-confirm")!.textContent).toContain("Revert all 2 changes in a.md, 1 of them with your own typing?");
    await act(async () => inBody("reject-all-confirm-no")!.querySelector("button")!.click());
    expect(inBody("reject-all-confirm")).toBeNull();
    expect(getReview("d")!.changes).toHaveLength(2);
  });

  it("M9 review fixes 10: the author buttons count what is still open, and go away with the last one", async () => {
    seed();
    const { noteDecided } = await import("./session");
    const agent = getReview("d")!.changes[0]!;
    // The agent's change is decided: the tally still counts it, the button has nothing to go to.
    noteDecided("d", [agent.id]);
    useReview.setState((s) => ({ byDoc: { d: { ...s.byDoc.d!, changes: s.byDoc.d!.changes.slice(1), rev: s.byDoc.d!.rev + 1 } } }));
    syncSession("d");
    const el = await render(<ReviewBar doc={doc} />);
    expect(by(el, "bar-decided")!.textContent).toBe("1 of 2 decided");
    expect(by(el, "bar-count-A")).toBeNull();
    expect(by(el, "bar-count-Y")!.textContent).toBe("Y 1");
  });

  it("has no accept or reject all without changes", async () => {
    seed({ changes: [], conflict: { theirs: "Uno!\n\nTwo.\n\nTres.\n", at: "1" } });
    const el = await render(<ReviewBar doc={doc} />);
    expect(by(el, "accept-all")).toBeNull();
    expect(by(el, "reject-all-bar")).toBeNull();
  });

  it("deletes a version only after a confirmation", async () => {
    seed();
    const el = await render(<VersionsPanel />);
    await click(el, "version-delete");
    expect(h.deleted).toEqual([]);
    expect(by(el, "version-delete-confirm")!.textContent).toContain("cannot be undone");
    await click(el, "version-delete-confirm-yes");
    expect(h.deleted).toEqual([7]);
  });
});

describe("conflict card", () => {
  it("shows both versions of the passage and says where the other one goes", async () => {
    seed({ changes: [], conflict: { theirs: "Uno!\n\nTwo.\n\nTres.\n", at: "1" } });
    const el = await render(<ConflictCard doc={doc} item={conflictItem()} selected={false} narrow={false} />);
    const card = by(el, "conflict-card")!;
    expect(by(card, "conflict-disk")!.textContent).toContain("Uno!");
    expect(by(card, "conflict-yours")!.textContent).toContain("Uno.");
    expect(by(card, "conflict-theirs")!.textContent).toBe("Use the version on disk");
    expect(by(card, "conflict-mine")!.textContent).toBe("Keep my version");
    expect(card.textContent).toContain("The text you don't keep is saved in Versions");
    expect(card.textContent).not.toMatch(/theirs|mine/i);
  });
});

describe("broken policy banner", () => {
  const info = { mode: "propose", requested: "propose", source: "fallback", rule: "a.md", root: "/p", rel: "a.md", in_git: false, policy_error: "not valid TOML: x", policy_kept: "last_valid", policy_file: "/p/.amark/policy.toml", frontmatter: null, note: null } as const;
  it("cannot be dismissed, names what it means for this file and opens the policy", async () => {
    usePolicy.setState({ byPath: { [doc.path]: { ...info } } });
    const el = await render(<PolicyBanner doc={doc} />);
    expect(el.textContent).not.toContain("Dismiss");
    expect(by(el, "policy-effect")!.textContent).toContain("a.md is in Propose mode");
    expect(by(el, "policy-open")).not.toBeNull();
  });
  it("says so when nothing earlier is known", async () => {
    usePolicy.setState({ byPath: { [doc.path]: { ...info, mode: "direct", policy_kept: null } } });
    const el = await render(<PolicyBanner doc={doc} />);
    expect(by(el, "policy-effect")!.textContent).toContain("a.md is in Direct mode now");
    expect(by(el, "policy-effect")!.textContent).toContain("only the instruction files");
  });
});
