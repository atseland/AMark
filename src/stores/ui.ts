import { create } from "zustand";

export interface Notice {
  id: number;
  kind: "info" | "error";
  message: string;
  /** Information the user must not miss (something did not go the whole way): it stays like an error. */
  keep?: boolean;
  /** How many times this message came in while it was showing. */
  count: number;
}

/** Most messages kept at once (the oldest information goes first). */
const MAX_NOTICES = 30;

/** How long a piece of information stays: long enough to read it, by its length. Errors stay. */
export function noticeDuration(message: string): number {
  return Math.min(20000, Math.max(4000, 2500 + message.length * 60));
}

export type SettingsSection = "general" | "editor" | "review" | "agent" | "tools" | "shortcuts" | "about";

interface UiState {
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  notices: Notice[];
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  shortcutsOpen: boolean;
  toggleShortcuts: () => void;
  closeShortcuts: () => void;
  /** An error stays until dismissed, and so does information marked `keep`; the same message again
   * counts up instead of stacking. */
  notify: (message: string, kind?: Notice["kind"], opts?: { keep?: boolean }) => void;
  dismiss: (id: number) => void;
  dismissAll: () => void;
  /** The pointer or the keyboard is on a notice: it does not go away under it. */
  hold: (id: number) => void;
  release: (id: number) => void;
}

let nextNotice = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const stop = (id: number) => {
  clearTimeout(timers.get(id));
  timers.delete(id);
};

export const useUi = create<UiState>((set, get) => ({
  settingsOpen: false,
  settingsSection: "general",
  notices: [],
  openSettings: (section) => set((s) => ({ settingsOpen: true, settingsSection: section ?? s.settingsSection })),
  closeSettings: () => set({ settingsOpen: false }),
  shortcutsOpen: false,
  toggleShortcuts: () => set((s) => ({ shortcutsOpen: !s.shortcutsOpen })),
  closeShortcuts: () => set({ shortcutsOpen: false }),
  notify: (message, kind = "info", opts) => {
    const same = get().notices.find((n) => n.kind === kind && n.message === message);
    const id = same?.id ?? nextNotice++;
    set((s) => {
      if (same) return { notices: s.notices.map((n) => (n.id === id ? { ...n, count: n.count + 1 } : n)) };
      const all: Notice[] = [...s.notices, { id, kind, message, count: 1, ...(opts?.keep ? { keep: true } : {}) }];
      while (all.length > MAX_NOTICES) {
        const oldest = all.findIndex((n) => n.kind === "info" && !n.keep);
        const [gone] = all.splice(oldest < 0 ? 0 : oldest, 1);
        if (gone) stop(gone.id);
      }
      return { notices: all };
    });
    get().release(id);
  },
  dismiss: (id) => {
    stop(id);
    set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
  },
  dismissAll: () => {
    for (const id of [...timers.keys()]) stop(id);
    set({ notices: [] });
  },
  hold: (id) => stop(id),
  release: (id) => {
    stop(id);
    const n = get().notices.find((x) => x.id === id);
    if (n?.kind === "info" && !n.keep) timers.set(id, setTimeout(() => get().dismiss(id), noticeDuration(n.message)));
  },
}));
