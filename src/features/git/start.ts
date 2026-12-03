/** Wires git into the app: refresh triggers, next/previous changed file keys, and the "UI ready" signal for the CLI. */
import { matches } from "../../app/keymap";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { cliIpc, onGitChanged } from "./ipc";
import { refreshGit, scheduleRefresh, stepChangedFile, useGit } from "./store";

/** Mod-Alt-] / Mod-Alt-[ : next / previous changed file. */
export function handleGitKey(e: KeyboardEvent): boolean {
  if (e.isComposing) return false;
  const step = matches(e, "file_next") ? 1 : matches(e, "file_prev") ? -1 : 0;
  if (!step) return false;
  void stepChangedFile(step);
  return true;
}

export async function startGit(): Promise<() => void> {
  (window as unknown as { __amarkGit?: unknown }).__amarkGit = { useGit, refreshGit };
  const onKey = (e: KeyboardEvent) => {
    if (handleGitKey(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  window.addEventListener("keydown", onKey, true);
  const onFocus = () => scheduleRefresh(250);
  window.addEventListener("focus", onFocus);

  let lastFolder = useFolder.getState().folder;
  const unFolder = useFolder.subscribe((s) => {
    if (s.folder !== lastFolder) {
      lastFolder = s.folder;
      void refreshGit();
    }
  });
  // A save (or an outside change that reached disk) can change the status: refresh, debounced.
  const saved = new Map<string, string>();
  const unDocs = useDocuments.subscribe((s) => {
    let changed = false;
    for (const d of s.docs) {
      if (saved.get(d.id) !== d.savedText) {
        if (saved.has(d.id)) changed = true;
        saved.set(d.id, d.savedText);
      }
    }
    if (changed && useGit.getState().repo) scheduleRefresh(1500);
  });
  // A stage, unstage or commit made through AMark (the drawer or the agent).
  let unGit: (() => void) | undefined;
  void Promise.resolve()
    .then(() => onGitChanged(() => scheduleRefresh(100)))
    .then((u) => (unGit = u))
    .catch(() => undefined);
  void refreshGit();
  void cliIpc.uiReady().catch(() => undefined);
  return () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("focus", onFocus);
    unFolder();
    unDocs();
    unGit?.();
  };
}
