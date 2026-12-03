// @vitest-environment jsdom
/** The margin in the Source view (board A12): tags in the text, cards keyed to line numbers. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { prefsSet: async () => ({}), pathKind: async () => "file" },
  reviewIpc: { agentReasons: async () => [], pending: async () => [], turnEdits: async () => [] },
  agentIpc: { sessionsMentioning: async () => [], send: (...a: unknown[]) => sent.push(a) },
  agentEvents: {},
  browserIpc: {},
}));
vi.mock("../git/ipc", () => ({ gitIpc: { repo: async () => null, log: async () => null, fileState: async () => null } }));

const sent = vi.hoisted(() => [] as unknown[][]);

const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { reviewSourceExtension } = await import("../review/sourceExtension");
const { commentsSourceExtension, makeSourceCommentBackend } = await import("../comments/sourceExtension");
const { registerCommentBackend, useComments } = await import("../comments/store");
const { useDocuments } = await import("../../stores/documents");
const { useReview } = await import("../review/store");
const { computeChanges } = await import("../review/changes");
const { lanesInit } = await import("../review/lanes");
const { startSession, syncSession, useSession, selectItem } = await import("../review/session");
const { anchorsOf } = await import("./anchors");
const { ReviewMargin } = await import("./ReviewMargin");
const { postAndAsk } = await import("../comments/actions");
const { useChat } = await import("../chat/store");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "# Retrieval\n\nRules for context.\n\nChunks are 800 tokens.\n\nThe newer one wins.\n";
const NOW = 'Rules for context.\n';
const TEXT = '# Retrieval\n\nRules for context before agents act.\n\nChunks are <!--amark: {"author":"Ann","time":"t"}@@Source?-->800 tokens<!--amark-end--> each.\n\nThe more specific path wins.\n';
void NOW;
const doc = { id: "d", kind: "file" as const, path: "/p/a.md", text: TEXT, savedText: TEXT, view: "source" as const, status: "ready" as const, saveError: null };

startSession();
let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
  document.body.innerHTML = "";
});
const wait = (ms = 30) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

async function mount() {
  useDocuments.setState({ docs: [doc], activeId: "d" });
  useComments.setState({ collapsed: true, showCards: true, focused: {}, popover: {}, composer: null, replying: {} });
  const { changes } = computeChanges({ baseline: BASE, current: TEXT, originOf: () => "agent" });
  useSession.setState({ byDoc: {} });
  useReview.setState({ byDoc: { d: { docId: "d", path: doc.path, baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(TEXT.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } } });
  syncSession("d");
  const parent = document.body.appendChild(document.createElement("div"));
  parent.dataset.doc = "d";
  const view = new EditorView({ state: EditorState.create({ doc: TEXT, extensions: [commentsSourceExtension("d"), reviewSourceExtension("d")] }), parent });
  const off = registerCommentBackend("d", "source", makeSourceCommentBackend(view));
  cleanup.push(() => view.destroy(), off);
  await wait();
  return view;
}

describe("the Source view's margin", () => {
  it("puts each change's tag in the text as a named button, and the comment's by its muted marker", async () => {
    const view = await mount();
    const tags = [...view.dom.querySelectorAll<HTMLButtonElement>("button.am-tag-btn")];
    expect(tags.map((t) => [t.textContent, t.getAttribute("aria-label"), t.getAttribute("aria-pressed")])).toEqual([
      ["A1", "Agent change 1, inserted text", "false"],
      ["A2", "Agent change 2, inserted text", "false"],
      ["A3", "Agent change 3, replaced text", "false"],
    ]);
    const chip = view.dom.querySelector<HTMLElement>(".cm-am-chip")!;
    expect(chip.textContent).toBe("C1");
    expect(view.dom.querySelector(".cm-am-marker-note")!.textContent).toBe("<!--amark: …-->");
    await act(async () => tags[2]!.click());
    await wait();
    expect(view.dom.querySelector('button.am-tag-btn[data-tag="A3"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  it("keys the cards to line numbers, and what shares a line to one card", async () => {
    await mount();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanup.push(() => act(async () => root.unmount()));
    await act(async () => root.render(<ReviewMargin doc={doc} />));
    await wait();
    const lines = [...host.querySelectorAll('[data-testid="card-line"]')].map((x) => x.textContent);
    expect(lines).toEqual(["L3", "L5", "L7"]);
    const shared = host.querySelector('[data-testid="line-card"]')!;
    expect(shared.textContent).toContain("1 thread, 1 change");
    expect([...shared.querySelectorAll("button.am-tag")].map((x) => x.textContent)).toEqual(["C1", "A2"]);
    // Selecting one of the line's items opens the line into its rows.
    const a2 = useSession.getState().byDoc.d!.items.find((i) => i.tag === "A2")!;
    await act(async () => selectItem("d", a2.id));
    await wait();
    expect(host.querySelector('[data-testid="line-card"]')).toBeNull();
    expect(host.querySelector('[data-testid="stack-row"][data-selected] [data-testid="ask-input"]')!.getAttribute("placeholder")).toBe("Ask about A2");
  });

  it("\"Also ask the agent\" writes the comment into the file and sends it, with the text it is about", async () => {
    const view = await mount();
    const off = useDocuments.subscribe(() => undefined);
    view.dispatch = view.dispatch.bind(view);
    // The editor reports what it writes to the document, as the real one does.
    const apply = view.dispatch;
    view.dispatch = ((...tr: Parameters<typeof apply>) => {
      apply(...tr);
      useDocuments.setState((s) => ({ docs: s.docs.map((d) => ({ ...d, text: view.state.doc.toString() })) }));
    }) as typeof apply;
    cleanup.push(off);
    const from = TEXT.indexOf("more specific path");
    useChat.setState({ activeId: "s1", sessions: [{ id: "s1" }] as never, items: { s1: [] }, statuses: {}, queues: {}, model: "default" });
    useComments.getState().setComposer({ docId: "d", token: { from, to: from + "more specific path".length }, quote: "more specific path" });
    sent.length = 0;
    let ok = false;
    await act(async () => {
      ok = await postAndAsk("What if both are equally deep?");
    });
    expect(ok).toBe(true);
    expect(view.state.doc.toString()).toContain("@@What if both are equally deep?-->more specific path<!--amark-end-->");
    const [session, text, , , attachments] = sent[0] as [string, string, string, unknown[], Array<{ label: string; text: string }>];
    expect([session, text]).toEqual(["s1", "What if both are equally deep?"]);
    expect(attachments[0]!.label).toMatch(/^Comment C\d+ · \/p\/a\.md$/);
    expect(attachments[0]!.text).toContain("more specific path");
    expect(attachments[0]!.text).toContain("AMark key: comment-");
  });

  it("anchors a card at its offset in the Source editor", async () => {
    const view = await mount();
    const spy = vi.spyOn(view, "lineBlockAt");
    const [y] = anchorsOf("d", [TEXT.indexOf("The more")]);
    expect(typeof y).toBe("number");
    expect(spy).toHaveBeenCalledWith(TEXT.indexOf("The more"));
  });
});
