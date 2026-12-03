import { create } from "zustand";
import { errorMessage, ipc, type Draft, type Recent, type TreeNode } from "../lib/ipc";
import { basename } from "../lib/paths";
import { useSettings } from "./settings";
import { useUi } from "./ui";

interface FolderState {
  folder: string | null;
  tree: TreeNode | null;
  truncated: boolean;
  loading: boolean;
  recentFolders: Recent[];
  recentFiles: Recent[];
  drafts: Draft[];
  openFolder: (path: string) => Promise<void>;
  pickAndOpenFolder: () => Promise<void>;
  closeFolder: () => void;
  refreshTree: () => Promise<void>;
  loadRecents: () => Promise<void>;
}

/** The newest request to open (or close) a folder: an older listing that arrives later is dropped. */
let latestOpen = 0;

export const useFolder = create<FolderState>((set, get) => ({
  folder: null,
  tree: null,
  truncated: false,
  loading: false,
  recentFolders: [],
  recentFiles: [],
  drafts: [],

  openFolder: async (requested) => {
    const request = ++latestOpen;
    set({ loading: true });
    // Canonical, so paths in the tree and the documents opened from it share one spelling.
    const path = await ipc.canonicalPath(requested).catch(() => requested);
    try {
      const { prefs } = useSettings.getState();
      const res = await ipc.listDirTree(path, prefs.folder_show_ignored, prefs.folder_scan_max_nodes);
      if (request !== latestOpen) return;
      // Only now: a folder that cannot be listed must not take the one that is open with it.
      set({ folder: path, tree: res.root, truncated: res.truncated, loading: false });
      await ipc.recentsAdd(path, "folder");
      void get().loadRecents();
    } catch (e) {
      if (request !== latestOpen) return;
      set({ loading: false });
      const kept = get().folder;
      useUi.getState().notify(`Could not open folder ${basename(path)}: ${errorMessage(e)}${kept ? ` (${basename(kept)} stays open)` : ""}`, "error");
      void ipc.recentsRemove(path).then(() => get().loadRecents());
    }
  },

  pickAndOpenFolder: async () => {
    const path = await ipc.pickFolder();
    if (path) await get().openFolder(path);
  },

  closeFolder: () => {
    latestOpen++;
    set({ folder: null, tree: null, truncated: false, loading: false });
  },

  refreshTree: async () => {
    const { folder } = get();
    if (!folder) return;
    try {
      const { prefs } = useSettings.getState();
      const res = await ipc.listDirTree(folder, prefs.folder_show_ignored, prefs.folder_scan_max_nodes);
      // Another folder may have been opened while this one was listed.
      if (get().folder !== folder) return;
      set({ tree: res.root, truncated: res.truncated });
    } catch (e) {
      useUi.getState().notify(`Could not refresh folder: ${errorMessage(e)}`, "error");
    }
  },

  loadRecents: async () => {
    try {
      const [recentFolders, recentFiles, drafts] = await Promise.all([
        ipc.recentsList("folder", 8),
        ipc.recentsList("file", 8),
        ipc.draftList(),
      ]);
      set({ recentFolders, recentFiles, drafts: drafts.filter((d) => d.raw.trim() !== "") });
    } catch (e) {
      console.error("recents load failed", e);
    }
  },
}));
