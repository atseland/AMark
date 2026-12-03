/** Where offsets of a document's text are on screen, in whichever view is shown. */
import { useDocuments } from "../../stores/documents";
import { getCommentBackend } from "../comments/store";
import type { Comment } from "../comments/markers";
import { getEditor } from "../editor/formatCommands";
import { formattedAnchors } from "../review/formattedPlugin";

export function anchorsOf(docId: string, positions: readonly number[]): Array<number | null> {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  const none = positions.map(() => null);
  if (!d) return none;
  if (d.view === "source") {
    const b = getCommentBackend(docId, "source");
    return b ? positions.map((p) => b.anchorTop({ anchorFrom: p } as Comment)) : none;
  }
  const view = getEditor(docId, "formatted")?.pmView?.();
  return view ? formattedAnchors(view, d.text, positions) : none;
}

export const anchorOf = (docId: string, pos: number): number | null => anchorsOf(docId, [pos])[0] ?? null;
