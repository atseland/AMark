// @vitest-environment jsdom
/** What is said aloud as the review moves (M9 accessibility). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: { prefsSet: async () => ({}) }, reviewIpc: {}, agentIpc: {}, agentEvents: {}, browserIpc: {} }));

const { Announcer, useAnnouncements, arrivals } = await import("./announce");
const { computeChanges } = await import("./changes");
const { lanesInit } = await import("./lanes");
const { useReview } = await import("./store");
const { useDocuments } = await import("../../stores/documents");
const { startSession, syncSession, useSession, selectItem, getSession } = await import("./session");
const { useProposals } = await import("../proposals/store");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "# Spec\n\n- One thing.\n\n- Agents SHOULD try to keep small.\n\n- Third.\n";
const NOW = "# Spec\n\n- One thing changed.\n\n- Agents MUST keep specs under 40k.\n\n- Third item.\n";

startSession();

describe("announcements", () => {
  it("say the position when an item is selected, and what newly waits", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<Announcer />));
    useDocuments.setState({ docs: [{ id: "d", kind: "file", path: "/p/a.md", text: NOW, savedText: NOW, view: "formatted", status: "ready", saveError: null }], activeId: "d" });
    const { changes } = computeChanges({ baseline: BASE, current: NOW, originOf: () => "agent" });
    useReview.setState({ byDoc: { d: { docId: "d", path: "/p/a.md", baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(NOW.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } } });
    await act(async () => syncSession("d"));
    await act(async () => selectItem("d", changes[1]!.id));
    const region = document.querySelector('[data-testid="review-announcer"]')!;
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("Change 2 of 3, Agent, replaced rule");

    await act(async () => useProposals.setState({ open: [{ id: "p1", path: "/p/a.md", status: "pending", author: "AMark agent", reason: "the number belongs here", base_text: NOW, proposed_text: `${NOW}\n- Limit 40k.\n` } as never] }));
    expect(useAnnouncements.getState().text).toBe("New proposal P1 from AMark agent, not in the file: the number belongs here");

    const before = getSession("d")!;
    await act(async () => useReview.setState((s) => ({ byDoc: { d: { ...s.byDoc.d!, conflict: { theirs: BASE, at: "1" }, rev: 2 } } })));
    expect(arrivals(before, useSession.getState().byDoc.d!)[0]).toContain("Conflict: this file changed outside AMark");
    await act(async () => useProposals.setState({ status: { "/p/a.md": { path: "/p/a.md", mode: "propose", state: "unapproved" } as never } }));
    expect(useAnnouncements.getState().text).toBe("a.md was changed outside AMark and is not approved.");
    await act(async () => root.unmount());
  });
});
