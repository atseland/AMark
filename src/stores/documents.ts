/**
 * Open documents (tabs).
 *
 * Editor state model: every open document owns ONE Markdown string (`text`). The Formatted
 * (Milkdown) and Source (CodeMirror) editors are views over it: each editor reports edits into
 * `setText`, and applies `text` back into itself when it changed from the other side. Editors for
 * every open tab stay mounted (hidden), so each keeps its own undo history.
 *
 * Persistence: file documents are written (atomically, in Rust) 500 ms after the last edit;
 * drafts are stored in the `drafts` table 300 ms after the last edit. `savedText` is the last
 * text known to be on disk / in the DB, `dirty` is `text !== savedText`.
 */
import { create } from "zustand";
import { contentHash } from "../lib/hash";
import { flushEditors } from "../features/editor/formatCommands";
import { errorMessage, ipc, type ViewMode } from "../lib/ipc";
import { currentOrigin } from "../features/review/origin";
import { isAgentLane } from "../features/review/lanes";
import { basename, dirname, fileNameFromTitle, isInside, remapPath, titleFromMarkdown } from "../lib/paths";
import { useFolder } from "./folder";
import { useSettings } from "./settings";
import { useUi } from "./ui";

export interface Doc {
  id: string;
  kind: "file" | "draft";
  /** Absolute path for files, null for drafts. */
  path: string | null;
  text: string;
  savedText: string;
  view: ViewMode;
  status: "loading" | "ready";
  saveError: string | null;
  /**
   * Set when an agent tool opened this tab (not the user). Such a document is the agent's to read,
   * but outside the open folder it is not the agent's to change (see `bridge/scope.ts`). Cleared
   * when the user opens the same file themselves.
   */
  openedBy?: "agent";
}

export function docTitle(d: Doc): string {
  return d.kind === "file" && d.path ? basename(d.path) : titleFromMarkdown(d.text);
}

export function isDirty(d: Doc): boolean {
  return d.text !== d.savedText;
}

export const FILE_SAVE_DELAY_MS = 500;
export const DRAFT_SAVE_DELAY_MS = 300;

interface DocsState {
  docs: Doc[];
  activeId: string | null;
  openFile: (path: string, opts?: { activate?: boolean; view?: ViewMode; by?: "agent" }) => Promise<string | null>;
  newDraft: (initialText?: string) => Promise<string>;
  openDraft: (draftId: string, opts?: { activate?: boolean; view?: ViewMode }) => Promise<string | null>;
  /** Flush, save, re-verify, then close. Resolves false (tab kept, error shown) when the text could not be saved. */
  close: (id: string) => Promise<boolean>;
  activate: (id: string) => void;
  setText: (id: string, text: string) => void;
  setView: (id: string, view: ViewMode) => void;
  toggleView: (id?: string) => void;
  /** Mod-S: flush a file now; for a draft run Save As. */
  saveActive: () => Promise<void>;
  flush: (id: string) => Promise<boolean>;
  /** Flush every document; resolves with the documents that still hold unsaved text afterwards. */
  flushAll: () => Promise<Doc[]>;
  move: (from: number, to: number) => void;
  /** Move the active tab one step left (-1) or right (1); stops at the ends. */
  moveActive: (step: -1 | 1) => void;
  pathRenamed: (from: string, to: string) => void;
  pathRemoved: (path: string) => Promise<void>;
  reset: () => void;
}

/**
 * Largest document the Formatted view edits (characters). Above it, every save re-serialises the
 * whole ProseMirror document (measured: about 0.5 s at 190 KB and 2.8 s at 1 MB per pause in
 * typing, M6 hardening), so such documents open in the Source view and the Formatted view is refused
 * with a notice. The Source view, the review and search handle multi-megabyte files.
 */
