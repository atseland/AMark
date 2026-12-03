// @vitest-environment jsdom
/** M9 review fixes, round 2, finding 1: "Reject all…" acts on the document it was asked for, or not at all. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { pathKind: async () => "file", prefsSet: async () => ({}) },
  reviewIpc: { baselineSet: async () => "d", agentReasons: async () => [] },
  agentIpc: {},
  agentEvents: {},
  browserIpc: {},
}));

const { useRejectAll } = await import("./RejectAll");
const { useDocuments } = await import("../../stores/documents");
const { computeChanges } = await import("./changes");
const { lanesInit } = await import("./lanes");
const { useReview } = await import("./store");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "One.\n\nTwo.\n";
const NOW = "Uno.\n\nTwo.\n";
const mk = (id: string, path: string) => ({ id, kind: "file" as const, path, text: NOW, savedText: NOW, view: "source" as const, status: "ready" as const, saveError: null });
let unmount: (() => Promise<void>) | null = null;

function Harness() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const { ask, dialog } = useRejectAll(doc);
  return (
    <>
      <button type="button" data-testid="ask" onClick={() => ask?.()} />
      {dialog}
    </>
  );
}

function seed() {
  useDocuments.setState({ docs: [mk("d", "/p/a.md"), mk("e", "/p/b.md")], activeId: "d" });
  const review = (id: string, path: string) => {
    const { changes } = computeChanges({ baseline: BASE, current: NOW, originOf: () => "agent" });
    return { docId: id, path, baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(NOW.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true };
  };
  useReview.setState({ byDoc: { d: review("d", "/p/a.md"), e: review("e", "/p/b.md") } as never });
}

async function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Harness />));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}
const inBody = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

afterEach(async () => {
  await unmount?.();
  unmount = null;
});

describe("Reject all… is bound to its document", () => {
  it("names the file in the confirmation", async () => {
    seed();
    await render();
    await act(async () => inBody("ask")!.click());
    expect(inBody("reject-all-confirm")!.textContent).toContain("a.md");
  });

  it("1. closes the confirmation when another document becomes active, and never reverts that document", async () => {
    seed();
    await render();
    await act(async () => inBody("ask")!.click());
    expect(inBody("reject-all-confirm")).not.toBeNull();
    await act(async () => useDocuments.setState({ activeId: "e" }));
    // Still open, "Revert" would revert b.md's change: the dialog goes away instead.
    inBody("reject-all-confirm-yes")?.click();
    expect(inBody("reject-all-confirm")).toBeNull();
    expect(useDocuments.getState().docs.find((d) => d.id === "e")!.text).toBe(NOW);
    // Coming back does not bring an old question back.
    await act(async () => useDocuments.setState({ activeId: "d" }));
    expect(inBody("reject-all-confirm")).toBeNull();
    expect(useDocuments.getState().docs.find((d) => d.id === "d")!.text).toBe(NOW);
  });
});
