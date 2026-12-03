/**
 * Review > Agent Mode in the menu bar (security review L5). The menu's items act on the active
 * document, and which one that is can change while the menu is open (an agent can switch tabs). So:
 * the menu names the document on a line of its own, kept in step with the active tab; the document
 * is taken once, when the item is chosen, and everything after is about that one; and a change
 * that lets the agent do more is asked about first, with the file's name in the question.
 */
import { ask } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { activeDoc, docTitle, useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import type { AgentMode } from "./ipc";
import { MODES, modeInfo, setMode, usePolicy } from "./store";

const label = (mode: AgentMode) => MODES.find((m) => m.id === mode)!.label;
/** `MODES` runs from what lets the agent do most to what lets it do least. */
const reach = (mode: AgentMode) => MODES.length - MODES.findIndex((m) => m.id === mode);

/**
 * Does `to` let the agent do more than the file's mode now? A mode that has not been looked up yet
 * counts as the strictest: not knowing is no reason to skip the question.
 */
export function looser(from: AgentMode | undefined, to: AgentMode): boolean {
  return reach(to) > (from === undefined ? reach("comment") : reach(from));
}

/**
 * The document's name for the menu and its question: the file name, or, when another open document
 * has the same file name, as many folders before it as tell the two apart (round 2, 8).
 */
export function menuTitle(doc: Doc): string {
  const title = docTitle(doc);
  if (doc.kind !== "file" || !doc.path) return title;
  const parts = (p: string) => p.split("/").filter(Boolean);
  const mine = parts(doc.path);
  const twins = useDocuments
    .getState()
    .docs.filter((d) => d.id !== doc.id && d.kind === "file" && d.path && d.path !== doc.path && docTitle(d) === title)
    .map((d) => parts(d.path!));
  if (!twins.length) return title;
  for (let n = 2; n <= mine.length; n++) {
    const tail = mine.slice(-n).join("/");
    if (twins.every((t) => t.slice(-n).join("/") !== tail)) return tail;
  }
  return doc.path;
}

/** Asks before the agent gets more room in a file. Replaceable in tests. */
let confirmLooser = (title: string, from: AgentMode | undefined, to: AgentMode): Promise<boolean> =>
  ask(`Set the agent mode of ${title} to ${label(to)}${from ? ` (now ${label(from)})` : ""}?\n\n${MODES.find((m) => m.id === to)!.hint}`, {
    title: `Agent mode of ${title}`,
    kind: "warning",
    okLabel: `Set to ${label(to)}`,
    cancelLabel: "Cancel",
  });
export function setConfirmLooser(fn: typeof confirmLooser): void {
  confirmLooser = fn;
}

/** The menu's item: sets the mode of the document that is active now, and says which one it was. */
export async function setModeFromMenu(mode: AgentMode): Promise<void> {
  const doc = activeDoc();
  if (!doc) return useUi.getState().notify("Open a document to set its agent mode.");
  const title = menuTitle(doc);
  const from = doc.kind === "file" ? modeInfo(doc.path)?.mode : undefined;
  if (doc.kind === "file" && doc.path && looser(from, mode) && !(await confirmLooser(title, from, mode))) return;
  // By its id: the tab that is active by now may be another one.
  const info = await setMode(doc.id, mode);
  if (info) useUi.getState().notify(`Agent mode of ${title}: ${label(info.mode)}.`);
}

/** What the menu's line says about the active document. */
export function menuDocLine(): string {
  const doc = activeDoc();
  if (!doc) return "No document";
  if (doc.kind !== "file" || !doc.path) return `${docTitle(doc)} (a draft: save it first)`;
  const mode = modeInfo(doc.path)?.mode;
  const title = menuTitle(doc);
  return mode ? `${title}: ${label(mode)}` : title;
}

/** Keeps the menu's line equal to the active document. Returns the stop function. */
export function startAgentModeMenu(): () => void {
  let last: string | null = null;
  const push = () => {
    const now = menuDocLine();
    if (now === last) return;
    last = now;
    void ipc.setMenuLabel("agent_mode_doc", now).catch(() => undefined);
  };
  push();
  const stops = [useDocuments.subscribe(push), usePolicy.subscribe(push)];
  return () => stops.forEach((stop) => stop());
}
