// @vitest-environment jsdom
/** MCP `add_citation` against the two real editors: what it changes, what undo takes back. */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeSourcesMock, QUOTE, SRC } from "../features/sources/testMock";

const h = vi.hoisted(() => ({ mock: null as unknown }));
vi.mock("../features/sources/ipc", async () => {
  const { makeSourcesMock: make } = await import("../features/sources/testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});
vi.mock("../lib/ipc", () => ({
  errorMessage: String,
  ipc: { canonicalPath: async (p: string) => p, writeFileIfUnchanged: async () => ({ written: true }), recentsList: async () => [], pathKind: async () => "file" },
  reviewIpc: { watchPaths: async () => undefined },
  bridgeIpc: {},
}));
vi.mock("../features/policy/ipc", () => ({
  policyIpc: { mode: async () => ({ mode: "direct", requested: "direct", source: "policy", rule: null, root: null, rel: null, in_git: true, policy_error: null, policy_file: null, frontmatter: null, note: null }) },
  auditIpc: {},
}));

const { typeAfter } = await import("../features/editor/formattedHarness");
const { FormattedEditor } = await import("../features/editor/FormattedEditor");
const { SourceEditor } = await import("../features/editor/SourceEditor");
const { getEditor } = await import("../features/editor/formatCommands");
const { handlers } = await import("./handlers");
const { useDocuments } = await import("../stores/documents");
const { useFolder } = await import("../stores/folder");
const { resetSources } = await import("../features/sources/status");
const { parseCitations } = await import("../features/sources/citations");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;

const PATH = "/proj/notes.md";
const cleanup: Array<() => Promise<void>> = [];
const seed = (text: string, view: "formatted" | "source") =>
  useDocuments.setState({ docs: [{ id: "n", kind: "file", path: PATH, text, savedText: text, view, status: "ready", saveError: null }], activeId: "n" });
const text = () => useDocuments.getState().docs[0]!.text;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const add = () => handlers.add_citation!({ path: PATH, source_id: SRC, quote: QUOTE, after_text: "released in 2019." });

beforeEach(() => {
  mock.reset();
  resetSources();
  mock.add(SRC, `Notes. ${QUOTE} End.`, { title: "Release notes" });
  useFolder.setState({ folder: "/proj" });
});
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

it.each(["\n", "\r\n"])("Source view (%j): two insertions, the caret stays, one undo takes the footnote back", async (eol) => {
  const start = ["# Notes", "", "The tool was released in 2019.", "", "A last paragraph.", "", ""].join(eol);
  seed(start, "source");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(SourceEditor, { docId: "n", value: start, visible: true, lineNumbers: false, onChange: (t: string) => useDocuments.getState().setText("n", t) })));
  cleanup.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const editor = () => getEditor("n", "source")!;
  // The caret in the last paragraph, behind the place of the reference.
  await act(async () => editor().revealLine(5));
  const before = editor().getSelection();
  await act(async () => void (await add()));
  const [c] = parseCitations(text());
  const definition = text().split(eol).find((l) => l.startsWith(`[^${c!.label}]:`))!;
  expect(text()).toBe(["# Notes", "", `The tool was released in 2019.[^${c!.label}]`, "", "A last paragraph.", "", definition, ""].join(eol));
  const after = editor().getSelection();
  expect(after.cursorLine).toBe(before.cursorLine);
  expect(after.from).toBe(before.from! + `[^${c!.label}]`.length);
  await act(async () => editor().undo());
  expect(text()).toBe(start);
});

it("Formatted view: typing not yet reported is kept, and one undo takes only the footnote back", async () => {
  const start = "# Notes\n\nThe tool was released in 2019.\n\n* a *list* kept as written\n";
  seed(start, "formatted");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // As in the app: what the editor reports goes to the store at once.
  await act(async () => root.render(createElement(FormattedEditor, { docId: "n", value: start, visible: true, onChange: (t: string) => useDocuments.getState().setText("n", t) })));
  cleanup.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  for (let i = 0; i < 250 && !getEditor("n", "formatted"); i++) await wait(20);
  await wait(200);
  const editor = () => getEditor("n", "formatted")!;
  typeAfter(editor().pmView!(), "kept as written", " here");
  expect(text()).toBe(start); // the editor reports typing a moment later
  await act(async () => void (await add()));
  const [c] = parseCitations(text());
  expect(text()).toContain(`released in 2019.[^${c!.label}]`);
  expect(text()).toContain("* a *list* kept as written here\n");
  await wait(300);
  await act(async () => editor().undo());
  await wait(300);
  editor().flush();
  expect(text()).toBe(start.replace("as written", "as written here"));
});