export const FORMATTED_MAX_CHARS = 512 * 1024;
export const tooLargeForFormatted = (text: string): boolean => text.length > FORMATTED_MAX_CHARS;
function refuseFormatted(d: { path: string | null; text: string }): void {
  const mb = (d.text.length / 1_048_576).toFixed(1);
  useUi.getState().notify(`${d.path ? basename(d.path) : "This draft"} is too large for the Formatted view (${mb} MB of text; the limit is ${FORMATTED_MAX_CHARS / 1024} KB). It stays in the Source view.`);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Map<string, Promise<boolean>>();
/**
 * Overwrite authorisation per document: the hash of the disk content the user was told about
 * ("changed on disk ... Cmd-S replaces it"). An explicit Save may overwrite only a file that still
 * has exactly that hash; if it changed again the save is refused and the new content is merged.
 * Cleared by every successful save and by a reconcile with the disk.
 */
const forceHash = new Map<string, string>();
/** Called when a save found the disk content different from what the document last saw (the review service merges it). */
let diskDiffersHandler: ((path: string) => void) | null = null;
export function setDiskDiffersHandler(fn: ((path: string) => void) | null): void {
  diskDiffersHandler = fn;
}
/** The document and the disk agree again (merge or reload): an old overwrite authorisation no longer applies. */
export function clearOverwriteAuthorization(id: string): void {
  forceHash.delete(id);
}
/**
 * Documents whose unsaved text contains an edit an agent made through the MCP bridge (set by
 * `setText` while the review origin is `agent`). The next save tells the backend, which then never
 * records an approval for it: only human typing (or accepting a proposal) may approve text.
 */
const agentTouched = new Set<string>();
const conflictRetry = new Map<string, ReturnType<typeof setTimeout>>();
/** How long an autosave refusal waits for the file watcher's merge before it is reported. */
export const CONFLICT_GRACE_MS = 1500;

/** Canonical spelling of a path; documents are keyed by it so one file is never open twice. */
export async function canonical(path: string): Promise<string> {
  try {
    return await ipc.canonicalPath(path);
  } catch {
    return path;
  }
}

function patchDoc(id: string, patch: Partial<Doc>) {
  useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === id ? { ...d, ...patch } : d)) }));
}

function getDoc(id: string): Doc | undefined {
  return useDocuments.getState().docs.find((d) => d.id === id);
}

function clearTimer(id: string) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
}

function schedule(id: string) {
  clearTimer(id);
  const d = getDoc(id);
  if (!d) return;
  const delay = d.kind === "file" ? FILE_SAVE_DELAY_MS : DRAFT_SAVE_DELAY_MS;
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      void persist(id);
    }, delay),
  );
}

/**
 * Writes the current text; coalesces concurrent calls so writes for one document never overlap.
 * `explicit` = the user pressed Save: a vanished file is recreated, and a disk change the user was
 * told about (`forceHash`) may be overwritten, but only that exact content.
 */
function persist(id: string, explicit = false): Promise<boolean> {
  const running = inFlight.get(id);
  if (running) return running.then(() => persist(id, explicit));
  const p = (async () => {
    // The editors publish edits with a delay: read their current state before deciding what to write.
    flushEditors(id);
    const d = getDoc(id);
    if (!d || d.status !== "ready") return true;
    if (d.text === d.savedText) {
      agentTouched.delete(id); // the agent's edit was undone: nothing to record
      return true;
    }
    const text = d.text;
    const agentEdit = agentTouched.delete(id);
    try {
      if (d.kind === "file" && d.path) {
        const authorised = explicit ? forceHash.get(id) : undefined;
        // Refused when the file no longer has the content we last saw (or the one the user agreed to
        // replace): someone else changed it, and the merge (not this overwrite) decides what happens.
        const w = await ipc.writeFileIfUnchanged(d.path, authorised ?? contentHash(d.savedText), text, explicit, agentEdit);
        if (!w.written) {
          if (agentEdit) agentTouched.add(id);
          diskConflict(id, d.path);
          return false;
        }
        forceHash.delete(id);
      } else await ipc.draftSave(d.id, text);
      patchDoc(id, { savedText: text, saveError: null });
      return true;
    } catch (e) {
      if (agentEdit) agentTouched.add(id);
      const msg = errorMessage(e);
      patchDoc(id, { saveError: msg });
      useUi.getState().notify(`Could not save ${docTitle(d)}: ${msg}`, "error");
      return false;
    }
  })();
  inFlight.set(id, p);
  void p.finally(() => {
    if (inFlight.get(id) === p) inFlight.delete(id);
  });
  return p;
}

