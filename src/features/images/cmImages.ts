/** CodeMirror (Source view): paste or drop an image -> saved beside the document, `![](link)` inserted. */
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { imageFilesOf, importFiles } from "./insert";

export function imagePasteDropExtension(docId: string): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const files = imageFilesOf(event.clipboardData, { requireNoText: true });
      if (files.length === 0) return false;
      event.preventDefault();
      void importFiles(docId, files).then((md) => {
        if (md) view.dispatch(view.state.replaceSelection(md));
      });
      return true;
    },
    drop(event, view) {
      const files = imageFilesOf(event.dataTransfer);
      if (files.length === 0) return false;
      event.preventDefault();
      const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
      void importFiles(docId, files).then((md) => {
        if (md) view.dispatch({ changes: { from: at, insert: md }, selection: { anchor: at + md.length } });
      });
      return true;
    },
  });
}
