/**
 * Handlers for the MCP tools that need UI state. Each receives the tool's arguments (already
 * validated against the registry schema in Rust) and returns a string (shown to the agent as is)
 * or a JSON value (shown pretty-printed). Throw an Error to report a tool error.
 *
 * To add a tool (M3: versions, comments, review...): add its entry in
 * `src-tauri/src/mcp/registry.rs` and a handler with the same name here.
 */
import { typewriterOn } from "../features/writing/modes";
import { errorMessage, ipc, type TreeNode, type ViewMode } from "../lib/ipc";
import { join } from "../lib/paths";
import { getEditor } from "../features/editor/formatCommands";
import { activeDoc, canonical, docTitle, FORMATTED_MAX_CHARS, isDirty, useDocuments, type Doc } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { hiddenForRoom, isWanted, PANEL_IDS, SIDE_VIEWS, useLayout, fitOf, type PanelId, type SideView } from "../stores/layout";
import { useSettings } from "../stores/settings";
import { m3bHandlers } from "./m3bHandlers";
import { reviewHandlers } from "./reviewHandlers";
import { gitHandlers } from "../features/git/handlers";
import { modeInfo, modeOf, refreshMode } from "../features/policy/store";
import { layoutChanged } from "../features/chat/cardGuard";
import { cliHandlers } from "./cliHandlers";
import { imageHandlers } from "./imageHandlers";
import { withOrigin } from "../features/review/origin";
import { newEditId, recordAgentReason } from "../features/review/reasons";
import type { Lane } from "../features/review/lanes";
import { citationHandlers } from "./citationHandlers";
import { gateWrite, proposeText } from "./policyGate";
import { isPrivate } from "./scope";
import { proposalHandlers } from "./proposalHandlers";
import { findHeadingLine, insertText, lineCount, replaceLines, replaceString, sliceDocument, type OpResult } from "./textOps";

export type Args = Record<string, unknown>;
/** Lets a handler notice that Rust gave up on the request (timeout, agent cancelled): check before committing a change. */
export interface HandlerCtx {
  cancelled: () => boolean;
  /** Throws when the request was cancelled. Call right before a mutation. */
  throwIfCancelled: () => void;
}
export const NO_CTX: HandlerCtx = { cancelled: () => false, throwIfCancelled: () => undefined };
export type Handler = (args: Args, ctx?: HandlerCtx) => Promise<unknown> | unknown;

/**
 * The panels as the agent sees them: whether the user (or the agent) wants each on screen, its width
 * while it is, and whether the window is too narrow to show it. Browser, chat and sources share the
 * one pane on the right; the margin is a lane when visible and a strip of markers otherwise.
 */
