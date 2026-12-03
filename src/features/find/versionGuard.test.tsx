// @vitest-environment jsdom
/** M9 review fixes, round 2, finding 3: nothing writes into the live text while an old version is read. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { useFind } from "./store";
import { FindPanel } from "./FindPanel";
import { registerEditor, type EditorHandle } from "../editor/formatCommands";
import { useDocuments, type Doc } from "../../stores/documents";
import { useVersions } from "../versions/store";
import { offerUndo, runUndo, useUndo } from "../review/undo";
import { UndoBar } from "../review/Banners";
import { runCommand } from "../../app/commands";
import { useUi } from "../../stores/ui";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doc: Doc = { id: "d", kind: "file", path: "/w/a.md", text: "one one\n", savedText: "one one\n", view: "source", status: "ready", saveError: null };
const replaced: string[] = [];
const status = { count: 2, current: 0 };
const find = {
  setQuery: () => status,
  status: () => status,
  next: () => status,
  prev: () => status,
  goTo: () => status,
  replaceCurrent: (r: string) => (replaced.push(`one:${r}`), status),
  replaceAll: (r: string) => (replaced.push(`all:${r}`), 2),
};
let unregister: () => void;
let unmount: (() => Promise<void>) | null = null;

const viewOld = () => useVersions.setState({ viewing: { d: { snapshot: { id: 1, name: null, cause: "manual", inserted_at: "", size: 0, content: "old" } } } });

beforeEach(() => {
  replaced.length = 0;
  useDocuments.setState({ docs: [doc], activeId: "d" });
  useVersions.setState({ viewing: {} });
  useUndo.setState({ byDoc: {} });
  useUi.getState().dismissAll();
  unregister = registerEditor("d", "source", { find } as unknown as EditorHandle);
  useFind.setState({ open: true, replaceOpen: true, query: "one", replacement: "two", status });
});
afterEach(async () => {
  unregister();
  await unmount?.();
  unmount = null;
  useVersions.setState({ viewing: {} });
});

async function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}

describe("3. an old version on screen", () => {
  it("Replace and Replace All in an already open Find panel do nothing to the live text, and say why", () => {
    viewOld();
    useFind.getState().replaceOne();
    useFind.getState().replaceEvery();
    expect(replaced).toEqual([]);
    expect(useUi.getState().notices.at(-1)?.message).toMatch(/old version/);
  });

  it("the panel's Replace controls are disabled meanwhile, and come back afterwards", async () => {
    const el = await render(<FindPanel />);
    const buttons = () => [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => /^Replace (this|all)/.test(b.title));
    const field = () => el.querySelector<HTMLInputElement>('input[aria-label="Replace with"]')!;
    expect(buttons().map((b) => b.disabled)).toEqual([false, false]);
    await act(async () => viewOld());
    expect(buttons().map((b) => b.disabled)).toEqual([true, true]);
    expect(field().disabled).toBe(true);
    await act(async () => useVersions.setState({ viewing: {} }));
    expect(buttons().map((b) => b.disabled)).toEqual([false, false]);
    useFind.getState().replaceOne();
    expect(replaced).toEqual(["one:two"]);
  });

  it("review Undo (toast and menu) does nothing to the live text, and the toast's Undo is disabled", async () => {
    let undone = 0;
    offerUndo("d", "Accepted A1", () => undone++);
    viewOld();
    const el = await render(<UndoBar docId="d" />);
    expect(el.querySelector<HTMLButtonElement>('[data-testid="undo-run"]')!.disabled).toBe(true);
    runUndo("d");
    runCommand("review_undo");
    expect(undone).toBe(0);
    expect(useUndo.getState().byDoc.d).toHaveLength(1);
    expect(useUi.getState().notices.at(-1)?.message).toMatch(/old version/);
    await act(async () => useVersions.setState({ viewing: {} }));
    runCommand("review_undo");
    expect(undone).toBe(1);
  });
});
