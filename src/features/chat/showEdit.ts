/** "Show in document" on an edit row: the pending change in review, else the text itself. */
import { errorMessage } from "../../lib/ipc";
import { activeDoc, useDocuments, type Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { getEditor } from "../editor/formatCommands";
import type { Change } from "../review/changes";
import { revealChange } from "../review/reveal";
import { focusChange, recompute } from "../review/service";
import { getReview } from "../review/store";
import type { EditSummary } from "./toolText";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The pending change of the agent's that holds `after`, wherever it moved to. */
export function changeFor(changes: Change[], text: string, after: string): Change | undefined {
  const needle = after.trim();
  if (!needle) return undefined;
  const agents = changes.filter((c) => c.origin === "agent" || c.origin === "mixed");
  // The same words may stand elsewhere too: take the place where the agent's pending change is.
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const found = agents.find((c) => c.curFrom < at + needle.length && c.curTo > at);
    if (found) return found;
  }
  return undefined;
}

async function openTarget(path: string): Promise<Doc | undefined> {
  const docs = useDocuments.getState();
  let doc = path ? docs.docs.find((d) => d.id === path || d.path === path) : activeDoc();
  if (!doc && path) {
    const folder = useFolder.getState().folder;
    const abs = path.startsWith("/") ? path : folder ? `${folder}/${path.replace(/^\.\//, "")}` : null;
    if (!abs) return undefined;
    const id = await useDocuments.getState().openFile(abs);
    doc = useDocuments.getState().docs.find((d) => d.id === id);
  }
  if (!doc) return undefined;
  useDocuments.getState().activate(doc.id);
  for (let i = 0; i < 50; i++) {
    const cur = useDocuments.getState().docs.find((d) => d.id === doc.id);
    if (cur?.status === "ready" && getEditor(cur.id, cur.view)) return cur;
    await sleep(40);
  }
  return useDocuments.getState().docs.find((d) => d.id === doc.id);
}

export async function showInDocument(edit: EditSummary): Promise<void> {
  const notify = useUi.getState().notify;
  try {
    const doc = await openTarget(edit.path);
    if (!doc) return notify("That document could not be opened.", "error");
    // Its review state loads with it.
    for (let i = 0; i < 25 && !getReview(doc.id)?.loaded; i++) await sleep(40);
    recompute(doc.id);
    const change = changeFor(getReview(doc.id)?.changes ?? [], doc.text, edit.after);
    if (change) {
      focusChange(doc.id, change.id);
      revealChange(doc.id, change);
      return;
    }
    const needle = edit.after.trim();
    const at = needle ? doc.text.indexOf(needle) : -1;
    if (at < 0) return notify("That text is no longer in the document.");
    getEditor(doc.id, doc.view)?.revealLine(doc.text.slice(0, at).split("\n").length, needle.split("\n")[0]);
    notify("That edit is no longer waiting for review; the cursor is on its text.");
  } catch (e) {
    notify(`Could not show the edit: ${errorMessage(e)}`, "error");
  }
}