/**
 * A save found the file changed on disk. Nothing was written. The merge normally updates the
 * document within a moment (and its next autosave then succeeds); if that has not happened after a
 * grace period, try once more and then tell the user how to resolve it. Reporting records which
 * disk content the user was told about ({@link forceHash}), so a later Save replaces only that.
 */
function diskConflict(id: string, path: string) {
  window.dispatchEvent(new CustomEvent("amark:disk-conflict", { detail: { id } }));
  // Do not wait for the watcher: reconcile with the disk right now.
  diskDiffersHandler?.(path);
  if (conflictRetry.has(id)) return;
  conflictRetry.set(
    id,
    setTimeout(() => {
      conflictRetry.delete(id);
      const d = getDoc(id);
      if (!d || d.text === d.savedText) return;
      void persist(id).then(async (ok) => {
        const cur = getDoc(id);
        if (ok || !cur || !cur.path) return;
        if (cur.text === cur.savedText) return;
        let seen: string | null = null;
        try {
          seen = (await ipc.readFile(cur.path)).hash;
        } catch {
          /* unreadable: no authorisation is recorded, an explicit Save will say why */
        }
        if (seen === null || forceHash.get(id) === seen) return;
        forceHash.set(id, seen);
        const msg = `${docTitle(cur)} changed on disk and was not overwritten. Press Cmd-S to replace the file with your version.`;
        patchDoc(id, { saveError: msg });
        useUi.getState().notify(msg, "error");
      });
    }, CONFLICT_GRACE_MS),
  );
}

