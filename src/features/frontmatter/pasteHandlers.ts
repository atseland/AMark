/** Editor hooks for front matter pasting. */
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { $prose, insert } from "@milkdown/kit/utils";
import { hasFrontMatter } from "./yaml";
import { resolveFrontMatterPaste } from "./paste";

export const frontMatterPastePlugin = $prose(
  (ctx) =>
    new Plugin({
      key: new PluginKey("amark-paste-front-matter"),
      props: {
        // A DOM event handler, not `handlePaste`: it runs before ProseMirror's own paste handling, which
        // Milkdown's clipboard plugin (earlier in the plugin list) would otherwise answer first.
        handleDOMEvents: {
          paste(_view, event) {
            const text = (event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "";
            if (!hasFrontMatter(text)) return false;
            event.preventDefault();
            void resolveFrontMatterPaste(text).then((t) => {
              if (t === null) return;
              insert(t ?? text)(ctx);
            });
            return true;
          },
        },
      },
    }),
);

export const frontMatterPasteExtension: Extension = EditorView.domEventHandlers({
  paste(event, view) {
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!hasFrontMatter(text)) return false;
    event.preventDefault();
    void resolveFrontMatterPaste(text).then((t) => {
      if (t === null) return;
      view.dispatch(view.state.replaceSelection(t ?? text));
    });
    return true;
  },
});
