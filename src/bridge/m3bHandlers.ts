/**
 * MCP tool handlers for find, folder search, outline and export (M3b). Registered in
 * `handlers.ts` by spreading `m3bHandlers`; the tool entries are in `src-tauri/src/mcp/registry.rs`.
 */
import { exportIpc, ipc, searchIpc, type ExportFormat } from "../lib/ipc";
import { basename, dirname, join } from "../lib/paths";
import { activeDoc, docTitle, useDocuments, type Doc } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { NO_CTX, type HandlerCtx } from "./handlers";
import { exportDoc, defaultOutputName } from "../features/export/run";
import { findAll, lineContext, normaliseFlags } from "../features/find/model";
import { buildTree, extractHeadings, type OutlineNode } from "../features/outline/headings";

type Args = Record<string, unknown>;

const str = (a: Args, k: string) => (typeof a[k] === "string" && a[k] !== "" ? (a[k] as string) : undefined);
const num = (a: Args, k: string) => (typeof a[k] === "number" ? (a[k] as number) : undefined);
const bool = (a: Args, k: string) => a[k] === true;

function resolve(p: string): string {
  if (p.startsWith("/")) return p;
  const folder = useFolder.getState().folder;
  if (!folder) throw new Error(`"${p}" is relative but no folder is open in AMark. Use an absolute path.`);
  return join(folder, p.replace(/^\.\//, ""));
}

function openDocFor(path: string | undefined): Doc | undefined {
  if (!path) {
    const d = activeDoc();
    if (!d) throw new Error("No document is open. Pass a path, or open one with open_document.");
    return d;
  }
  const docs = useDocuments.getState().docs;
  const byId = docs.find((d) => d.id === path);
  if (byId) return byId;
  const abs = resolve(path);
  return docs.find((d) => d.path === abs);
}

/** Text of an open document (its unsaved state), or of the file on disk when it is not open. */
async function textFor(path: string | undefined): Promise<{ text: string; ref: string }> {
  const d = openDocFor(path);
  if (d) return { text: d.text, ref: d.path ?? `draft:${d.id}` };
  const abs = resolve(path!);
  return { text: (await ipc.readFile(abs)).content, ref: abs };
}

function flagsOf(a: Args) {
  return normaliseFlags({ caseSensitive: bool(a, "case_sensitive"), wholeWord: bool(a, "whole_word"), regex: bool(a, "regex") });
}

const find_in_document = async (a: Args) => {
  const query = str(a, "query");
  if (!query) throw new Error("query is required.");
  const { text, ref } = await textFor(str(a, "path"));
  const max = Math.min(Math.max(1, num(a, "max_results") ?? 50), 500);
  const r = findAll(text, query, flagsOf(a), 5000);
  if (r.error) throw new Error(`Invalid regular expression: ${r.error}`);
  const lines = text.split("\n");
  const ctx = Math.min(Math.max(0, num(a, "context_lines") ?? 0), 5);
  return {
    document: ref,
    total: r.matches.length,
    ...(r.truncated ? { total_is_lower_bound: true } : {}),
    shown: Math.min(max, r.matches.length),
    matches: r.matches.slice(0, max).map((m) => ({
      line: m.line,
      column: m.col + 1,
      match: m.text,
      text: lineContext(text, m.from, m.to, 120),
      ...(ctx > 0 ? { context: lines.slice(Math.max(0, m.line - 1 - ctx), m.line + ctx).join("\n") } : {}),
    })),
  };
};

const search_files = async (a: Args) => {
  const query = str(a, "query");
  if (!query) throw new Error("query is required.");
  const root = str(a, "folder") ? resolve(str(a, "folder")!) : useFolder.getState().folder;
  if (!root) throw new Error("No folder is open in AMark. Pass folder (absolute path) or open one first.");
  const max = Math.min(Math.max(1, num(a, "max_results") ?? 50), 500);
  if (bool(a, "names_only")) {
    const hits = await searchIpc.names(root, query, max, true, true);
    return { folder: root, files: hits.map((h) => h.rel) };
  }
  const r = await searchIpc.text(root, query, flagsOf(a), str(a, "glob"), max, true);
  return {
    folder: root,
    total_matches: r.summary.matches,
    files_with_matches: r.summary.files,
    truncated: r.summary.truncated,
    results: r.files.map((f) => ({
      file: f.rel,
      path: f.path,
      count: f.count,
      lines: f.matches.map((m) => ({ line: m.line, text: m.text.trim() })),
    })),
  };
};

const get_outline = async (a: Args) => {
  const { text, ref } = await textFor(str(a, "path"));
  const depth = Math.min(Math.max(1, num(a, "max_depth") ?? 6), 6);
  const headings = extractHeadings(text);
  const flat: Array<{ level: number; text: string; line: number }> = [];
  const walk = (nodes: OutlineNode[]) =>
    nodes.forEach((n) => {
      flat.push({ level: n.heading.level, text: n.heading.text, line: n.heading.line });
      walk(n.children);
    });
  walk(buildTree(headings, depth));
  return { document: ref, headings: flat };
};

const export_document = async (a: Args, ctx: HandlerCtx = NO_CTX) => {
  const format = str(a, "format") as ExportFormat | undefined;
  if (format !== "docx" && format !== "pdf" && format !== "html") throw new Error("format must be docx, pdf or html.");
  const d = openDocFor(str(a, "path"));
  if (!d) throw new Error(`${str(a, "path")} is not open. Open it with open_document first.`);
  let output = str(a, "output");
  if (output) output = resolve(output);
  else if (d.path) output = join(dirname(d.path), defaultOutputName(d, format));
  else throw new Error(`${docTitle(d)} is an unsaved draft; pass output (absolute path of the file to write).`);
  ctx.throwIfCancelled();
  const status = await exportIpc.status();
  ctx.throwIfCancelled();
  if (!status.pandoc.path || (format === "pdf" && !status.typst.path)) {
    throw new Error(`Export needs ${!status.pandoc.path ? "pandoc" : "typst"}, which is not installed. ${status.install_hint}`);
  }
  const r = await exportDoc(d, { format, includeComments: a.include_comments !== false, includeTrackChanges: a.include_track_changes !== false }, output, () => ctx.throwIfCancelled());
  return { output: r.path, format: r.format, bytes: r.bytes, warnings: r.warnings.slice(0, 5), skipped_resources: r.skipped, name: basename(r.path) };
};

export const m3bHandlers: Record<string, (args: Args, ctx?: HandlerCtx) => Promise<unknown>> = {
  find_in_document,
  search_files,
  get_outline,
  export_document,
};
