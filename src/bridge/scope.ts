/**
 * Which files the agent's document tools may reach.
 *
 * **Reading**: AMark's own data (captured pages, the approval store, the database, logs, token
 * files, the browser panel's storage) is closed to every tool that takes a path or works on a
 * document: `assertOutsidePrivateData`, asked by the bridge before any handler runs. Captured pages
 * are read through the source tools, which ask the user per site; a document tool that reads any
 * path would walk round that. Which paths those are is decided in Rust (`private_data.rs`).
 *
 * **Writing**: which documents the in-app agent may change with its pre-approved tools.
 *
 * `edit_document`, `insert_text` and the other document tools run without an approval card: the
 * change is visible, undoable and shows up in review. That only holds for documents the user is
 * working with. The tools take any path, and a tab is saved to disk by itself, so without a scope
 * a prompt-injected agent could rewrite `~/.zshrc`, a git hook or Claude Code's own settings
 * without ever asking. The agent keeps its own `Edit` / `Write` tools for everything else: those
 * ask the user for each file.
 *
 * A document is in scope when
 *  - it is a draft, or a Markdown / plain text file (the kinds of files AMark is an editor for),
 *  - no folder on its path holds tool or agent configuration (`.git`, `.claude`, ...), and
 *  - it lies in the open folder, or the user opened the tab themselves.
 */
import { isRemoteUrl } from "../features/images/links";
import { ipc } from "../lib/ipc";
import { isInside, join } from "../lib/paths";
import { useFolder } from "../stores/folder";
import { activeDoc, docTitle, useDocuments, type Doc } from "../stores/documents";

/** Arguments of the agent's tools that name a file or folder. */
const PATH_ARGS = ["path", "folder", "source", "output", "from", "to"] as const;

/** The tools that do nothing with the active document when they are given no path. Every other one may. */
const NOT_ON_ACTIVE: ReadonlySet<string> = new Set(["get_ui_state", "set_panels", "focus", "list_files", "search_files", "open_document", "list_decisions", "cli_documents", "cli_open", "cli_prepare_transfer", "cli_transferred"]);

/** The argument that names the folder a tool works on, for those that fall back to the open one. */
const ON_FOLDER: Record<string, string> = { list_files: "path", search_files: "folder" };

