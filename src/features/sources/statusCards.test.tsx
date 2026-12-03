// @vitest-environment jsdom
/** The four statuses of the Sources list, each with its own icon, word and actions (board A22). */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEF, makeSourcesMock, QUOTE, SRC, SRC2 } from "./testMock";

const h = vi.hoisted(() => ({ mock: null as unknown, opened: [] as unknown[] }));
vi.mock("./ipc", async () => {
  const { makeSourcesMock: make } = await import("./testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});
vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: {}, reviewIpc: {}, agentIpc: {}, agentEvents: {}, browserIpc: {} }));

const { SourcesTab, CHANGED_TEXT, GONE_TEXT } = await import("./SourcesTab");
const { useCite } = await import("./cite");
const { useDocuments } = await import("../../stores/documents");
const { useComposer } = await import("../chat/composerStore");
const { refreshDocCitations, useCitations } = await import("./store");
const { recheckSources, resetSources } = await import("./status");
const { scanCitations } = await import("./citations");
const { registerSourceViewer } = await import("./viewer");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const [VERIFIED, MISSING, CHANGED, GONE] = ["amark-11111111", "amark-22222222", "amark-33333333", "amark-44444444"];
const SRC3 = "src_3333333333333333";
const SRC4 = "src_4444444444444444";
const body = `# T\n\nOne.[^${VERIFIED}]\n\nChunks are 800 tokens with 100 overlap.[^${MISSING}]\n\nThree.[^${CHANGED}]\n\nFour.[^${GONE}]\n\n${DEF(VERIFIED)}\n\n${DEF(MISSING, SRC2, "Words nobody wrote on that page.")}\n\n${DEF(CHANGED, SRC3)}\n\n${DEF(GONE, SRC4)}\n`;

let root: Root;
const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-testid="source-row"]')];
const actions = (card: HTMLElement) => [...card.querySelectorAll("button")].slice(1).map((b) => b.textContent);
const press = (card: HTMLElement, words: string) => act(async () => [...card.querySelectorAll("button")].find((b) => b.textContent === words)!.click());

beforeEach(async () => {
  mock.reset();
  resetSources();
  h.opened.length = 0;
  registerSourceViewer((r) => h.opened.push(r));
  useCitations.setState({ byDoc: {} });
  useCite.setState({ request: null });
  useComposer.setState({ draft: "", incoming: [], drafted: [] });
  useDocuments.setState({ docs: [{ id: "d", kind: "file", path: "/p/a.md", text: body, savedText: body, view: "source", status: "ready", saveError: null }], activeId: "d" });
  mock.add(SRC, `x ${QUOTE} y`);
  mock.add(SRC2, "Something else entirely.");
  mock.add(SRC3, `x ${QUOTE} y`);
  mock.add(SRC4, `x ${QUOTE} y`);
  mock.add("src_5555555555555555", "A page nobody cites.", { title: "Thresholds" });
  await refreshDocCitations("d");
  mock.next.set(SRC3, { source_id: SRC3, status: "changed_quote_missing", new_source_id: null, checked_at: "2026-12-03T08:00:00Z", detail: null, quotes: [{ quote: QUOTE, found: false }] });
  mock.next.set(SRC4, { source_id: SRC4, status: "gone", new_source_id: null, checked_at: "2026-12-03T08:00:00Z", detail: "404" });
  await recheckSources(scanCitations(body).filter((c) => c.source_id === SRC3 || c.source_id === SRC4));
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot(document.getElementById("app")!);
  await act(async () => root.render(<SourcesTab />));
  await wait();
  await wait();
});
afterEach(async () => {
  await act(async () => root.unmount());
});

