import { errorMessage, exportIpc, type ExportFormat, type ExportResult } from "../../lib/ipc";
import { basename, dirname } from "../../lib/paths";
import { docTitle, useDocuments, type Doc } from "../../stores/documents";
import { flushEditors } from "../editor/formatCommands";
import { useFolder } from "../../stores/folder";
import { useImages } from "../images/store";
import { markdownForExport } from "./trackChanges";
import { stageDiagrams } from "./diagrams";

export const FORMATS: Array<{ id: ExportFormat; label: string; ext: string }> = [
  { id: "docx", label: "Word (.docx)", ext: "docx" },
  { id: "pdf", label: "PDF", ext: "pdf" },
  { id: "html", label: "HTML", ext: "html" },
];

export interface ExportOptions {
  format: ExportFormat;
  includeComments: boolean;
  includeTrackChanges: boolean;
}

export function defaultOutputName(doc: Doc, format: ExportFormat): string {
  const base = doc.kind === "file" && doc.path ? basename(doc.path).replace(/\.(md|markdown|txt)$/i, "") : docTitle(doc).replace(/[\\/:*?"<>|]+/g, "-");
  return `${base || "Untitled"}.${format}`;
}

/** Runs the export for `doc` into `output` (an absolute path). Throws an Error with a readable message. */
export async function exportDoc(doc: Doc, opts: ExportOptions, output: string, beforeRun?: () => void): Promise<ExportResult> {
  try {
    flushEditors(doc.id);
    const markdown = await markdownForExport(useDocuments.getState().docs.find((d) => d.id === doc.id) ?? doc, opts.includeTrackChanges);
    const staged = await stageDiagrams(markdown);
    beforeRun?.(); // an agent request that was cancelled while the markdown was prepared must not write the file
    const result = await exportIpc.run({
      markdown: staged.markdown,
      images: staged.images,
      format: opts.format,
      output,
      includeComments: opts.includeComments,
      includeTrackChanges: opts.includeTrackChanges,
      title: docTitle(doc),
      resourceDir: doc.path ? dirname(doc.path) : undefined,
      folder: useFolder.getState().folder ?? undefined,
      approvedHosts: useImages.getState().allowed[doc.id] ?? [],
      source: doc.path ?? undefined,
    });
    return staged.warnings.length ? { ...result, warnings: [...staged.warnings, ...result.warnings] } : result;
  } catch (e) {
    throw new Error(errorMessage(e), { cause: e });
  }
}
