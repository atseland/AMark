// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ status: [] as string[] }));

vi.mock("./ipc", () => ({
  proposalsIpc: { importQueue: async () => ({ imported: [], dropped: [] }) },
  onProposalsChanged: async () => () => undefined,
}));
vi.mock("./store", () => ({
  useProposals: { getState: () => ({}) },
  refreshProposals: async () => undefined,
  refreshOpenStatuses: async () => undefined,
  refreshScan: async () => undefined,
  refreshStatus: async (p: string) => void calls.status.push(p),
}));
vi.mock("./service", () => ({ acceptProposal: 0, approveOutside: 0, dismissProposal: 0, rejectProposal: 0, revertToApproved: 0 }));
vi.mock("../policy/store", async () => {
  const { create } = await import("zustand");
  return { usePolicy: create(() => ({ byPath: {} as Record<string, { mode: string }> })) };
});

const { useDocuments } = await import("../../stores/documents");
const { usePolicy } = await import("../policy/store");
const { startProposals } = await import("./start");

const P = "/proj/CLAUDE.md";
const doc = (savedText: string) => ({ id: "d1", kind: "file" as const, path: P, text: savedText, savedText, view: "source" as const, status: "ready" as const, saveError: null });

let stop: () => void;
beforeEach(async () => {
  vi.useFakeTimers();
  calls.status.length = 0;
  useDocuments.setState({ docs: [doc("alpha beta gamma")], activeId: "d1" });
  usePolicy.setState({ byPath: {} });
  stop = await startProposals();
  await vi.advanceTimersByTimeAsync(300);
  calls.status.length = 0;
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("approval status refresh", () => {
  it("notices an outside edit of the same length in the middle of the text", async () => {
    // Same length, same first and last 64 characters: the old length + head + tail key missed this.
    const long = "x".repeat(200);
    useDocuments.setState({ docs: [doc(`${long}A${long}`)] });
    await vi.advanceTimersByTimeAsync(300);
    calls.status.length = 0;
    useDocuments.setState({ docs: [doc(`${long}B${long}`)] });
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.status).toEqual([P]);
  });

  it("does nothing while the saved text stays the same", async () => {
    useDocuments.setState({ docs: [{ ...doc("alpha beta gamma"), text: "typing" }] });
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.status).toEqual([]);
  });

  it("looks the status up when a file becomes protected", async () => {
    usePolicy.setState({ byPath: { [P]: { mode: "direct" } } } as never);
    expect(calls.status).toEqual([]);
    usePolicy.setState({ byPath: { [P]: { mode: "propose" } } } as never);
    expect(calls.status).toEqual([P]);
  });
});
