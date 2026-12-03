// @vitest-environment jsdom
/** At most three bars (M9): which stands above a document while a review is open. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

const { DocBars } = await import("./DocBars");
const { noticeIds } = await import("./notices");
const { useDocuments } = await import("../../stores/documents");
const { usePolicy } = await import("../policy/store");
const { useProposals } = await import("../proposals/store");
const { computeChanges } = await import("../review/changes");
const { lanesInit } = await import("../review/lanes");
const { useReview } = await import("../review/store");
const { startSession, syncSession } = await import("../review/session");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

startSession();
const NOW = "# Spec\n\nOne.\n";
const doc = { id: "d", kind: "file" as const, path: "/p/a.md", text: NOW, savedText: NOW, view: "formatted" as const, status: "ready" as const, saveError: null };

async function bars(o: { baseline?: string; mode?: "propose" | "direct"; proposal?: boolean; brokenPolicy?: boolean; unapproved?: boolean }) {
  useDocuments.setState({ docs: [doc], activeId: "d" });
  usePolicy.setState({ byPath: { [doc.path]: { mode: o.mode ?? "direct", requested: o.mode ?? "direct", source: "policy", rule: "a.md", policy_error: o.brokenPolicy ? "bad toml" : null, policy_file: o.brokenPolicy ? "/p/.amark/policy.toml" : null } as never } });
  useProposals.setState({ status: o.unapproved ? { [doc.path]: { state: "unapproved" } as never } : {} });
  useProposals.setState({ open: o.proposal ? [{ id: "p1", path: doc.path, status: "pending", author: "AMark agent", reason: "r", base_text: NOW, proposed_text: `${NOW}\nTwo.\n` } as never] : [] });
  const baseline = o.baseline ?? NOW;
  const { changes } = computeChanges({ baseline, current: NOW, originOf: () => "agent" });
  useReview.setState({ byDoc: { d: { docId: "d", path: doc.path, baseline, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(NOW.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } } });
  syncSession("d");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<DocBars />));
  const shown = ["notice-bar", "propose-bar", "formatting-bar", "review-bar"].filter((id) => host.querySelector(`[data-testid="${id}"]`));
  const text = host.textContent ?? "";
  await act(async () => root.unmount());
  host.remove();
  useReview.setState({ byDoc: {} });
  return { shown, text };
}

describe("the bars above the document", () => {
  it("has the formatting bar without a review, the review bar with one", async () => {
    expect((await bars({})).shown).toEqual(["formatting-bar"]);
    const review = await bars({ baseline: "# Spec\n\nOld.\n" });
    expect(review.shown).toEqual(["review-bar"]);
    // Nothing chosen yet: the count, not "– / 1".
    expect(review.text).toContain("1 item");
    expect(review.text).not.toContain("–");
  });

  it("has the propose bar in the review bar's place when only proposals wait", async () => {
    const b = await bars({ mode: "propose", proposal: true });
    expect(b.shown).toEqual(["propose-bar"]);
    expect(b.text).toContain("Rule: “a.md” in policy.toml");
    expect(b.text).toContain("0 of 1 decided");
  });

  it("orders the notices; with the file also unapproved, that notice waits for the conflict", () => {
    expect(noticeIds({ conflict: false, policy: true, outside: false, missing: true })).toEqual(["policy", "missing"]);
    expect(noticeIds({ conflict: true, policy: false, outside: true, missing: false })).toEqual(["outside"]);
    expect(noticeIds({ conflict: true, policy: false, outside: false, missing: false })).toEqual(["conflict"]);
  });

  it("never hides a mode bar behind a notice: it stands with the review bar (still three bars at most)", async () => {
    // A propose file with changes of its own and a broken policy file: notice, then propose + review.
    const b = await bars({ mode: "propose", baseline: "# Spec\n\nOld.\n", brokenPolicy: true });
    expect(b.shown).toEqual(["notice-bar", "propose-bar", "review-bar"]);
    expect(b.text).not.toContain("+1 notice");
    const only = await bars({ mode: "propose", proposal: true, brokenPolicy: true });
    expect(only.shown).toEqual(["notice-bar", "propose-bar"]);
  });
});
