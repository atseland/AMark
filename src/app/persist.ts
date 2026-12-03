import { ipc } from "../lib/ipc";
import { useDocuments } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { useLayout, type LayoutState } from "../stores/layout";

export interface SavedWorkspace {
  version: 1;
  folder: string | null;
  layout: LayoutState;
  /** `agent`: the tab was opened by an agent tool, not by the user (kept across restarts, see `bridge/scope.ts`). */
  tabs: Array<{ kind: "file" | "draft"; path?: string; id?: string; view: "formatted" | "source"; agent?: true }>;
  active: number;
}

export function snapshotWorkspace(): SavedWorkspace {
  const { docs, activeId } = useDocuments.getState();
  const l = useLayout.getState();
  return {
    version: 1,
    folder: useFolder.getState().folder,
    layout: {
      sidebar: l.sidebar,
      browser: l.browser,
      chat: l.chat,
      drawer: l.drawer,
      sidebarTab: l.sidebarTab,
      drawerTab: l.drawerTab,
      editor: l.editor,
      held: l.held,
    },
    tabs: docs.map((d) =>
      d.kind === "file" ? { kind: "file", path: d.path ?? "", view: d.view, ...(d.openedBy === "agent" ? { agent: true as const } : {}) } : { kind: "draft", id: d.id, view: d.view },
    ),
    active: docs.findIndex((d) => d.id === activeId),
  };
}

/** Saves the workspace state now (quit and window close: the debounced save may still be waiting). */
export async function flushWorkspace(): Promise<void> {
  await ipc.workspaceSet(snapshotWorkspace());
}

/** Saves workspace state (open tabs, folder, panel layout) 400 ms after the last change. */
export function startPersisting(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = "";
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const snap = JSON.stringify(snapshotWorkspace());
      if (snap === last) return;
      last = snap;
      void ipc.workspaceSet(JSON.parse(snap));
    }, 400);
  };
  const unsubs = [useDocuments.subscribe(schedule), useLayout.subscribe(schedule), useFolder.subscribe(schedule)];
  return () => {
    clearTimeout(timer);
    unsubs.forEach((u) => u());
  };
}

export async function restoreWorkspace(): Promise<void> {
  const raw = (await ipc.workspaceGet()) as Partial<SavedWorkspace> | null;
  useLayout.getState().hydrate(raw?.layout);
  if (!raw) return;
  if (raw.folder) await useFolder.getState().openFolder(raw.folder);
  const docs = useDocuments.getState();
  const ids: Array<string | null> = [];
  for (const t of raw.tabs ?? []) {
    if (t.kind === "file" && t.path) ids.push(await docs.openFile(t.path, { activate: false, view: t.view, ...(t.agent === true ? { by: "agent" as const } : {}) }));
    else if (t.kind === "draft" && t.id) ids.push(await docs.openDraft(t.id, { activate: false, view: t.view }));
    else ids.push(null);
  }
  const target = ids[raw.active ?? -1] ?? ids.find((i) => i) ?? null;
  if (target) docs.activate(target);
}
