// @vitest-environment jsdom
/** Cite by hand: the cursor in either editor, the footnote the citation code writes, and retargeting. */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { TextSelection } from "@milkdown/kit/prose/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEF, makeSourcesMock, QUOTE, SRC, SRC2 } from "./testMock";

const h = vi.hoisted(() => ({ mock: null as unknown }));
vi.mock("./ipc", async () => {
  const { makeSourcesMock: make } = await import("./testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});

const { openFormatted } = await import("../editor/formattedHarness");
const { SourceEditor } = await import("../editor/SourceEditor");
const { getEditor } = await import("../editor/formatCommands");
const { documentOffset } = await import("../editor/eol");
const { useDocuments } = await import("../../stores/documents");
const { useUi } = await import("../../stores/ui");
const { beginCite, beginRetarget, CITATION_CHANGED, movedPosition, sentencesOf, useCite, writeCite } = await import("./cite");
const { insertCitation, parseCitations, retargetCitation, scanCitations } = await import("./citations");
const { citedSentence, citedWords } = await import("./context");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;

const A = "amark-3f2a9c1d";
const PRICES = "Prices start at 10 euros a month.";
const citation = { source_id: SRC, quote: QUOTE, url: "https://example.org/notes", title: "Release notes", accessed: "2026-12-02" };

const cleanup: Array<() => unknown> = [];
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const text = () => useDocuments.getState().docs[0]!.text;
const seed = (id: string, body: string, view: "formatted" | "source") =>
  useDocuments.setState({ docs: [{ id, kind: "file", path: "/p/a.md", text: body, savedText: body, view, status: "ready", saveError: null }], activeId: id });

beforeEach(() => {
  mock.reset();
  mock.add(SRC, `x ${QUOTE} y`);
  mock.add(SRC2, PRICES, { title: "Pricing", site: "https://shop.example", final_url: "https://shop.example/p", url: "https://shop.example/p" });
  useCite.setState({ request: null });
});
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

describe("a citation at the cursor", () => {
  it("goes behind the words, not behind the space or the line break after them", () => {
    const doc = "# T\n\nIt shipped in 2019.  \n\nMore.\n";
    const r = insertCitation(doc, citation, { at: doc.indexOf("\n\nMore") });
    expect(r.ok && r.text.split("\n")[2]!.startsWith("It shipped in 2019.[^amark-")).toBe(true);
    const top = insertCitation(doc, citation, { at: 0 });
    expect(top.ok).toBe(false);
    const code = "```\nrm -rf\n```\n";
    const inside = insertCitation(code, citation, { at: 7 });
    expect(!inside.ok && inside.error).toContain("a code block");
  });

  it("counts the cursor in the document's own line endings", () => {
    expect(documentOffset("a\r\nbc\r\nd", 4)).toBe(5);
    expect(documentOffset("a\nbc", 3)).toBe(3);
  });

  it("is written from the Formatted view where the selection ends, and the rest keeps its bytes", async () => {
    const body = "# T\n\n* a *list*   kept\n\nIt **shipped** in 2019. It was small.\n";
    seed("c1", body, "formatted");
    const ed = await openFormatted(body, { docId: "c1", settle: 100 });
    cleanup.push(() => ed.unmount());
    let at = -1;
    ed.view.state.doc.descendants((n, pos) => {
      if (n.isText && n.text!.includes("in 2019.")) at = pos + n.text!.indexOf("in 2019.") + "in 2019.".length;
      return true;
    });
    ed.view.dispatch(ed.view.state.tr.setSelection(TextSelection.create(ed.view.state.doc, at)));
    beginCite("c1");
    const request = useCite.getState().request!;
    expect(request.mode).toBe("insert");
    expect(request.mode === "insert" && request.text.slice(0, request.at).endsWith("in 2019.")).toBe(true);
    expect(await writeCite(request, (await mock.module.sourcesIpc.get(SRC))!, QUOTE)).toBe(true);
    await wait(250);
    ed.flush();
    const [made] = parseCitations(ed.text());
    expect(made).toMatchObject({ source_id: SRC, quote: QUOTE, title: "Release notes" });
    expect(ed.text()).toContain(`It **shipped** in 2019.[^${made!.label}] It was small.`);
    expect(ed.text()).toContain("* a *list*   kept");
  });

  it("is written from the Source view at the caret, also in a CRLF file", async () => {
    const body = "# T\r\n\r\nIt shipped in 2019. It was small.\r\n";
    seed("c2", body, "source");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(SourceEditor, { docId: "c2", value: body, visible: true, lineNumbers: false, onChange: (t: string) => useDocuments.getState().setText("c2", t) })));
    cleanup.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    const held = view.state.doc.toString();
    await act(async () => view.dispatch({ selection: { anchor: held.indexOf("in 2019.") + 8 } }));
    expect(getEditor("c2", "source")!.cursorOffset!()).toBe(body.indexOf("in 2019.") + 8);
    beginCite("c2");
    expect(await writeCite(useCite.getState().request!, (await mock.module.sourcesIpc.get(SRC))!, QUOTE)).toBe(true);
    const [made] = parseCitations(text());
    expect(text()).toContain(`It shipped in 2019.[^${made!.label}] It was small.\r\n`);
    expect(text()).not.toMatch(/[^\r]\n/);
  });

  it("writes nothing for a quote the captured page does not hold", async () => {
    seed("c3", "Claim.\n", "source");
    useUi.setState({ notices: [] } as never);
    expect(await writeCite({ mode: "insert", docId: "c3", text: "Claim.\n", at: 6 }, (await mock.module.sourcesIpc.get(SRC))!, "A sentence the page never had.")).toBe(false);
    expect(text()).toBe("Claim.\n");
  });

  it("follows its place when the text above it changed meanwhile, and gives up when it cannot", () => {
    const before = "One.\n\nThe claim here.\n";
    expect(movedPosition(before, before, 21)).toBe(21);
    expect(movedPosition(before, `New.\n\n${before}`, before.indexOf("here.") + 5)).toBe(`New.\n\n${before}`.indexOf("here.") + 5);
    expect(movedPosition(before, "Something else.\n", 21)).toBeNull();
    expect(movedPosition(before, before + before, 21)).toBeNull();
  });
});

describe("picking another captured page", () => {
  it("rewrites the footnote and leaves the reference and what the writer added", () => {
    const body = `Claim.[^${A}]\n\n${DEF(A)} My own note.\n`;
    const r = retargetCitation(body, A, { ...citation, source_id: SRC2, quote: PRICES, title: "Pricing", url: "https://shop.example/p" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [c] = scanCitations(r.text);
    expect(c).toMatchObject({ label: A, source_id: SRC2, quote: PRICES });
    expect(r.text.startsWith(`Claim.[^${A}]\n`)).toBe(true);
    expect(r.text).toContain("--> My own note.\n");
    expect(retargetCitation(body, "amark-00000000", citation).ok).toBe(false);
  });
});

describe("M9 review fixes 9: Pick a captured page writes only over the footnote it was opened for", () => {
  const body = `Claim.[^${A}]\n\n${DEF(A)} My own note.\n`;
  it("writes when the footnote is as it was", async () => {
    seed("r1", body, "source");
    beginRetarget("r1", A);
    expect(await writeCite(useCite.getState().request!, (await mock.module.sourcesIpc.get(SRC2))!, PRICES)).toBe(true);
    expect(scanCitations(text())[0]).toMatchObject({ label: A, source_id: SRC2 });
  });

  it("writes nothing when the footnote changed while the picker was open", async () => {
    seed("r2", body, "source");
    beginRetarget("r2", A);
    useUi.setState({ notices: [] } as never);
    // While the user picks, the footnote is edited (by hand, or an agent replaced its citation).
    const edited = body.replace("My own note.", "A different note.");
    useDocuments.setState((st) => ({ docs: st.docs.map((d) => ({ ...d, text: edited })) }));
    expect(await writeCite(useCite.getState().request!, (await mock.module.sourcesIpc.get(SRC2))!, PRICES)).toBe(false);
    expect(text()).toBe(edited);
    expect(useUi.getState().notices.at(-1)?.message).toBe(CITATION_CHANGED);
  });
});

describe("what the cards say of a citation", () => {
  const body = `# Spec\n\n## Requirements\n\n- Chunks are 800 tokens.[^${A}] Overlap is 100.\n\n## Precedence\n\nNewer wins.[^${A}]\n\n${DEF(A)}\n`;
  it("quotes the sentence it is cited for and names the headings", () => {
    const [c] = scanCitations(body);
    expect(citedSentence(body, c!.refs[0]!.from)).toBe("Chunks are 800 tokens.");
    expect(citedWords(body, c!)).toBe("Cited twice, in Requirements and Precedence.");
    expect(citedWords(body, { refs: [c!.refs[1]!] })).toBe("Cited once, in Precedence.");
  });
  it("offers a page's sentences as quotes", () => {
    expect(sentencesOf("Notes\n\nVersion 1.0 shipped in March 2019. It was small.\nVersion 1.0 shipped in March 2019.")).toEqual(["Version 1.0 shipped in March 2019.", "It was small."]);
  });
});
