import { create } from "zustand";
import { exportIpc, type ExportFormat, type ExportResult, type ExportStatus } from "../../lib/ipc";
import { dirname } from "../../lib/paths";
import { activeDoc } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { defaultOutputName, exportDoc } from "./run";

interface ExportState {
  open: boolean;
  docId: string | null;
  format: ExportFormat;
  includeComments: boolean;
  includeTrackChanges: boolean;
  tools: ExportStatus | null;
  busy: boolean;
  result: ExportResult | null;
  error: string | null;
  show: () => void;
  hide: () => void;
  set: (patch: Partial<Pick<ExportState, "format" | "includeComments" | "includeTrackChanges">>) => void;
  run: () => Promise<void>;
}

export const useExport = create<ExportState>((set, get) => ({
  open: false,
  docId: null,
  format: "docx",
  includeComments: true,
  includeTrackChanges: true,
  tools: null,
  busy: false,
  result: null,
  error: null,
  show: () => {
    const d = activeDoc();
    if (!d) {
      useUi.getState().notify("Open a document to export it.");
      return;
    }
    const p = useSettings.getState().prefs;
    set({
      open: true,
      docId: d.id,
      format: p.export_format ?? "docx",
      includeComments: p.export_with_comments ?? true,
      includeTrackChanges: p.export_with_trackchanges ?? true,
      busy: false,
      result: null,
      error: null,
    });
    void exportIpc
      .status()
      .then((tools) => set({ tools }))
      .catch(() => set({ tools: null }));
  },
  hide: () => set({ open: false }),
  set: (patch) => {
    set({ ...patch, result: null, error: null });
    const s = get();
    void useSettings.getState().update({
      export_format: s.format,
      export_with_comments: s.includeComments,
      export_with_trackchanges: s.includeTrackChanges,
    });
  },
  run: async () => {
    const s = get();
    const doc = activeDoc();
    if (!doc || s.busy) return;
    const defaultName = defaultOutputName(doc, s.format);
    const out = await exportIpc.pickPath(defaultName, doc.path ? dirname(doc.path) : null, s.format);
    if (!out) return;
    set({ busy: true, error: null, result: null });
    try {
      const result = await exportDoc(doc, s, out);
      set({ busy: false, result });
    } catch (e) {
      set({ busy: false, error: e instanceof Error ? e.message : String(e) });
    }
  },
}));
