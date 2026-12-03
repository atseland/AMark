// @vitest-environment jsdom
/** M9 review fixes 8: the selected card stands over the text only in place of a strip on screen, never in focus mode. */
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { prefsSet: async () => ({}) },
  reviewIpc: { baselineSet: async () => "d", agentReasons: async () => [] },
  agentIpc: { sessionsMentioning: async () => [] },
  agentEvents: {},
  browserIpc: {},
}));
vi.mock("../git/ipc", () => ({ gitIpc: { repo: async () => ({ root: "/p", trusted: false }), log: async () => null, fileState: async () => null, refs: async () => [] } }));

const { ItemPopover } = await import("./ItemPopover");
const { startSession, syncSession, selectItem } = await import("../review/session");
const { useDocuments } = await import("../../stores/documents");
const { DEFAULT_LAYOUT, FRESH_RUNTIME, useLayout } = await import("../../stores/layout");
const { computeChanges } = await import("../review/changes");
const { lanesInit } = await import("../review/lanes");
const { useReview } = await import("../review/store");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "One.\n\nTwo.\n";
const NOW = "Uno.\n\nTwo.\n";
const doc = { id: "d", kind: "file" as const, path: "/p/a.md", text: NOW, savedText: NOW, view: "source" as const, status: "ready" as const, saveError: null };

function Host() {
  const host = useRef<HTMLElement | null>(null);
  return <ItemPopover doc={doc} host={host} />;
}

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

startSession();

describe("the strip's item popover", () => {
  it("shows the selected card over the text beside a narrow strip, but not in focus mode", async () => {
    useDocuments.setState({ docs: [doc], activeId: "d" });
    const { changes } = computeChanges({ baseline: BASE, current: NOW, originOf: () => "agent" });
    useReview.setState({ byDoc: { d: { docId: "d", path: doc.path, baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(NOW.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } } });
    syncSession("d");
    selectItem("d", changes[0]!.id);
    // A narrow window: the margin is the strip.
    useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME, viewport: 700, margin: "strip", focus: false });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<Host />));
    unmount = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    expect(host.querySelector('[data-testid="item-popover"]')).not.toBeNull();
    // Focus mode: no margin, so no card with Accept and Reject over the document.
    await act(async () => useLayout.setState({ focus: true }));
    expect(host.querySelector('[data-testid="item-popover"]')).toBeNull();
    expect(host.querySelector('[data-testid="change-accept"], button')).toBeNull();
  });
});
