/** "Ask agent" (board A25): the selection goes along with the next message, and the keyboard to the box. */
import { activeDoc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { leaveFocusMode } from "../writing/modes";
import { getEditor } from "../editor/formatCommands";
import { useComposer } from "./composerStore";

export function askAboutSelection(): void {
  const d = activeDoc();
  const editor = d && getEditor(d.id, d.view);
  if (!editor?.getSelection().text.trim()) return useUi.getState().notify("Select the text you want to ask about first.");
  useComposer.getState().attachSelection();
  // The box is in the agent line or the pane, neither of which focus mode shows.
  leaveFocusMode();
  useComposer.getState().focus();
}
