// @vitest-environment jsdom
/** M9 phase 4, feature parity: what the drawer and the old bars offered is reachable in the new shell. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ calls: [] as Array<[string, Record<string, unknown> | undefined]> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    tauri.calls.push([cmd, args]);
    return null;
  }),
  convertFileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { runCommand } from "./commands";
import { useDocuments, type Doc } from "../stores/documents";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, useLayout } from "../stores/layout";
import { Toasts } from "../features/shell/Toasts";
import { DocBars } from "../features/shell/DocBars";
import { offerUndo, useUndo, useUndoInBar } from "../features/review/undo";
import { useOptionsAsked } from "../features/review/ReviewOptions";
import { useReview } from "../features/review/store";
import { lanesInit } from "../features/review/lanes";
import { usePolicy } from "../features/policy/store";
import { useUi } from "../stores/ui";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const $ = (s: string) => document.querySelector<HTMLElement>(s);
const TEXT = "# A\n\nOne.\n";
const doc: Doc = { id: "d", kind: "file", path: "/w/a.md", text: TEXT, savedText: TEXT, view: "formatted", status: "ready", saveError: null };

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot($("#app")!);
  tauri.calls.length = 0;
  useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
  useDocuments.setState({ docs: [doc], activeId: "d" });
  useUndo.setState({ byDoc: {} });
  useUndoInBar.setState({ n: 0 });
  useUi.getState().dismissAll();
});
afterEach(async () => {
  await act(async () => root.unmount());
});

describe("feature parity in the new shell", () => {
  it("Undo of a review action is in a toast whenever no review bar holds it, and in the Review menu", async () => {
    let undone = 0;
    await act(async () => root.render(<Toasts />));
    await act(async () => offerUndo("d", "Accepted A1", () => undone++));
    expect($('[data-testid="undo-bar"]')?.textContent).toContain("Accepted A1");
    // A review bar that shows the last action takes it over.
    await act(async () => useUndoInBar.setState({ n: 1 }));
    expect($('[data-testid="undo-bar"]')).toBeNull();
    runCommand("review_undo");
    expect(undone).toBe(1);
    runCommand("review_undo");
    expect(useUi.getState().notices.at(-1)?.message).toBe("No review action to undo.");
  });

  it("Review options (compare with…) open from the menu also when nothing waits for a decision", async () => {
    useReview.setState({ byDoc: { d: { docId: "d", path: doc.path!, baseline: TEXT, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(TEXT.length), changes: [], focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } } });
    await act(async () => root.render(<DocBars />));
    expect($('[data-testid="formatting-bar"]')).not.toBeNull();
    await act(async () => runCommand("review_options"));
    expect(useOptionsAsked.getState().docId).toBe("d");
    expect($('[data-testid="review-options"]')).not.toBeNull();
    useOptionsAsked.setState({ docId: null });
    useReview.setState({ byDoc: {} });
  });

  it("M9 review fixes 11: Review options from the menu offer Reject all…, with the bar's confirmation (and an audit reason)", async () => {
    const { computeChanges } = await import("../features/review/changes");
    const { useRejectReason } = await import("../features/review/decide");
    const now = "# A\n\nOne more.\n";
    useDocuments.setState({ docs: [{ ...doc, text: now, savedText: now }], activeId: "d" });
    const { changes } = computeChanges({ baseline: TEXT, current: now, granularity: "word", originOf: () => "agent" });
    const audit = { reviewed: "r", head: "h", headText: now, reviewedText: TEXT, commits: [], totalCommits: 0 } as unknown as null;
    useReview.setState({ byDoc: { d: { docId: "d", path: doc.path!, baseline: TEXT, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(now.length), changes, focusedId: null, conflict: null, missing: false, audit, auditProblem: null, rev: 1, loaded: true } } });
    await act(async () => root.render(<DocBars />));
    await act(async () => runCommand("review_options"));
    const button = $('[data-testid="review-options"] [data-testid="reject-all"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect($('[data-testid="reject-all-confirm"]')?.textContent).toContain("Revert this change in a.md?");
    // Audit mode commits the revert: the dialog takes the same reason a card's Reject does.
    const reason = $('[data-testid="reject-all-reason"]') as HTMLInputElement;
    expect(reason).not.toBeNull();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(reason, "not wanted");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(useRejectReason.getState().byDoc.d).toBe("not wanted");
    await act(async () => $('[data-testid="reject-all-confirm-no"] button')!.click());
    expect($('[data-testid="reject-all-confirm"]')).toBeNull();
    useOptionsAsked.setState({ docId: null });
    useReview.setState({ byDoc: {} });
  });

  it("the agent mode can be set from the menu, also during a review", async () => {
    // A stricter mode than the file has: no question (a looser one asks first, `policy/menuMode.ts`).
    usePolicy.setState({ byPath: { "/w/a.md": { mode: "direct", requested: "direct" } as never } });
    runCommand("agent_mode_propose");
    await act(() => new Promise<void>((r) => setTimeout(r, 5)));
    expect(tauri.calls.find(([cmd]) => cmd === "policy_set_mode")?.[1]).toMatchObject({ path: "/w/a.md", mode: "propose" });
  });

  it("the side views (Versions replaced the drawer's tab) have menu items", () => {
    runCommand("show_versions");
    expect(useLayout.getState().sidebarTab).toBe("versions");
    runCommand("show_outline");
    expect(useLayout.getState().sidebarTab).toBe("outline");
    // Asked for from focus mode, the panel is to be seen: focus mode ends.
    useLayout.getState().setFocus(true);
    runCommand("show_files");
    expect(useLayout.getState().focus).toBe(false);
    expect(useLayout.getState().sidebarTab).toBe("files");
  });
});
