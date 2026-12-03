// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => {
  const baselines = new Map<string, Record<string, unknown>>();
  const snaps: Array<{ path: string; content: string; cause: string }> = [];
  const overwritten: string[] = [];
  const conflicts = new Map<string, string | null>();
  const diskWrites: string[] = [];
  let failSave = false;
  return {
    diskWrites,
    setFailSave: (v: boolean) => void (failSave = v),
    baselines,
    snaps,
    overwritten,
    conflicts,
    reviewIpc: {
      userName: async () => "Tester",
      baselineGet: async (p: string) => baselines.get(p) ?? null,
      baselineSet: async (p: string, patch: Record<string, unknown>) => {
        baselines.set(p, { ...(baselines.get(p) ?? { origin_kind: "file", origin_ref: null, origin_label: null }), ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) });
        return "doc-id";
      },
      snapshotCreate: async (path: string, content: string, cause: string) => {
        snaps.push({ path, content, cause });
        return { id: snaps.length, cause, name: null, inserted_at: "", size: content.length };
      },
      overwrittenAdd: async (_p: string, body: string) => void overwritten.push(body),
      conflictGet: async (p: string) => conflicts.get(p) ?? null,
      conflictSet: async (p: string, j: string | null) => void conflicts.set(p, j),
      watchPaths: async () => undefined,
      onFileChanged: async () => () => undefined,
    },
    ipc: {
      prefsSet: async () => ({}),
      writeFile: async () => 0,
      writeFileIfUnchanged: async (_p: string, _h: string, c: string) => {
        diskWrites.push(c);
        return { written: !failSave, hash: "h", mtimeMs: 1 };
      },
      readFile: async () => ({ content: "", mtime_ms: 1, hash: "h" }),
    },
  };
});
vi.mock("../../lib/ipc", () => ({ ...ipcMock, errorMessage: (e: unknown) => String(e) }));

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { TextSelection } from "@milkdown/kit/prose/state";
import { useDocuments } from "../../stores/documents";
import { recompute, startReview } from "./service";
import { withOrigin } from "./origin";
import { getReview } from "./store";
import { getEditor } from "../editor/formatCommands";
import { posAfter } from "../editor/formattedHarness";
import { FormattedEditor } from "../editor/FormattedEditor";

const PATH = "/x/a.md";
const T =
  "# Lanseringsnotat\n\nAMark er en Markdown-editor med innebygd nettleser og agentchat. Den lagrer alt i vanlige filer.\n\n## Bakgrunn\n\nVi startet prosjektet i hoest. Maalet var en rask editor for lange dokumenter.\n\n## Neste steg\n\nVi lanserer en betaversjon foer jul. Teamet bestaar foreloepig av tre personer.\n";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("M9 fixes from phase 6, round 7, 2: an agent's insertion at the cursor in the Formatted view", () => {
  it("is the agent's, though the editor reports its Markdown later (Astra)", async () => {
    const id = "c1";
    ipcMock.baselines.clear();
    useDocuments.setState({ docs: [], activeId: null });
    await tick();
    useDocuments.setState({ docs: [{ id, kind: "file", path: PATH, text: T, savedText: T, view: "formatted", status: "ready", saveError: null }], activeId: id });
    await startReview();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const Comp = () => createElement(FormattedEditor, { docId: id, value: useDocuments.getState().docs[0]!.text, visible: true, onChange: (t: string) => useDocuments.getState().setText(id, t) });
    await act(async () => root.render(createElement(Comp)));
    while (!getEditor(id, "formatted")) await tick(10);
    await tick(400);
    const pm = getEditor(id, "formatted")!.pmView!();
    pm.dispatch(pm.state.tr.setSelection(TextSelection.create(pm.state.doc, posAfter(pm, "foer jul."))));
    await tick(400);
    // What the bridge's insert_text with position "cursor" does.
    withOrigin("a:x1", () => getEditor(id, "formatted")!.insertAtCursor("Hello"));
    await tick(600);
    recompute(id);
    const out = getReview(id)!.changes.map((c) => [c.newText, c.origin, c.writer]);
    await act(async () => root.unmount());
    host.remove();
    expect(out).toEqual([[expect.stringContaining("Hello"), "agent", "a:x1"]]);
  });
});