describe("the Sources list", () => {
  it("counts the citations and those that need attention", () => {
    expect(document.querySelector('[data-testid="sources-count"]')!.textContent).toBe("4 citations · 3 need attention");
    expect(document.querySelector('[data-testid="captured-pages"] h2')!.textContent).toBe("Captured pages, not cited (1)");
    expect(document.querySelector('[data-testid="captured-page"]')!.textContent).toContain("Thresholds");
  });

  // Review L3: "verified" is about the quote; the footnote's title is the document's own claim.
  // Round 2, 6: beside "verified" only what the capture says (its title, else its address); the footnote's wording apart.
  const heading = (c: HTMLElement) => c.querySelector("button")!.textContent;
  const citedAs = () => cards().map((c) => c.querySelector('[data-testid="source-cited-as"]')?.textContent ?? null);
  async function recapture(over: Record<string, unknown>) {
    mock.add(SRC, `x ${QUOTE} y`, over);
    resetSources();
    await act(async () => void (await refreshDocCitations("d")));
    await wait();
    await wait();
    expect(cards()[0]!.querySelector('[data-testid="cite-status"]')!.textContent).toBe("verified");
  }

  it("heads a card with the captured page's own title, and says what the footnote calls it when that differs", async () => {
    expect(citedAs()).toEqual([null, null, null, null]);
    await recapture({ title: "Totally Legit Mirror | downloads" });
    expect(heading(cards()[0]!)).toBe("Totally Legit Mirror | downloads");
    expect(citedAs()[0]).toBe("cited as “Release notes”");
  });

  it("round 2, 6: a footnote title inside the captured one is still the document's wording, apart from the mark", async () => {
    await recapture({ title: "Release notes and download links" });
    expect(heading(cards()[0]!)).toBe("Release notes and download links");
    expect(citedAs()[0]).toBe("cited as “Release notes”");
  });

  it("round 2, 6: a capture without a title is headed by its own address, not the footnote's title", async () => {
    await recapture({ title: "", final_url: "https://mirror.example.net/notes" });
    expect(heading(cards()[0]!)).toBe("https://mirror.example.net/notes");
    expect(citedAs()[0]).toBe("cited as “Release notes”");
  });

  it("gives each status its icon, its word and its actions", () => {
    expect(cards().map((c) => c.querySelector('[data-testid="cite-status"]')!.textContent)).toEqual(["verified", "missing", "changed", "gone"]);
    const icons = cards().map((c) => c.querySelector('[data-testid="cite-status"] path')!.getAttribute("d"));
    expect(new Set(icons).size).toBe(4);
    const [verified, missing, changed, gone] = cards();
    expect(actions(verified!)).toEqual(["View source", "Re-check"]);
    expect(actions(missing!)).toEqual(["Ask agent to find a source", "Pick a captured page", "Remove citation"]);
    expect(missing!.querySelector('[data-testid="source-sentence"]')!.textContent).toBe("“Chunks are 800 tokens with 100 overlap.”");
    expect(actions(changed!)).toEqual(["Compare copy and live page", "Capture again", "Ask agent to update", "Remove citation"]);
    expect(changed!.textContent).toContain(CHANGED_TEXT);
    expect(actions(gone!)).toEqual(["View captured copy", "Re-check", "Ask agent to update", "Remove citation"]);
    expect(gone!.textContent).toContain(GONE_TEXT);
  });

  it("opens the copy, asks the agent without sending, picks a page and removes", async () => {
    const [verified, missing, changed, gone] = cards();
    await press(verified!, "View source");
    await press(changed!, "Compare copy and live page");
    await press(gone!, "View captured copy");
    expect(h.opened.map((r) => (r as { label: string }).label)).toEqual([VERIFIED, CHANGED, GONE]);
    await press(missing!, "Ask agent to find a source");
    await wait();
    // As before: the message is put in the chat's box for the user to send.
    expect(useComposer.getState().incoming[0]!.text).toContain(`[^${MISSING}]`);
    await press(missing!, "Pick a captured page");
    expect(useCite.getState().request).toMatchObject({ mode: "retarget", docId: "d", label: MISSING, sourceId: undefined, definition: expect.stringContaining(`[^${MISSING}]:`) });
    await press(missing!, "Remove citation");
    await wait();
    expect(useDocuments.getState().docs[0]!.text).not.toContain(MISSING);
  });

  it("captures a changed page again and offers the new capture for the citation", async () => {
    const NEW = "src_6666666666666666";
    mock.add(NEW, "The new words of the page.");
    mock.next.set(SRC3, { source_id: SRC3, status: "changed_quote_missing", new_source_id: NEW, checked_at: "2026-12-03T09:00:00Z", detail: null });
    await press(cards()[2]!, "Capture again");
    await wait();
    expect(useCite.getState().request).toMatchObject({ mode: "retarget", docId: "d", label: CHANGED, sourceId: NEW, definition: expect.stringContaining(`[^${CHANGED}]:`) });
  });
});
