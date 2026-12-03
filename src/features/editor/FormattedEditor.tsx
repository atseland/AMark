import { useEffect, useRef, useState } from "react";
import { Crepe } from "@milkdown/crepe";
import { editorViewCtx, remarkStringifyOptionsCtx, serializerCtx } from "@milkdown/kit/core";
import { redoCommand, undoCommand } from "@milkdown/kit/plugin/history";
import {
  createCodeBlockCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from "@milkdown/kit/preset/commonmark";
import { toggleStrikethroughCommand } from "@milkdown/kit/preset/gfm";
import { TextSelection } from "@milkdown/kit/prose/state";
import { closeHistory } from "@milkdown/kit/prose/history";
import { callCommand, insert } from "@milkdown/kit/utils";
import { replaceChanged } from "./replaceChanged";
import { registerEditor, type EditorHandle, type FormatCommand } from "./formatCommands";
import { configureMarkdown } from "./markdownOptions";
import { FormattedSync } from "./formattedSync";
import { codeBlockTheme } from "./highlight";
import { pmCollapseToHead } from "./insertAtHead";
import { historyTag } from "./historyTag";
import { withOrigin } from "../review/origin";
import { findPlugin, makePmFindAdapter } from "../find/pmFind";
import { codeBlockConfig } from "@milkdown/kit/component/code-block";
import { configureImageUpload } from "../images/pmImages";
import { allowHostButtons } from "../images/pmAllowHost";
import { makeImageProxy } from "../images/proxy";
import { uploadImage } from "../images/insert";
import { useImages } from "../images/store";
import { currentTheme, previewHtml, renderMermaid } from "../diagrams/mermaid";
import { useResolvedTheme } from "../diagrams/useTheme";
import { inlineMathSwitch } from "../math/inlineMath";
import { writingModes } from "../writing/pmWriting";
import { frontMatterPastePlugin } from "../frontmatter/pasteHandlers";
import { makePmOutlineNav } from "../outline/pmOutline";
import "../find/find.css";
import { htmlCommentStyle } from "./htmlComments";
import { citationMarks } from "../sources/formattedMarks";
import { installFormattedLinkClicks } from "../links/clicks";
import { followLink } from "../links/follow";
import { pmCaretAtPoint } from "./dropPoint";
import { protectMarkers, unprotectMarkers } from "../comments/protect";
import { chain, installFormattedReview, registerFormattedReview } from "../review/install";
import { formattedLinkAt, formattedLinkTr } from "../links/formattedLink";
import { installSelectionMenuKeys, selectionToolbarConfig } from "./selectionToolbar";
import { installFollowKey } from "../links/keyFollow";

/** A character no document holds (private use): marks the cursor while the Markdown is worked out. */
const CURSOR = "\uE0C1";

interface Props {
  docId: string;
  value: string;
  visible: boolean;
  onChange: (markdown: string) => void;
}

export function FormattedEditor({ docId, value, visible, onChange }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const crepeRef = useRef<Crepe | null>(null);
  /** Tracks the text the editor and the document agreed on, and merges edits into it minimally (fidelity.ts). */
  const sync = useRef(new FormattedSync());
  const latest = useRef({ value, visible, onChange });
  /** An Undo / Redo step is being reported: what it puts back is not proven yours (round 3, item 8). */
  const historyPending = useRef(false);
  const report = (text: string) => {
    if (!historyPending.current) return latest.current.onChange(text);
    historyPending.current = false;
    withOrigin("unknown", () => latest.current.onChange(text));
  };
  const [ready, setReady] = useState(false);
  // Rebuild the editor when remote images were allowed (their views resolve a link once) or, for documents that hold
  // Mermaid diagrams, when the light / dark theme changes (diagrams are drawn in the theme's colours).
  const imagesEpoch = useImages((s) => s.epoch[docId] ?? 0);
  const theme = useResolvedTheme();
  const [themeEpoch, setThemeEpoch] = useState(0);
  const lastTheme = useRef(theme);

  useEffect(() => {
    latest.current = { value, visible, onChange };
  });

  useEffect(() => {
    if (lastTheme.current === theme) return;
    lastTheme.current = theme;
    if (/mermaid/i.test(latest.current.value)) setThemeEpoch((n) => n + 1);
  }, [theme]);

  useEffect(() => {
    const root = host.current;
    if (!root) return;
    let disposed = false;
    let unregister: (() => void) | undefined;
    const crepe = new Crepe({
      root,
      defaultValue: protectMarkers(sync.current.load(latest.current.value)),
      featureConfigs: {
        [Crepe.Feature.ImageBlock]: { proxyDomURL: makeImageProxy(docId), onUpload: (file: File) => uploadImage(docId, file) },
        [Crepe.Feature.Latex]: { katexOptions: { throwOnError: false } },
        [Crepe.Feature.CodeMirror]: { theme: codeBlockTheme },
        [Crepe.Feature.Toolbar]: selectionToolbarConfig(docId),
      },
    });
    crepe.editor.config((ctx) => {
      configureMarkdown(ctx);
      configureImageUpload(ctx, docId);
      sync.current.attach(ctx.get(remarkStringifyOptionsCtx) as Record<string, unknown>);
    });
    crepe.editor.config((ctx) => {
      // Mermaid fences get a drawing instead of a code preview (maths is Crepe's own LaTeX block); the
      // preview replaces the source until it is clicked, and goes back when the caret leaves the block
      // (index.css keeps a focused block's source visible, so a block that is being typed never vanishes).
      ctx.update(codeBlockConfig.key, (prev) => ({
        ...prev,
        previewOnlyByDefault: true,
        renderPreview: (language, content, applyPreview) => {
          if (language.toLowerCase() !== "mermaid") return prev.renderPreview(language, content, applyPreview);
          if (content.trim() === "") return null;
          void renderMermaid(content, currentTheme()).then((r) => applyPreview(previewHtml(r)));
          return undefined;
        },
      }));
    });
    crepe.editor
      .use(findPlugin)
      .use(inlineMathSwitch)
      .use(frontMatterPastePlugin)
      .use(writingModes)
      .use(htmlCommentStyle)
      .use(citationMarks(docId))
      .use(allowHostButtons(docId))
      .use(
        historyTag(() => {
          sync.current.noteHistoryStep();
          historyPending.current = true;
        }),
      );
    installFormattedReview(crepe.editor, docId);
    crepe.on((l) =>
      l.markdownUpdated((_ctx, md) => {
        const text = sync.current.emit(unprotectMarkers(md));
        if (text !== null) report(text);
        else historyPending.current = false;
      }),
    );
    // Creation and destruction are serialised: a tab closed before creation finished must not tear the
    // editor down mid-creation (Milkdown's plugins read their config context while they render, and
    // that context is gone once `destroy` ran: "placeholderConfigCtx" errors).
    const created = crepe.create();
    const destroyAfterCreate = () => {
      void created
        .catch(() => undefined)
        .then(() => crepe.destroy())
        .catch(() => undefined);
    };
    void created.then(() => {
      if (disposed) return; // destroyAfterCreate (queued by the cleanup) handles it
      crepeRef.current = crepe;
      sync.current.markLoaded(unprotectMarkers(crepe.getMarkdown()));
      const run = (key: Parameters<typeof callCommand>[0], payload?: unknown) =>
        crepe.editor.action(callCommand(key as never, payload as never));
      const getView = () => crepe.editor.action((ctx) => ctx.get(editorViewCtx));
      const handle: EditorHandle = {
        flush: () => {
          // ProseMirror reads typing back from the DOM through a MutationObserver (asynchronous):
          // apply what it has queued, then read the editor's state (its own listener is debounced).
          (getView() as unknown as { domObserver?: { flush?: () => void } }).domObserver?.flush?.();
          const text = sync.current.emit(unprotectMarkers(crepe.getMarkdown()));
          if (text !== null) report(text);
          else historyPending.current = false;
        },
        pmView: getView,
        cursorOffset: () => {
          const view = getView();
          const marked = view.state.tr.insertText(CURSOR, view.state.selection.to).doc;
          const serialize = crepe.editor.action((ctx) => ctx.get(serializerCtx));
          const text = sync.current.preview(unprotectMarkers(serialize(marked)));
          const at = text?.indexOf(CURSOR) ?? -1;
          // Only when taking the mark out gives the document back is the place the one meant.
          return text && at >= 0 && text.slice(0, at) + text.slice(at + 1) === sync.current.text ? at : null;
        },
        placeCaretAt: (x, y) => pmCaretAtPoint(getView(), { x, y }),
        find: makePmFindAdapter(getView),
        outline: makePmOutlineNav(getView),
        exec: (cmd: FormatCommand) => {
          switch (cmd.type) {
            case "bold":
              return run(toggleStrongCommand.key);
            case "italic":
              return run(toggleEmphasisCommand.key);
            case "code":
              return run(toggleInlineCodeCommand.key);
            case "strike":
              return run(toggleStrikethroughCommand.key);
            case "heading":
              return cmd.level === 0 ? run(turnIntoTextCommand.key) : run(wrapInHeadingCommand.key, cmd.level);
            case "bullet":
              return run(wrapInBulletListCommand.key);
            case "ordered":
              return run(wrapInOrderedListCommand.key);
            case "quote":
              return run(wrapInBlockquoteCommand.key);
            case "codeblock":
              return run(createCodeBlockCommand.key);
          }
        },
        linkAtSelection: () => formattedLinkAt(getView().state),
        setLink: (target, value) => {
          const view = getView();
          const tr = formattedLinkTr(view.state, target, value);
          if (!tr) return false;
          view.dispatch(tr);
          view.focus();
          return true;
        },
        focus: () => crepe.editor.action((ctx) => ctx.get(editorViewCtx).focus()),
        undo: () => run(undoCommand.key),
        redo: () => run(redoCommand.key),
        applyText: (text) => {
          // Its own undo step (an accepted proposal, an agent edit, a merge): never grouped with
          // the typing just before or after it.
          const close = () =>
            crepe.editor.action((ctx) => {
              const v = ctx.get(editorViewCtx);
              v.dispatch(closeHistory(v.state.tr));
            });
          close();
          crepe.editor.action(replaceChanged(protectMarkers(sync.current.load(text))));
          close();
          sync.current.markLoaded(unprotectMarkers(crepe.getMarkdown()));
          // Report right away (the editor's own listener is debounced).
          latest.current.onChange(text);
        },
        getSelection: () =>
          crepe.editor.action((ctx) => {
            const { state } = ctx.get(editorViewCtx);
            const { from, to } = state.selection;
            return { text: state.doc.textBetween(from, to, "\n") };
          }),
        insertAtCursor: (md) => {
          crepe.editor.action((ctx) => {
            // Collapse the selection to its head first: `insert` would replace it.
            const view = ctx.get(editorViewCtx);
            const collapse = pmCollapseToHead(view.state);
            if (collapse) view.dispatch(collapse);
            insert(md)(ctx);
          });
          // Report right away, under the writer the caller set (round 7, Astra: the editor's own
          // listener is debounced, and by then an agent's insertion would be reported as typing).
          const text = sync.current.emit(unprotectMarkers(crepe.getMarkdown()));
          if (text !== null) report(text);
        },
        revealLine: (_line, needle) =>
          crepe.editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            if (!needle) return;
            let target = -1;
            view.state.doc.descendants((node, pos) => {
              if (target >= 0) return false;
              if (node.isTextblock && node.textContent.trim() === needle.trim()) target = pos + 1;
              return true;
            });
            if (target < 0) return;
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, target)).scrollIntoView());
            view.focus();
          }),
      };
      unregister = chain(registerEditor(docId, "formatted", handle), registerFormattedReview(docId, getView));
      setReady(true);
    });
    // Click on a drawing or a rendered formula to edit its source.
    const onClick = (e: MouseEvent) => {
      const panel = (e.target as HTMLElement | null)?.closest(".preview-panel");
      const block = panel?.parentElement;
      const toggle = block?.querySelector<HTMLElement>(".preview-toggle-button");
      if (!panel || !toggle || !block?.querySelector(".codemirror-host.hidden")) return;
      toggle.click();
      requestAnimationFrame(() => block.querySelector<HTMLElement>(".cm-content")?.focus());
    };
    root.addEventListener("click", onClick);
    const offLinks = installFormattedLinkClicks(root, (href) => void followLink(docId, href));
    const offMenuKeys = installSelectionMenuKeys(root, () => crepeRef.current?.editor.action((ctx) => ctx.get(editorViewCtx).focus()));
    const offFollowKey = installFollowKey(root, docId);
    return () => {
      offLinks();
      offMenuKeys();
      offFollowKey();
      root.removeEventListener("click", onClick);
      disposed = true;
      unregister?.();
      if (crepeRef.current === crepe) crepeRef.current = null;
      destroyAfterCreate();
    };
  }, [docId, imagesEpoch, themeEpoch]);

  // Pull changes made in the other view into this editor, but only while it is on screen.
  useEffect(() => {
    const crepe = crepeRef.current;
    if (!ready || !visible || !crepe || value === sync.current.text) return;
    // Only the front matter changed (its panel, or a front-matter-only edit): the page is untouched.
    if (sync.current.adoptFront(value)) return;
    crepe.editor.action(replaceChanged(protectMarkers(sync.current.load(value))));
    sync.current.markLoaded(unprotectMarkers(crepe.getMarkdown()));
  }, [value, visible, ready]);

  useEffect(() => {
    if (ready && visible) crepeRef.current?.editor.action((ctx) => ctx.get(editorViewCtx).focus());
  }, [ready, visible]);

  return <div ref={host} className="h-full" />;
}