/** Every file and folder a call of `tool` could read or write: what it names, and what it falls back to. */
export function pathsOfCall(tool: string, args: Record<string, unknown>): string[] {
  const folder = useFolder.getState().folder;
  const { docs } = useDocuments.getState();
  const out: string[] = [];
  const named = (key: string, value: unknown) => {
    if (typeof value !== "string" || value === "") return;
    if (key === "path") {
      const tab = docs.find((d) => d.id === value);
      if (tab) {
        if (tab.path) out.push(tab.path);
        return;
      }
      if (value.startsWith("draft:")) return;
    }
    if (key === "source" && isRemoteUrl(value)) return;
    if (value.startsWith("/") || /^file:/i.test(value)) out.push(value);
    // A relative path without an open folder reaches nothing: the handler says so.
    if (folder && !value.startsWith("/")) out.push(join(folder, value.replace(/^\.\//, "")));
  };
  for (const key of PATH_ARGS) named(key, args[key]);
  if (Array.isArray(args.targets)) for (const t of args.targets) named("path", (t as { path?: unknown } | null)?.path);
  if (!args.path && !NOT_ON_ACTIVE.has(tool)) {
    const d = activeDoc();
    if (d?.path) out.push(d.path);
    // The git tools take the open folder when no saved file is active.
    else if (folder && /git/.test(tool)) out.push(folder);
  }
  const on = ON_FOLDER[tool];
  if (on && !args[on] && folder) out.push(folder);
  return out;
}

/** Whether `path` is AMark's own data. When that cannot be asked, it counts as if it were. */
export async function isPrivate(path: string | null | undefined): Promise<boolean> {
  if (!path) return false;
  try {
    return (await ipc.privatePaths([path]))[0] !== false;
  } catch {
    return true;
  }
}

/** Throws when a call would read or write AMark's own data. Fails closed. */
export async function assertOutsidePrivateData(tool: string, args: Record<string, unknown>): Promise<void> {
  const paths = pathsOfCall(tool, args);
  if (!paths.length) return;
  const answers = await ipc.privatePaths(paths);
  const at = paths.findIndex((_, i) => answers[i] !== false);
  if (at < 0) return;
  throw new Error(
    `${tool} cannot use ${paths[at]}: it is inside AMark's own private data (captured pages, approval store, database, logs, access tokens) or a folder where Claude Code, Codex or Gemini CLI keeps its sign-in and settings, which agents never read or write through AMark's tools. ` +
      "Nothing was read or changed. Captured pages are read with list_sources and get_source, which ask the user for each site.",
  );
}

/** File types the document tools may change. */
export const AGENT_DOC_EXTENSIONS = ["md", "markdown", "mdown", "mkd", "mdx", "txt"] as const;

/** Folders whose files configure tools or agents: a text edit there changes what runs later. */
export const AGENT_CLOSED_FOLDERS = [".git", ".claude", ".codex", ".gemini", ".cursor", ".amark", ".vscode", ".github", ".ssh"] as const;

/**
 * A folder name as a disk that ignores letter case and Unicode form compares it: decomposed, case
 * folded, without the characters HFS+ skips. The same rule as `fsutil::folded_name` in src-tauri.
 */
export function foldedName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
    .toUpperCase()
    .toLowerCase()
    .normalize("NFD");
}

export type ScopeVerdict = { ok: true } | { ok: false; why: string };

/** Pure: `path` is the document's canonical path, `folder` the open folder (canonical) or null. */
export function agentWriteScope(doc: { kind: "file" | "draft"; path: string | null; openedBy?: "agent" }, folder: string | null): ScopeVerdict {
  if (doc.kind === "draft" || !doc.path) return { ok: true };
  const parts = doc.path.split("/").filter(Boolean);
  const name = parts[parts.length - 1] ?? "";
  const ext = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  if (!(AGENT_DOC_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, why: `it is not a Markdown or text document (${ext ? "." + ext : "no file extension"})` };
  }
  const closed = parts.slice(0, -1).find((p) => (AGENT_CLOSED_FOLDERS as readonly string[]).includes(foldedName(p)));
  if (closed) return { ok: false, why: `it is inside a ${closed} folder, which holds tool or agent configuration` };
  if (folder && isInside(folder, doc.path)) return { ok: true };
  if (doc.openedBy === "agent") {
    return { ok: false, why: folder ? "it is outside the folder open in AMark and the user did not open it themselves" : "no folder is open in AMark and the user did not open it themselves" };
  }
  return { ok: true };
}

function refusal(tool: string, what: string, why: string): Error {
  return new Error(
    `${tool} cannot change ${what}: ${why}. AMark's document tools only change Markdown and text documents in the open folder or in tabs the user opened. ` +
      "Nothing was changed. If the user asked for this change, use your own Edit or Write tool (it asks them for this file), or ask them to open the file in AMark.",
  );
}

/** Throws the message the agent gets when `doc` is outside what its document tools may change. */
export function assertAgentMayWrite(doc: Doc, tool: string): void {
  const v = agentWriteScope(doc, useFolder.getState().folder);
  if (!v.ok) throw refusal(tool, doc.path ?? docTitle(doc), v.why);
}

/** The tools that change a document's text (each of them also passes `gateWrite` once the document is open). */
export const AGENT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "edit_document",
  "insert_text",
  "insert_image",
  "restore_version",
  "add_comment",
  "reply_comment",
  "resolve_comment",
  "reject_change",
  "reject_all",
  "add_citation",
]);

/**
 * Before a writing tool opens a file that is not open yet: would the agent be allowed to change it?
 * If not, the file is not even opened (no stray tab, no entry in the recent files). `args.path` is
 * canonical by now; tab ids and `draft:` references are left to `gateWrite`.
 */
export function preflightAgentWrite(tool: string, args: Record<string, unknown>): void {
  const p = args.path;
  if (!AGENT_WRITE_TOOLS.has(tool) || typeof p !== "string" || !p.startsWith("/")) return;
  if (useDocuments.getState().docs.some((d) => d.path === p)) return;
  const v = agentWriteScope({ kind: "file", path: p, openedBy: "agent" }, useFolder.getState().folder);
  if (!v.ok) throw refusal(tool, p, v.why);
}
