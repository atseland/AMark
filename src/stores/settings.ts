import { create } from "zustand";
import { ipc, type Prefs } from "../lib/ipc";
import { useUi } from "./ui";

export const DEFAULT_PREFS: Required<Pick<Prefs, "theme" | "zoom" | "show_line_numbers_raw" | "default_view">> = {
  theme: "system",
  zoom: 1,
  show_line_numbers_raw: true,
  default_view: "formatted",
};

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2;
export const ZOOM_STEP = 0.1;

export function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));
}

interface SettingsState {
  prefs: Prefs & typeof DEFAULT_PREFS;
  loaded: boolean;
  load: () => Promise<void>;
  update: (patch: Partial<Prefs>) => Promise<void>;
}

export const useSettings = create<SettingsState>((set, get) => ({
  prefs: { ...DEFAULT_PREFS },
  loaded: false,
  load: async () => {
    try {
      const stored = await ipc.prefsGet();
      set({ prefs: { ...DEFAULT_PREFS, ...stored }, loaded: true });
    } catch (e) {
      console.error("prefs load failed", e);
      set({ loaded: true });
    }
  },
  update: async (patch) => {
    set({ prefs: { ...get().prefs, ...patch } });
    try {
      await ipc.prefsSet(patch);
    } catch {
      useUi.getState().notify("Could not save that setting", "error");
    }
  },
}));
