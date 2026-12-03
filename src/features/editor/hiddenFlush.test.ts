// @vitest-environment jsdom
/**
 * Both views of a document stay mounted, and the hidden one is not kept up to date. Flushing the
 * editors (what every save does first) must not bring its older text back.
 */
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({
  errorMessage: String,
  ipc: { draftSave: async () => undefined, recentsList: async () => [] },
  reviewIpc: { watchPaths: async () => undefined },
  bridgeIpc: {},
}));

await import("./formattedHarness");
const { DocEditor } = await import("./DocEditor");
const { getEditor, flushEditors } = await import("./formatCommands");
const { useDocuments } = await import("../../stores/documents");

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const text = () => useDocuments.getState().docs[0]!.text;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

it("a flush never pushes the hidden view's older text over the document", async () => {
  useDocuments.setState({ docs: [{ id: "x", kind: "draft", path: null, text: "one\n", savedText: "one\n", view: "source", status: "ready", saveError: null }], activeId: "x" });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const App = () => createElement(DocEditor, { doc: useSyncExternalStore(useDocuments.subscribe, () => useDocuments.getState().docs[0]!), active: true });
  await act(async () => root.render(createElement(App)));
  cleanup.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  // Source first, then Formatted: the Source view stays mounted and keeps "one".
  await act(async () => useDocuments.getState().setView("x", "formatted"));
  for (let i = 0; i < 250 && !getEditor("x", "formatted"); i++) await wait();
  await act(async () => wait(200));
  await act(async () => getEditor("x", "formatted")!.applyText("one\n\ntwo\n"));
  expect(text()).toBe("one\n\ntwo\n");
  await act(async () => flushEditors("x"));
  expect(text()).toBe("one\n\ntwo\n");
  // Back to Source: it catches up, and what is typed there is reported as it happens.
  await act(async () => useDocuments.getState().setView("x", "source"));
  await act(async () => getEditor("x", "source")!.insertAtCursor("zero "));
  expect(text()).toContain("zero ");
  await act(async () => flushEditors("x"));
  expect(text()).toContain("zero ");
  expect(text()).toContain("two");
}, 20000);
