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

const { Drawer } = await import("../panels/Drawer");
const { DocBanners } = await import("./Banners");
const { PolicyBanner } = await import("../policy/PolicyBanner");
const { useDocuments } = await import("../../stores/documents");
const { useLayout } = await import("../../stores/layout");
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

function seed(over: Record<string, unknown> = {}) {
  useDocuments.setState({ docs: [doc], activeId: "d" });
  const { changes } = computeChanges({ baseline: BASE, current: NOW, originOf: (f) => (f === 0 ? "agent" : "in-app") });
  useReview.setState({
    byDoc: { d: { docId: "d", path: doc.path, baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(NOW.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true, ...over } },
  });
}

afterEach(async () => {
  await unmount?.();
  unmount = null;
});

describe("review list", () => {
  it("names who changed what, without ids or kinds, and its rows can be reached by keyboard", async () => {
    useLayout.getState().setDrawerTab("review");
    seed();
    const el = await render(<Drawer />);
    expect([...el.querySelectorAll('[data-testid="change-origin"]')].map((x) => x.textContent)).toEqual(["Agent", "You"]);
    const row = by(el, "review-row")!;
    expect(row.textContent).not.toMatch(/ch1|replace|in-app/);
    expect(row.querySelector('button[data-testid="review-show"]')!.getAttribute("aria-label")).toMatch(/Agent: removed .*One.*added .*Uno/);
    expect(by(el, "review-legend")).not.toBeNull();
    expect(el.textContent).not.toContain("Set baseline");
    expect(by(el, "git-off")?.textContent).toContain("Git features are off for this repository");
  });

  it("asks before rejecting everything, with the number of changes and how many are the user's", async () => {
    useLayout.getState().setDrawerTab("review");
    seed();
    const el = await render(<Drawer />);
    await click(el, "reject-all");
    expect(by(el, "reject-all-confirm")!.textContent).toContain("Revert all 2 changes, 1 of them with your own typing?");
    expect(document.activeElement).toBe(by(el, "reject-all-confirm-no"));
    await click(el, "reject-all-confirm-no");
    expect(by(el, "reject-all-confirm")).toBeNull();
    expect(getReview("d")!.changes).toHaveLength(2);
  });

  it("has no accept or reject all without changes", async () => {
    useLayout.getState().setDrawerTab("review");
    seed({ changes: [] });
    const el = await render(<Drawer />);
    expect(by(el, "accept-all")).toBeNull();
    expect(by(el, "reject-all")).toBeNull();
  });

  it("deletes a version only after a confirmation", async () => {
    useLayout.getState().setDrawerTab("versions");
    seed();
    const el = await render(<Drawer />);
    await click(el, "version-delete");
    expect(h.deleted).toEqual([]);
    expect(by(el, "version-delete-confirm")!.textContent).toContain("cannot be undone");
    await click(el, "version-delete-confirm-yes");
    expect(h.deleted).toEqual([7]);
  });
});

describe("conflict card", () => {
  it("shows both texts and puts no weight on either choice", async () => {
    seed({ conflict: { theirs: "Uno!\n\nTwo.\n\nTres.\n", at: "" } });
    const el = await render(<DocBanners doc={doc} />);
    const card = by(el, "conflict-card")!;
    expect(by(card, "conflict-diff")!.textContent).toContain("Two.");
    for (const id of ["conflict-theirs", "conflict-mine"]) expect(by(card, id)!.className).not.toContain("bg-primary");
    expect(card.textContent).toContain("Use the version on disk");
    expect(card.textContent).toContain("Keep my version");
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
