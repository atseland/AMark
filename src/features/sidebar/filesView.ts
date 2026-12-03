/** The Files panel's switch (M9, board A13): all files, or the ones that wait for review. */
import { create } from "zustand";

export const useFilesView = create<{ view: "all" | "review"; setView: (view: "all" | "review") => void }>((set) => ({ view: "all", setView: (view) => set({ view }) }));
