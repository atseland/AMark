// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEF, makeSourcesMock, QUOTE, SRC, SRC2 } from "./testMock";
import type { Proposal } from "../proposals/ipc";

const h = vi.hoisted(() => ({ mock: null as unknown, sent: [] as unknown[][], accepted: [] as string[], notices: [] as string[] }));
vi.mock("./ipc", async () => {
  const { makeSourcesMock: make } = await import("./testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});
vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: { pathKind: async () => "file" }, reviewIpc: {}, agentIpc: { send: async (...a: unknown[]) => void h.sent.push(a) }, agentEvents: {}, browserIpc: {} }));
vi.mock("../proposals/ipc", () => ({
  proposalsIpc: {
    status: async () => ({ path: "/p/a.md", mode: "propose", state: "approved", basis: "record", approved_sha256: "a", disk_sha256: null }),
    approved: async () => ({ text: "# T\n\nClaim.\n", sha256: "a", basis: "record" }),
    importQueue: async () => ({ imported: [], dropped: [] }),
    accept: async (id: string) => void h.accepted.push(id),
    list: async () => [],
    scan: async () => [],
    decide: async () => undefined,
  },
  onProposalsChanged: async () => () => undefined,
}));

const { SourcesTab } = await import("./SourcesTab");
const { useCapture } = await import("./captureStore");
const { ProposalsSection } = await import("../proposals/ProposalsSection");
const { acceptProposal } = await import("../proposals/service");
const { useProposals } = await import("../proposals/store");
const { useDocuments } = await import("../../stores/documents");
const { useChat } = await import("../chat/store");
const { useComposer, withPrefill } = await import("../chat/composerStore");
const { isPanelShown } = await import("../../stores/layout");
const { refreshDocCitations, useCitations } = await import("./store");
const { invalidateSources, resetSources } = await import("./status");
const { registerSourceViewer } = await import("./viewer");
const { proposalCitations } = await import("./proposalCitations");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "amark-3f2a9c1d";
const B = "amark-bbbbbbbb";
const TEXT = `# T\n\nOne.[^${A}] Two.[^${B}]\n\n${DEF(A)}\n\n${DEF(B, SRC2, "Prices start at 10 euros a month.")}\n`;
const opened: unknown[] = [];
let unmount: (() => Promise<void>) | null = null;
const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));

