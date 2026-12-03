// @vitest-environment jsdom
/**
 * Status marks in the two real editors, with the source commands mocked: marks follow the statuses,
 * a click opens the source viewer, and the Markdown is never touched (byte for byte).
 */
import { EditorView } from "@codemirror/view";
import { NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEF, makeSourcesMock, QUOTE, SRC, SRC2 } from "./testMock";

const h = vi.hoisted(() => ({ mock: null as unknown }));
vi.mock("./ipc", async () => {
  const { makeSourcesMock: make } = await import("./testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});

const { openFormatted, typeAfter } = await import("../editor/formattedHarness");
const { SourceEditor } = await import("../editor/SourceEditor");
const { getEditor } = await import("../editor/formatCommands");
const { useDocuments } = await import("../../stores/documents");
const { refreshDocCitations, startSources, useCitations } = await import("./store");
const { resetSources } = await import("./status");
const { registerSourceViewer } = await import("./viewer");
const { insertCitation, parseCitations } = await import("./citations");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;

const A = "amark-3f2a9c1d";
const B = "amark-bbbbbbbb";
const C = "amark-cccccccc";
const TEXT = `# Title\n\nShipped in 2019.[^${A}] Later claim.[^${B}] Third.[^${C}] Own.[^1]\n\n* a *list* kept as written\n\n[^1]: Ordinary *note*.\n\n${DEF(A)}\n\n${DEF(B, SRC, "This sentence is not on the page.")}\n\n${DEF(C, SRC2)}\n`;

const opened: unknown[] = [];
const cleanup: Array<() => unknown> = [];
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const seed = (id: string, view: "formatted" | "source") =>
  useDocuments.setState({ docs: [{ id, kind: "file", path: "/p/a.md", text: TEXT, savedText: TEXT, view, status: "ready", saveError: null }], activeId: id });

beforeEach(() => {
  mock.reset();
  resetSources();
  useCitations.setState({ byDoc: {} });
  opened.length = 0;
  registerSourceViewer((r) => opened.push(r));
  mock.add(SRC, `x ${QUOTE} y`);
});
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

describe("Formatted view", () => {
  it("renders the footnotes, marks AMark citations by status and leaves the bytes alone", async () => {
    seed("f1", "formatted");
    const ed = await openFormatted(TEXT, { docId: "f1", settle: 100 });
    cleanup.push(() => ed.unmount());
    await refreshDocCitations("f1");
    await wait();
    const dom = ed.view.dom;
    const refs = [...dom.querySelectorAll<HTMLElement>('sup[data-type="footnote_reference"]')];
    expect(refs.map((r) => r.className)).toEqual(["amark-cite amark-cite-ref amark-cite-verified", "amark-cite amark-cite-ref amark-cite-missing", "amark-cite amark-cite-ref amark-cite-unknown", ""]);
    expect(refs.slice(0, 3).map((r) => r.dataset.citeN)).toEqual(["[1]", "[2]", "[3]"]);
    const defs = [...dom.querySelectorAll<HTMLElement>('dl[data-type="footnote_definition"]')];
    expect(defs).toHaveLength(4);
    expect(defs.filter((d) => d.classList.contains("amark-cite-def"))).toHaveLength(3);
    // The source comment of a citation is not shown; other comments stay as they are.
    for (const d of dom.querySelectorAll("dl.amark-cite-def")) {
      const comment = d.querySelector(".amark-cite-comment");
      expect(comment?.getAttribute("data-value")).toContain("amark-cite");
    }
    expect(dom.querySelectorAll(".amark-cite-comment")).toHaveLength(3);

    ed.flush();
    expect(ed.reported).toEqual([]);

    const click = (el: Element) => {
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    };
    click(refs[1]!);
    expect(opened).toEqual([{ sourceId: SRC, quote: "This sentence is not on the page.", label: B }]);
    click(defs[1]!.querySelector("dt")!);
    expect(opened[1]).toEqual({ sourceId: SRC, quote: QUOTE, label: A });
    // A click in the footnote's text only places the caret.
    click(defs[1]!.querySelector("dd p")!);
    expect(opened).toHaveLength(2);

    typeAfter(ed.view, "Later claim", " indeed");
    ed.flush();
    expect(ed.text()).toBe(TEXT.replace("Later claim", "Later claim indeed"));
  });

  it("opens a citation with Enter on its selected or focused mark, and leaves Enter alone beside it", async () => {
    seed("f6", "formatted");
    const ed = await openFormatted(TEXT, { docId: "f6", settle: 100 });
    cleanup.push(() => ed.unmount());
    await refreshDocCitations("f6");
    await wait();
    let ref = -1;
    ed.view.state.doc.descendants((n, pos) => {
      if (ref < 0 && n.type.name === "footnote_reference") ref = pos;
      return true;
    });
    const enter = (target: Element) => {
      const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      target.dispatchEvent(e);
      return e.defaultPrevented;
    };
    // The arrow keys select the reference.
    ed.view.dispatch(ed.view.state.tr.setSelection(NodeSelection.create(ed.view.state.doc, ref)));
    expect(enter(ed.view.dom)).toBe(true);
    expect(opened).toEqual([{ sourceId: SRC, quote: QUOTE, label: A }]);
    // The mark with the keyboard on it.
    const mark = ed.view.dom.querySelector<HTMLElement>(`sup[data-cite="${B}"]`)!;
    expect(mark.getAttribute("tabindex")).toBe("0");
    expect(mark.getAttribute("aria-keyshortcuts")).toBe("Enter");
    expect(enter(mark)).toBe(true);
    expect(opened[1]).toMatchObject({ label: B });
    // The caret behind a reference: Enter is the editor's.
    ed.view.dispatch(ed.view.state.tr.setSelection(TextSelection.create(ed.view.state.doc, ref + 1)));
    enter(ed.view.dom);
    expect(opened).toHaveLength(2);
  });

  it("hides only the comment that makes the citation, also on a line of its own", async () => {
    const own = (label: string) => `[^${label}]: [Release notes](https://example.org/notes), accessed 2026-12-02:\n    “${QUOTE}”`;
    const cite = (source: string) => `<!-- amark-cite {"source":"${source}"} -->`;
    const wrapped = `x[^${A}] z[^${B}] y[^1]\n\n${own(A)}\n    ${cite(SRC)}\n\n${own(B)} and ${cite(SRC)} my <!-- own note --> ${cite(SRC2)}\n\n[^1]: Ordinary ${cite(SRC)} note.\n`;
    useDocuments.setState({ docs: [{ id: "f4", kind: "file", path: "/p/a.md", text: wrapped, savedText: wrapped, view: "formatted", status: "ready", saveError: null }], activeId: "f4" });
    const ed = await openFormatted(wrapped, { docId: "f4", settle: 100 });
    cleanup.push(() => ed.unmount());
    await refreshDocCitations("f4");
    await wait();
    const hidden = [...ed.view.dom.querySelectorAll(".amark-cite-comment")];
    expect(hidden.map((h) => `${h.closest("dl")!.getAttribute("data-label")} ${h.getAttribute("data-value")}`)).toEqual([`${A} ${cite(SRC)}`, `${B} ${cite(SRC)}`]);
    // The comment that has a line (a paragraph) to itself leaves no empty line behind.
    expect([...ed.view.dom.querySelectorAll(".amark-cite-comment-line")].map((p) => p.closest("dl")!.getAttribute("data-label"))).toEqual([A]);
    ed.flush();
    expect(ed.reported).toEqual([]);
  });

  it("Backspace behind the hidden comment acts on the visible text, not on the comment", async () => {
    // Text behind the comment, so that Delete has something to act on without joining blocks.
    const text = TEXT.replace(DEF(A), `${DEF(A)} tail`);
    useDocuments.setState({ docs: [{ id: "f5", kind: "file", path: "/p/a.md", text, savedText: text, view: "formatted", status: "ready", saveError: null }], activeId: "f5" });
    const ed = await openFormatted(text, { docId: "f5", settle: 100 });
    cleanup.push(() => ed.unmount());
    await refreshDocCitations("f5");
    await wait();
    let comment = -1;
    ed.view.state.doc.descendants((n, pos) => {
      if (comment < 0 && n.type.name === "html" && String(n.attrs.value).includes("amark-cite")) comment = pos;
      return true;
    });
    const size = ed.view.state.doc.nodeAt(comment)!.nodeSize;
    const at = (pos: number) => ed.view.dispatch(ed.view.state.tr.setSelection(TextSelection.create(ed.view.state.doc, pos)));
    const press = (key: string) => ed.view.someProp("handleKeyDown", (f) => f(ed.view, new KeyboardEvent("keydown", { key })));
    at(comment + size);
    press("Backspace");
    expect(ed.view.state.selection.from).toBe(comment);
    at(comment);
    press("Delete");
    expect(ed.view.state.selection.from).toBe(comment + size);
    expect(ed.view.state.doc.nodeAt(comment)!.type.name).toBe("html");
    ed.flush();
    expect(ed.reported).toEqual([]);
  });

  it("editing a quote in the footnote keeps the citation readable and checks it again", async () => {
    seed("f2", "formatted");
    const ed = await openFormatted(TEXT, { docId: "f2", settle: 100 });
    cleanup.push(await startSources(), () => ed.unmount());
    typeAfter(ed.view, "Version 1.0", " never");
    ed.flush();
    useDocuments.getState().setText("f2", ed.text());
    await wait(350);
    const lines = ed.text().split("\n");
    expect(lines.filter((l, i) => l !== TEXT.split("\n")[i])).toEqual([DEF(A, SRC, "Version 1.0 never shipped in March 2019.")]);
    expect(ed.view.dom.querySelector(`sup[data-cite="${A}"]`)!.className).toContain("amark-cite-missing");
  });
});

describe("Source view", () => {
  it("marks references and definitions, redraws on edits and opens the viewer on a click", async () => {
    seed("s1", "source");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const reported: string[] = [];
    await act(async () => root.render(createElement(SourceEditor, { docId: "s1", value: TEXT, visible: true, lineNumbers: false, onChange: (t: string) => void reported.push(t) })));
    cleanup.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });
    await wait();
    const dots = () => [...host.querySelectorAll<HTMLElement>(".cm-cite-dot")].map((d) => `${d.dataset.cite} ${d.className.replace("cm-cite-dot amark-cite-", "")}`);
    expect(dots()).toEqual([`${A} verified`, `${B} missing`, `${C} unknown`, `${A} verified`, `${B} missing`, `${C} unknown`]);
    expect(reported).toEqual([]);

    host.querySelector<HTMLElement>(`.cm-cite-dot[data-cite="${B}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    expect(opened).toEqual([{ sourceId: SRC, quote: "This sentence is not on the page.", label: B }]);

    // Enter with the caret inside a reference, or on its mark; at the reference's edge it is a new line.
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    const enter = (target: Element) => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    const token = TEXT.indexOf(`[^${A}]`);
    await act(async () => view.dispatch({ selection: { anchor: token + 4 } }));
    await act(async () => enter(view.contentDOM));
    expect(opened[1]).toEqual({ sourceId: SRC, quote: QUOTE, label: A });
    expect(view.state.doc.toString()).toBe(TEXT);
    await act(async () => enter(host.querySelector(`.cm-cite-dot[data-cite="${B}"]`)!));
    expect(opened[2]).toMatchObject({ label: B });
    await act(async () => view.dispatch({ selection: { anchor: token } }));
    await act(async () => enter(view.contentDOM));
    expect(opened).toHaveLength(3);
    await act(async () => getEditor("s1", "source")!.applyText(TEXT));

    await act(async () => getEditor("s1", "source")!.applyText(TEXT.replace("This sentence is not on the page.", QUOTE)));
    await wait(320);
    expect(dots()[1]).toBe(`${B} verified`);
  });
});

describe("Formatted view serialisation", () => {
  it("re-serialising an edited footnote with escaped page text reads back the same", async () => {
    const quote = 'a ] b [ c * d _e_ \\ f `h` <script> &amp; $x$ ~~y~~ “z” "w" www.example.com | # end';
    const made = insertCitation("Start.\n", { source_id: SRC, quote, title: "T](http://evil.test) **bold** [x]", url: "https://x.test/a_(b)", accessed: "2026-12-02", label: A }, { line: 1 });
    if (!made.ok) throw new Error(made.error);
    seed("f3", "formatted");
    const ed = await openFormatted(made.text, { docId: "f3", settle: 100 });
    cleanup.push(() => ed.unmount());
    ed.flush();
    expect(ed.reported).toEqual([]);
    typeAfter(ed.view, "end", "ing");
    ed.flush();
    const [before] = parseCitations(made.text);
    const [after] = parseCitations(ed.text());
    expect(after).toEqual({ ...before, quote: before!.quote.replace("end", "ending") });
    // Typing beside the reference leaves the footnote's bytes alone.
    typeAfter(ed.view, "Start", "ed");
    ed.flush();
    expect(ed.text()).toContain(`Started.[^${A}]\n`);
  });
});