function panelReport() {
  const l = useLayout.getState();
  const fit = fitOf(l);
  return Object.fromEntries(
    PANEL_IDS.map((p: PanelId) => {
      const visible = isWanted(l, p);
      const width = !visible ? undefined : p === "sidebar" ? fit.sidebar : p === "margin" ? fit.margin : fit.pane;
      return [p, { visible, ...(width ? { width } : {}), ...(hiddenForRoom(l, p) ? { hidden_for_room: true } : {}) }];
    }),
  );
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function str(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v !== "" ? v : undefined;
}
function int(args: Args, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" ? v : undefined;
}

export function resolvePath(p: string): string {
  if (p.startsWith("/")) return p;
  const folder = useFolder.getState().folder;
  if (!folder) throw new Error(`"${p}" is relative but no folder is open in AMark. Use an absolute path.`);
  return join(folder, p.replace(/^\.\//, ""));
}

/**
 * Rewrites `args.path` to the canonical spelling (symlinks and `..` resolved) so every lookup by
 * path hits the document store's canonical keys. Tab ids and `draft:` references pass through.
 */
export async function canonicalizeArgs(args: Args): Promise<Args> {
  const p = args.path;
  if (typeof p !== "string" || p === "" || p.startsWith("draft:")) return args;
  if (useDocuments.getState().docs.some((d) => d.id === p)) return args;
  let abs: string;
  try {
    abs = resolvePath(p);
  } catch {
    return args; // the handler reports "relative path but no folder"
  }
  return { ...args, path: await canonical(abs) };
}

/** Finds an open document by path (absolute or relative to the folder), tab id, or the active tab. */
function openDoc(path: string | undefined): Doc {
  if (!path) {
    const d = activeDoc();
    if (!d) throw new Error("No document is open. Pass a path, or open one with open_document.");
    return d;
  }
  const docs = useDocuments.getState().docs;
  const byId = docs.find((d) => d.id === path);
  if (byId) return byId;
  const abs = resolvePath(path);
  const d = docs.find((x) => x.path === abs);
  if (!d) throw new Error(`${abs} is not open. Open it with open_document first.`);
  return d;
}

export async function ensureDoc(path: string | undefined): Promise<Doc> {
  if (!path) return openDoc(undefined);
  const byId = useDocuments.getState().docs.find((d) => d.id === path);
  if (byId) return waitReady(byId);
  const abs = resolvePath(path);
  const id = await useDocuments.getState().openFile(abs, { activate: false, by: "agent" });
  if (!id) throw new Error(`Could not open ${abs}.`);
  return waitReady(useDocuments.getState().docs.find((d) => d.id === id)!);
}

async function waitReady(d: Doc): Promise<Doc> {
  for (let i = 0; i < 50; i++) {
    const cur = useDocuments.getState().docs.find((x) => x.id === d.id);
    if (cur && cur.status === "ready") return cur;
    await sleep(40);
  }
  throw new Error(`${docTitle(d)} did not finish loading.`);
}

function docRef(d: Doc): string {
  return d.path ?? `draft:${d.id}`;
}

function currentSelection(d: Doc | undefined) {
  if (!d) return null;
  const h = getEditor(d.id, d.view);
  if (!h) return null;
  const s = h.getSelection();
  return { ...s, text: s.text.length > 2000 ? s.text.slice(0, 2000) + "…" : s.text };
}

/** Applies new text through the visible editor (undoable); falls back to the store. */
export async function applyDocText(d: Doc, text: string, lane: Lane): Promise<void> {
  const { activeId, setText } = useDocuments.getState();
  const handle = getEditor(d.id, d.view);
  // Agent edits are their own origin in review (shown like in-app edits, labelled "agent"); every
  // edit gets its own lane `a:<id>` (see `editNote`), which keys its reason when it has one.
  withOrigin(lane, () => {
    if (handle && activeId === d.id) handle.applyText(text);
    else setText(d.id, text);
  });
  // The editor reports through its onChange; make sure the store caught up.
  for (let i = 0; i < 10; i++) {
    const cur = useDocuments.getState().docs.find((x) => x.id === d.id);
    if (cur && cur.text !== d.text) return;
    await sleep(30);
  }
  const cur = useDocuments.getState().docs.find((x) => x.id === d.id);
  if (cur && cur.text === d.text && text !== d.text) setText(d.id, text);
}

function result(r: OpResult): string {
  if (!r.ok) throw new Error(r.error);
  return r.text;
}

// ---- workspace ----

const get_ui_state: Handler = async () => {
  // A tab on a file of AMark's own data (only the user can have opened it) shows no selected text.
  const hidden = await isPrivate(activeDoc()?.path);
  const layout = useLayout.getState();
  const { docs, activeId } = useDocuments.getState();
  const active = docs.find((d) => d.id === activeId);
  return {
    folder: useFolder.getState().folder,
    panels: panelReport(),
    sidebar_tab: layout.sidebarTab,
    // Focus mode hides every panel but the document; the user sees only a title line and the text.
    focus_mode: layout.focus,
    typewriter_mode: typewriterOn(),
    tabs: docs.map((d) => ({
      id: d.id,
      path: d.path,
      title: docTitle(d),
      kind: d.kind,
      view: d.view,
      unsaved: isDirty(d),
      active: d.id === activeId,
      mode: d.kind === "file" ? modeOf(d.path) : "direct",
    })),
    active_document: active
      ? { id: active.id, path: active.path, title: docTitle(active), view: active.view, lines: lineCount(active.text), mode: active.kind === "file" ? modeOf(active.path) : "direct", selection: hidden ? null : currentSelection(active) }
      : null,
    note: `Drafts have no path: pass their tab id as \`path\` to the document tools. \`mode\` is the agent edit policy of the file (direct, audit, propose, comment).${layout.focus ? " Focus mode is on: the user sees only the document and a title line; showing a panel ends focus mode, so do it only when asked." : ""}`,
  };
};

const set_panels: Handler = async (args, ctx = NO_CTX) => {
  ctx.throwIfCancelled();
  // What this changes on screen makes a waiting request card hold its answers for a moment (the fit
  // also does so by itself, `chat/cardGuard.ts`). A call that changes nothing visible does not: repeated
  // no-op calls must not keep a still card unanswerable.
  // The side panel's tab counts only while the side panel is on screen: switching the tab of a
  // hidden panel changes nothing the user sees (final re-check, 4).
  const shown = () => {
    const s = useLayout.getState();
    const fit = fitOf(s);
    return JSON.stringify([fit, fit.sidebar > 0 ? s.sidebarTab : null]);
  };
  const before = shown();
  const layout = useLayout.getState();
  const tab = str(args, "sidebar_tab");
  if (tab && SIDE_VIEWS.includes(tab as SideView)) layout.setSidebarTab(tab as SideView);
  // The pane first: opening it closes the tree and the lane, which the same call may ask back.
  const order: PanelId[] = ["browser", "chat", "sources", "sidebar", "margin"];
  for (const p of order) {
    const cfg = args[p] as { visible?: boolean; width?: number } | undefined;
    if (!cfg) continue;
    if (typeof cfg.width === "number") layout.setWidth(p, cfg.width);
    if (typeof cfg.visible === "boolean") layout.setVisible(p, cfg.visible);
  }
  if (shown() !== before) layoutChanged();
  await sleep(50);
  return { panels: panelReport(), sidebar_tab: useLayout.getState().sidebarTab };
};

function renderTree(node: TreeNode, depth: number, maxDepth: number, mdOnly: boolean, out: string[], indent = ""): boolean {
  const isMd = /\.(md|markdown)$/i.test(node.name);
  if (!node.is_dir) {
    if (mdOnly && !isMd) return false;
    out.push(`${indent}${node.name}`);
    return true;
  }
  const lines: string[] = [];
  let any = false;
  if (depth < maxDepth) {
    for (const c of node.children ?? []) any = renderTree(c, depth + 1, maxDepth, mdOnly, lines, indent + "  ") || any;
  } else if ((node.children ?? []).length > 0) {
    lines.push(`${indent}  …`);
    any = true;
  }
  if (mdOnly && !any && depth > 0) return false;
  out.push(`${indent}${node.name}/`);
  out.push(...lines);
  return true;
}

const list_files: Handler = async (args) => {
  const root = str(args, "path") ? resolvePath(str(args, "path")!) : useFolder.getState().folder;
  if (!root) throw new Error("No folder is open in AMark and no path was given.");
  const { prefs } = useSettings.getState();
  const res = await ipc.listDirTree(root, prefs.folder_show_ignored, prefs.folder_scan_max_nodes, true);
  const maxDepth = Math.min(Math.max(int(args, "max_depth") ?? 3, 1), 8);
  const out: string[] = [];
  renderTree({ ...res.root, name: root }, 0, maxDepth, args.markdown_only === true, out);
  if (res.truncated) out.push("(listing truncated: too many files)");
  return out.join("\n");
};

async function revealIn(d: Doc, line: number | undefined, heading: string | undefined) {
  let at = line;
  if (at === undefined && heading) {
    at = findHeadingLine(d.text, heading) ?? undefined;
    if (at === undefined) throw new Error(`Heading "${heading}" not found in ${docTitle(d)} (the document is open anyway).`);
  }
  if (at === undefined) return;
  const needle = d.text.split("\n")[at - 1]?.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/\s+#*\s*$/, "");
  // The editor for this view may still be mounting.
  for (let i = 0; i < 40; i++) {
    const h = getEditor(d.id, useDocuments.getState().docs.find((x) => x.id === d.id)?.view ?? d.view);
    if (h) {
      h.revealLine(at, needle);
      return;
    }
    await sleep(50);
  }
}

const open_document: Handler = async (args, ctx = NO_CTX) => {
  const abs = resolvePath(str(args, "path")!);
  const kind = await ipc.pathKind(abs);
  ctx.throwIfCancelled();
  if (kind === "missing") throw new Error(`${abs} does not exist.`);
  if (kind === "dir") throw new Error(`${abs} is a folder. Use list_files to see its contents.`);
  const view = str(args, "view") as ViewMode | undefined;
  const id = await useDocuments.getState().openFile(abs, { activate: true, view, by: "agent" });
  if (!id) throw new Error(`Could not open ${abs}.`);
  const d = await waitReady(useDocuments.getState().docs.find((x) => x.id === id)!);
  if (view) useDocuments.getState().setView(id, view);
  await revealIn(d, int(args, "line"), str(args, "heading"));
  return `Opened ${docRef(d)} (${lineCount(d.text)} lines, ${useDocuments.getState().docs.find((x) => x.id === id)?.view} view).`;
};

const close_tab: Handler = async (args, ctx = NO_CTX) => {
  const d = openDoc(str(args, "path"));
  ctx.throwIfCancelled();
  await useDocuments.getState().close(d.id);
  const still = useDocuments.getState().docs.some((x) => x.id === d.id);
  if (still) throw new Error(`${docTitle(d)} could not be closed (saving failed); it stays open.`);
  return `Closed ${docRef(d)}.`;
};

const focus: Handler = async (args) => {
  const target = str(args, "target");
  const layout = useLayout.getState();
  if (target === "editor") {
    const d = activeDoc();
    if (!d) throw new Error("No document is open.");
    getEditor(d.id, d.view)?.focus();
  } else if (target === "chat") {
    layout.setVisible("chat", true);
    await sleep(80);
    window.dispatchEvent(new CustomEvent("amark:focus-chat"));
  } else if (target === "browser") {
    layout.setVisible("browser", true);
    window.dispatchEvent(new CustomEvent("amark:focus-browser"));
  } else throw new Error("target must be editor, browser or chat.");
  return `Focus moved to ${target}.`;
};

// ---- documents ----

const read_document: Handler = async (args) => {
  const path = str(args, "path");
  let text: string;
  let ref: string;
  let mode = "direct";
  const docs = useDocuments.getState().docs;
  const open = path ? docs.find((d) => d.id === path || d.path === resolvePath(path)) : activeDoc();
  if (open) {
    text = open.text;
    ref = docRef(open);
    if (open.kind === "file" && open.path) mode = modeInfo(open.path)?.mode ?? (await refreshMode(open.path, open.text))?.mode ?? "direct";
  } else if (path) {
    const abs = resolvePath(path);
    try {
      text = (await ipc.readFile(abs)).content;
    } catch (e) {
      throw new Error(`Cannot read ${abs}: ${errorMessage(e)}`, { cause: e });
    }
    ref = `${abs} (not open, read from disk)`;
    mode = (await refreshMode(abs, text))?.mode ?? "direct";
  } else throw new Error("No document is open. Pass a path.");
  const s = sliceDocument(text, { lineNumbers: args.line_numbers === true, startLine: int(args, "start_line"), endLine: int(args, "end_line") });
  const range = s.from === 1 && s.to === s.total ? `${s.total} lines` : `lines ${s.from}-${s.to} of ${s.total}`;
  return `${ref} — ${range} — mode: ${mode}\n---\n${s.body}`;
};

const get_selection: Handler = () => {
  const d = activeDoc();
  if (!d) throw new Error("No document is open.");
  const h = getEditor(d.id, d.view);
  if (!h) throw new Error("The editor is not ready yet.");
  const s = h.getSelection();
  return { document: docRef(d), view: d.view, empty: s.text === "", ...s };
};

/**
 * An agent edit's own id (its lane is `a:<id>`), and what is kept about it for a saved file: its
 * reason, and the turn of AMark's own chat that made it (`_turn`, set by the MCP server). Every edit
 * gets an id, with a reason or without: two edits are never one writer (round 3, item 5), so the
 * halves of a footnote that two calls wrote are never taken as one edit's.
 */
export function editNote(d: Doc, args: Args): { id: string; store: () => Promise<void> } {
  const path = d.path;
  const reason = str(args, "reason")?.trim() ?? "";
  const turn = str(args, "_turn");
  const id = newEditId();
  return { id, store: async () => (path && (reason || turn) ? recordAgentReason(path, id, reason, turn) : undefined) };
}

const edit_document: Handler = async (args, ctx = NO_CTX) => {
  const d = await ensureDoc(str(args, "path"));
  const gate = await gateWrite(d, "edit_document");
  const hasString = typeof args.old_string === "string";
  const hasRange = typeof args.start_line === "number" || typeof args.end_line === "number";
  if (hasString === hasRange) throw new Error("Give either old_string + new_string, or start_line + end_line + new_text (not both, not neither).");
  let next: string;
  let summary: string;
  if (hasString) {
    if (typeof args.new_string !== "string") throw new Error("new_string is required with old_string (use an empty string to delete).");
    const r = replaceString(d.text, args.old_string as string, args.new_string, args.replace_all === true);
    next = result(r);
    summary = `Replaced ${r.ok ? r.count : 0} occurrence(s)`;
  } else {
    const start = int(args, "start_line");
    const end = int(args, "end_line");
    if (start === undefined || end === undefined || typeof args.new_text !== "string") throw new Error("A line-range edit needs start_line, end_line and new_text.");
    next = result(replaceLines(d.text, start, end, args.new_text));
    summary = `Replaced lines ${start}-${end}`;
  }
  ctx.throwIfCancelled(); // the request may have timed out while the document was opening
  if (gate === "propose") {
    if (d.kind !== "file" || !d.path) throw new Error("Only saved files can be in propose mode.");
    return proposeText(d as Doc & { path: string }, next, str(args, "reason"), { turn: str(args, "_turn") });
  }
  const noted = editNote(d, args);
  await applyDocText(d, next, `a:${noted.id}`);
  await noted.store();
  const after = useDocuments.getState().docs.find((x) => x.id === d.id)!;
  return `${summary} in ${docRef(d)}. The document now has ${lineCount(after.text)} lines.`;
};

export const insert_text: Handler = async (args, ctx = NO_CTX) => {
  const position = (str(args, "position") ?? "end") as "end" | "start" | "cursor" | "after_line";
  const text = args.text as string;
  const path = str(args, "path");
  const d = await ensureDoc(path);
  ctx.throwIfCancelled();
  const gate = await gateWrite(d, "insert_text");
  if (gate === "propose") {
    if (position === "cursor") throw new Error("This file is in propose mode: 'cursor' cannot be used, give position end, start or after_line.");
    if (d.kind !== "file" || !d.path) throw new Error("Only saved files can be in propose mode.");
    return proposeText(d as Doc & { path: string }, result(insertText(d.text, text, position, int(args, "line"))), str(args, "reason"), { turn: str(args, "_turn") });
  }
  if (position === "cursor") {
    const h = getEditor(d.id, d.view);
    if (!h || useDocuments.getState().activeId !== d.id) throw new Error("'cursor' needs the target document to be the active tab. Use open_document first, or another position.");
    const noted = editNote(d, args);
    // Typing not yet reported is the user's; the insertion is the agent's and reported at once.
    h.flush();
    withOrigin(`a:${noted.id}`, () => h.insertAtCursor(text));
    await sleep(60);
    await noted.store();
    return `Inserted at the cursor in ${docRef(d)}.`;
  }
  const next = result(insertText(d.text, text, position, int(args, "line")));
  const noted = editNote(d, args);
  await applyDocText(d, next, `a:${noted.id}`);
  await noted.store();
  return `Inserted text (${position}) in ${docRef(d)}. The document now has ${lineCount(useDocuments.getState().docs.find((x) => x.id === d.id)!.text)} lines.`;
};

const set_view_mode: Handler = (args) => {
  const d = openDoc(str(args, "path"));
  const mode = str(args, "mode");
  const docs = useDocuments.getState();
  if (mode === "toggle") docs.toggleView(d.id);
  else if (mode === "formatted" || mode === "source") docs.setView(d.id, mode);
  else throw new Error("mode must be formatted, source or toggle.");
  if (mode === "formatted" && useDocuments.getState().docs.find((x) => x.id === d.id)?.view !== "formatted") throw new Error(`${docRef(d)} is too large for the Formatted view (over ${FORMATTED_MAX_CHARS / 1024} KB of text); it stays in the Source view.`);
  return `${docRef(d)} is now in ${useDocuments.getState().docs.find((x) => x.id === d.id)?.view} view.`;
};

export const handlers: Record<string, Handler> = {
  get_ui_state,
  set_panels,
  list_files,
  open_document,
  close_tab,
  focus,
  read_document,
  get_selection,
  edit_document,
  insert_text,
  set_view_mode,
  ...m3bHandlers,
  ...reviewHandlers,
  ...gitHandlers,
  ...cliHandlers,
  ...imageHandlers,
  ...proposalHandlers,
  ...citationHandlers,
};