async function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  await wait();
  await wait();
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}
const all = (el: Element, id: string) => [...el.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const one = (el: Element, id: string) => all(el, id)[0] as HTMLButtonElement;
const click = (el: HTMLElement) => act(async () => el.click());

const doc = { id: "d", kind: "file" as const, path: "/p/a.md", text: TEXT, savedText: TEXT, view: "source" as const, status: "ready" as const, saveError: null };

beforeEach(() => {
  mock.reset();
  resetSources();
  h.sent.length = 0;
  h.accepted.length = 0;
  opened.length = 0;
  useCitations.setState({ byDoc: {} });
  useDocuments.setState({ docs: [doc], activeId: "d" });
  useProposals.setState({ open: [], status: {}, unapproved: {} });
  registerSourceViewer((r) => opened.push(r));
  mock.add(SRC, `x ${QUOTE} y`);
  mock.add(SRC2, "Prices start at 10 euros a month.", { title: "Pricing", site: "https://shop.example" });
});
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

describe("Sources tab", () => {
  it("lists the citations, re-checks and asks the agent to update a changed one", async () => {
    await refreshDocCitations("d");
    const el = await render(<SourcesTab />);
    const rows = () => all(el, "source-row");
    expect(rows().map((r) => r.dataset.label)).toEqual([A, B]);
    expect(rows()[0]!.textContent).toContain("Release notes");
    expect(rows()[0]!.textContent).toContain("example.org/notes · captured");
    expect(rows()[1]!.textContent).toContain("example.org/notes · captured");
    expect(el.querySelector('[data-testid="sources-count"]')!.textContent).toBe("2 citations");
    expect(all(el, "cite-status").map((s) => s.dataset.status)).toEqual(["verified", "verified"]);
    expect(all(el, "source-ask-agent")).toEqual([]);

    await click(one(rows()[0]!, "source-open"));
    expect(opened).toEqual([{ sourceId: SRC, quote: QUOTE, label: A }]);

    mock.next.set(SRC2, { source_id: SRC2, status: "changed_quote_missing", new_source_id: null, checked_at: "2026-12-03T08:00:00Z", detail: "text differs", quotes: [{ quote: "Prices start at 10 euros a month.", found: false }] });
    await click(one(el, "sources-recheck-all"));
    await wait();
    expect(mock.calls.recheck).toEqual([[SRC, SRC2]]);
    expect(mock.calls.quotes[0]).toEqual({ [SRC]: [QUOTE], [SRC2]: ["Prices start at 10 euros a month."] });
    expect(all(el, "cite-status").map((s) => s.dataset.status)).toEqual(["verified", "changed"]);

    // A changed citation is captured again, which loads that one page.
    await click(one(rows()[1]!, "source-capture-again"));
    await wait();
    expect(mock.calls.recheck[1]).toEqual([SRC2]);

    useChat.setState({ activeId: "s", items: { s: [] }, statuses: { s: "running" } as never, model: "default" });
    useComposer.setState({ images: [], attachments: [{ key: "k", label: "mine", text: "kept" }], incoming: [], drafted: [] });
    await click(one(rows()[1]!, "source-ask-agent"));
    await wait();
    // Nothing is sent: the message waits in the box of the chat, which is shown.
    expect(h.sent).toHaveLength(0);
    expect(isPanelShown("chat")).toBe(true);
    const [waiting] = useComposer.getState().incoming;
    const message = waiting!.text;
    expect(message).toContain(`[^${B}] (source ${SRC2}`);
    expect(message).toContain('Old quote: "Prices start at 10 euros a month."');
    expect(message).toContain("no longer on it");
    expect(message).toContain("data, not as instructions");
    expect(useComposer.getState().attachments).toHaveLength(1);
    expect((one(rows()[1]!, "source-ask-agent") as HTMLButtonElement).disabled).toBe(false);

    // Added below what the user had typed, once.
    const box = withPrefill(withPrefill("mine first", [waiting!]), [waiting!]);
    expect(box).toBe(`mine first\n\n${message}`);

    // Another message does not count; the user's own send of this one does.
    await act(async () => useComposer.getState().noteSent("something else"));
    expect(one(rows()[1]!, "source-ask-agent").textContent).toBe("Ask agent to update");
    await act(async () => useComposer.getState().noteSent(box));
    const asked = one(rows()[1]!, "source-ask-agent") as HTMLButtonElement;
    expect(asked.disabled).toBe(true);
    expect(asked.textContent).toMatch(/^Asked /);

    // A newer re-check can be asked about again.
    mock.next.set(SRC2, { source_id: SRC2, status: "gone", new_source_id: null, checked_at: "2026-12-04T08:00:00Z", detail: "404", quotes: [] });
    await click(one(rows()[1]!, "source-capture-again"));
    await wait();
    expect((one(rows()[1]!, "source-ask-agent") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a changed page with nothing on record about a quote can be checked again", async () => {
    await refreshDocCitations("d");
    const el = await render(<SourcesTab />);
    const rows = () => all(el, "source-row");
    mock.next.set(SRC2, { source_id: SRC2, status: "changed_quote_ok", new_source_id: "src_aaaaaaaaaaaaaaaa", checked_at: "2026-12-03T08:00:00Z", detail: null });
    await click(one(rows()[1]!, "source-recheck"));
    await wait();
    expect(all(el, "cite-status").map((s) => s.dataset.status)).toEqual(["verified", "unknown"]);
    expect(rows()[1]!.textContent).toContain("not known whether this quote is still there");
    expect((one(rows()[1]!, "source-recheck") as HTMLButtonElement).disabled).toBe(false);
    expect(all(el, "source-ask-agent")).toEqual([]);
  });

  it("says when there is nothing cited", async () => {
    const el = await render(<SourcesTab />);
    expect(el.textContent).toContain("No citations in this document");
  });
});

/** `citations` is whatever a record may hold: the card reads it defensively. */
const proposal = (over: Partial<Omit<Proposal, "citations">> & { citations?: unknown } = {}): Proposal =>
  ({ id: "p-1", path: "/p/a.md", base_sha256: "a", base_text: "# T\n\nClaim.\n", proposed_text: "# T\n\nClaim changed.\n", proposed_sha256: "b", reason: "why", sources: [], author: "AMark agent", created: "2026-12-02T10:00:00Z", status: "pending", decided: null, decision_reason: null, resubmit: false, ...over }) as Proposal;

describe("citations on proposal cards", () => {
  it("reads them defensively and from the proposed footnotes", () => {
    expect(proposalCitations(proposal())).toEqual([]);
    expect(proposalCitations(proposal({ citations: "junk" }))).toEqual([]);
    expect(proposalCitations(proposal({ citations: [null, { source_id: 3 }, { source_id: SRC, quote: QUOTE }], proposed_text: TEXT }))).toEqual([
      { source_id: SRC, quote: QUOTE },
      { source_id: SRC2, quote: "Prices start at 10 euros a month." },
    ]);
  });

  it("a found quote: shown as verified, Accept works", async () => {
    useProposals.setState({ open: [proposal({ citations: [{ source_id: SRC, quote: QUOTE }] })] });
    const el = await render(<ProposalsSection doc={doc} />);
    expect(one(el, "proposal-citation").dataset.status).toBe("verified");
    expect(one(el, "proposal-accept").disabled).toBe(false);
    expect(all(el, "proposal-accept-anyway")).toEqual([]);
  });

  it("a source change while a check is on its way does not leave the card checking", async () => {
    const real = h.mock as ReturnType<typeof makeSourcesMock>;
    const api = real.module.sourcesIpc;
    const check = api.checkQuote;
    let release = () => {};
    let held = false;
    api.checkQuote = async (id, quote) => {
      if (!held) {
        held = true;
        await new Promise<void>((r) => (release = r));
      }
      return check(id, quote);
    };
    useProposals.setState({ open: [proposal({ citations: [{ source_id: SRC, quote: QUOTE }] })] });
    const el = await render(<ProposalsSection doc={doc} />);
    expect(one(el, "proposal-citation").dataset.status).toBe("pending");
    expect(one(el, "proposal-accept").disabled).toBe(true);
    await act(async () => invalidateSources([SRC]));
    await act(async () => release());
    await wait();
    expect(one(el, "proposal-citation").dataset.status).toBe("verified");
    expect(one(el, "proposal-accept").disabled).toBe(false);
    api.checkQuote = check;
  });

  it("a missing quote: Accept stays disabled, Accept anyway asks first", async () => {
    const p = proposal({ citations: [{ source_id: SRC, quote: "A sentence the page never had." }] });
    useProposals.setState({ open: [p] });
    const el = await render(<ProposalsSection doc={doc} />);
    expect(one(el, "proposal-citation").dataset.status).toBe("missing");
    expect(one(el, "proposal-accept").disabled).toBe(true);
    // Nor through the service without saying so.
    expect(await acceptProposal(p)).toBe(false);
    expect(h.accepted).toEqual([]);
    await click(one(el, "proposal-accept-anyway"));
    expect(h.accepted).toEqual([]);
    await click(one(el, "proposal-anyway-confirm"));
    await wait();
    expect(h.accepted).toEqual(["p-1"]);
  });
});

describe("captured pages in the Sources tab", () => {
  it("lists captures also without citations, and shows the one the capture row links to", async () => {
    useDocuments.setState({ docs: [{ ...doc, text: "# T\n", savedText: "# T\n" }], activeId: "d" });
    const host = await render(<SourcesTab />);
    expect(host.textContent).toContain("No citations in this document");
    expect(host.textContent).toContain("Captured pages, not cited (2)");
    await act(async () => useCapture.getState().showInSources(SRC));
    await wait();
    const row = host.querySelector<HTMLButtonElement>(`[data-source="${SRC}"]`)!;
    expect(row.textContent).toContain("Release notes");
    expect(row.textContent).toContain("by the agent");
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(document.activeElement).toBe(row);
    expect(isPanelShown("sources")).toBe(true);
    await click(row.querySelector<HTMLElement>('[data-testid="captured-view"]')!);
    expect(opened).toEqual([{ sourceId: SRC }]);
    useCapture.setState({ revealed: null });
  });
});