export const useDocuments = create<DocsState>((set, get) => ({
  docs: [],
  activeId: null,

  openFile: async (path, opts = {}) => {
    const activate = opts.activate ?? true;
    // Key by the canonical path: `/a/./b.md`, a symlink and the real path are one document.
    const requested = path;
    path = await canonical(path);
    const existing = get().docs.find((d) => d.path === path);
    if (existing) {
      // The user opening a file the agent had opened makes the tab theirs.
      if (existing.openedBy && opts.by !== "agent") patchDoc(existing.id, { openedBy: undefined });
      if (activate) set({ activeId: existing.id });
      return existing.id;
    }
    const id = crypto.randomUUID();
    const view = opts.view ?? useSettings.getState().prefs.default_view;
    set((s) => ({
      docs: [...s.docs, { id, kind: "file", path, text: "", savedText: "", view, status: "loading", saveError: null, ...(opts.by === "agent" ? { openedBy: "agent" as const } : {}) }],
      activeId: activate ? id : (s.activeId ?? id),
    }));
    try {
      const { content } = await ipc.readFile(path);
      const large = view === "formatted" && tooLargeForFormatted(content);
      patchDoc(id, { text: content, savedText: content, status: "ready", ...(large ? { view: "source" as const } : {}) });
      if (large) refuseFormatted({ path, text: content });
      void ipc.recentsAdd(path, "file").then(() => useFolder.getState().loadRecents());
      return id;
    } catch (e) {
      set((s) => {
        const docs = s.docs.filter((d) => d.id !== id);
        return { docs, activeId: s.activeId === id ? (docs[docs.length - 1]?.id ?? null) : s.activeId };
      });
      useUi.getState().notify(`Could not open ${basename(requested)}: ${errorMessage(e)}`, "error");
      void ipc.recentsRemove(requested).then(() => useFolder.getState().loadRecents());
      return null;
    }
  },

  newDraft: async (initialText = "") => {
    const draft = await ipc.draftCreate();
    if (initialText) await ipc.draftSave(draft.id, initialText);
    const view = useSettings.getState().prefs.default_view;
    set((s) => ({
      docs: [
        ...s.docs,
        { id: draft.id, kind: "draft", path: null, text: initialText, savedText: initialText, view, status: "ready", saveError: null },
      ],
      activeId: draft.id,
    }));
    return draft.id;
  },

  openDraft: async (draftId, opts = {}) => {
    const existing = get().docs.find((d) => d.id === draftId);
    if (existing) {
      if (opts.activate ?? true) set({ activeId: existing.id });
      return existing.id;
    }
    const draft = await ipc.draftGet(draftId);
    if (!draft) return null;
    const wanted = opts.view ?? useSettings.getState().prefs.default_view;
    const view = wanted === "formatted" && tooLargeForFormatted(draft.raw) ? "source" : wanted;
    set((s) => ({
      docs: [
        ...s.docs,
        { id: draft.id, kind: "draft", path: null, text: draft.raw, savedText: draft.raw, view, status: "ready", saveError: null },
      ],
      activeId: (opts.activate ?? true) ? draft.id : (s.activeId ?? draft.id),
    }));
    return draft.id;
  },

  close: async (id) => {
    const d0 = getDoc(id);
    if (!d0) return true;
    // Save until the text on screen equals the text on disk: typing during the save starts another round.
    let saved = false;
    for (let round = 0; round < 8; round++) {
      clearTimer(id);
      flushEditors(id);
      const cur = getDoc(id);
      if (!cur) return true; // closed by someone else meanwhile
      if (cur.text === cur.savedText) {
        saved = true;
        break;
      }
      const started = cur.text;
      const ok = await persist(id, true);
      if (!ok) break;
      flushEditors(id);
      if (getDoc(id)?.text === started) {
        saved = true;
        break;
      }
    }
    const d = getDoc(id);
    if (!d) return true;
    if (!saved || d.text !== d.savedText) {
      // Keep the tab: closing now would drop text that is on no disk.
      const why = d.saveError ?? "it changed while it was being saved";
      useUi.getState().notify(`${docTitle(d)} was not closed: its latest text could not be saved (${why}).`, "error");
      return false;
    }
    if (d.kind === "draft" && d.text.trim() === "") await ipc.draftDelete(d.id).catch(() => undefined);
    forceHash.delete(id);
    const retry = conflictRetry.get(id);
    if (retry) clearTimeout(retry);
    conflictRetry.delete(id);
    set((s) => {
      const idx = s.docs.findIndex((x) => x.id === id);
      const docs = s.docs.filter((x) => x.id !== id);
      let activeId = s.activeId;
      if (activeId === id) activeId = docs[Math.min(idx, docs.length - 1)]?.id ?? null;
      return { docs, activeId };
    });
    void useFolder.getState().loadRecents();
    return true;
  },

  activate: (id) => set({ activeId: id }),

  setText: (id, text) => {
    const d = getDoc(id);
    if (!d || d.status !== "ready" || d.text === text) return;
    if (isAgentLane(currentOrigin())) agentTouched.add(id);
    patchDoc(id, { text });
    schedule(id);
  },

  setView: (id, view) => {
    const d = getDoc(id);
    if (d && view === "formatted" && d.view !== "formatted" && tooLargeForFormatted(d.text)) return refuseFormatted(d);
    patchDoc(id, { view });
  },

  toggleView: (id) => {
    const target = id ?? get().activeId;
    const d = target ? getDoc(target) : undefined;
    if (!d) return;
    if (d.view === "source" && tooLargeForFormatted(d.text)) return refuseFormatted(d);
    patchDoc(d.id, { view: d.view === "formatted" ? "source" : "formatted" });
  },

  flush: async (id) => {
    clearTimer(id);
    return persist(id);
  },

  flushAll: async () => {
    await Promise.all(get().docs.map((d) => get().flush(d.id)));
    for (const d of get().docs) flushEditors(d.id);
    return get().docs.filter((d) => d.status === "ready" && d.text !== d.savedText);
  },

  saveActive: async () => {
    const { activeId } = get();
    const d = activeId ? getDoc(activeId) : undefined;
    if (!d) return;
    if (d.kind === "file") {
      clearTimer(d.id);
      await persist(d.id, true);
      return;
    }
    // Draft: Save As.
    clearTimer(d.id);
    const folder = useFolder.getState().folder;
    const picked = await ipc.saveFileDialog(fileNameFromTitle(titleFromMarkdown(d.text)), folder);
    if (!picked) return;
    const target = await canonical(picked);
    if (get().docs.some((x) => x.path === target && x.id !== d.id)) {
      useUi.getState().notify(`${basename(target)} is already open in another tab. Close it first or pick another name.`, "error");
      return;
    }
    try {
      await ipc.writeFile(target, d.text);
    } catch (e) {
      useUi.getState().notify(`Could not save: ${errorMessage(e)}`, "error");
      return;
    }
    const current = getDoc(d.id);
    if (!current) return;
    // The same tab (and editors, and undo history) becomes the file document.
    patchDoc(d.id, { kind: "file", path: target, savedText: d.text, saveError: null });
    await ipc.draftDelete(d.id).catch(() => undefined);
    // The tab may have been edited during the dialog; make sure the file catches up.
    if (current.text !== d.text) schedule(d.id);
    void ipc.recentsAdd(target, "file").then(() => useFolder.getState().loadRecents());
    const folderRoot = useFolder.getState().folder;
    if (folderRoot && isInside(folderRoot, dirname(target))) void useFolder.getState().refreshTree();
  },

  move: (from, to) =>
    set((s) => {
      if (from === to || from < 0 || to < 0 || from >= s.docs.length || to >= s.docs.length) return s;
      const docs = [...s.docs];
      const [m] = docs.splice(from, 1);
      if (m) docs.splice(to, 0, m);
      return { docs };
    }),

  moveActive: (step) => {
    const { docs, activeId, move } = get();
    const at = docs.findIndex((d) => d.id === activeId);
    if (at >= 0) move(at, at + step);
  },

  pathRenamed: (from, to) =>
    set((s) => ({ docs: s.docs.map((d) => (d.path ? { ...d, path: remapPath(d.path, from, to) } : d)) })),

  pathRemoved: async (path) => {
    for (const d of get().docs) {
      if (!d.path || !isInside(path, d.path)) continue;
      clearTimer(d.id);
      flushEditors(d.id);
      const cur = getDoc(d.id) ?? d;
      // The file is gone; text that never reached it must not vanish with the tab: keep it as a draft.
      if (cur.text !== cur.savedText) {
        try {
          const draft = await ipc.draftCreate();
          await ipc.draftSave(draft.id, cur.text);
          useUi.getState().notify(`${basename(d.path)} was removed; its unsaved text was kept as a draft.`, "info", { keep: true });
        } catch (e) {
          useUi.getState().notify(`Could not keep the unsaved text of ${basename(d.path)}: ${errorMessage(e)}`, "error");
        }
      }
      forceHash.delete(d.id);
      set((s) => {
        const docs = s.docs.filter((x) => x.id !== d.id);
        return { docs, activeId: s.activeId === d.id ? (docs[docs.length - 1]?.id ?? null) : s.activeId };
      });
    }
  },

  reset: () => {
    for (const id of [...timers.keys()]) clearTimer(id);
    for (const t of conflictRetry.values()) clearTimeout(t);
    conflictRetry.clear();
    forceHash.clear();
    set({ docs: [], activeId: null });
  },
}));

export function activeDoc(): Doc | undefined {
  const { docs, activeId } = useDocuments.getState();
  return docs.find((d) => d.id === activeId);
}
