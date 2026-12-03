import { useEffect, useRef } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory, redo, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { registerEditor, type EditorHandle, type FormatCommand } from "./formatCommands";
import { runSourceCommand } from "./sourceCommands";
import { cmInsertAtHead } from "./insertAtHead";
import { findExtensions, makeCmFindAdapter } from "../find/cmFind";
import { makeCmOutlineNav } from "../outline/cmOutline";
import { selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import "../find/find.css";
import { sourceLinkClicks } from "../links/clicks";
import { followSourceLink } from "../links/keyFollow";
import { cmCaretAtPoint } from "./dropPoint";
import { detectEol, documentOffset, fromEditor, toEditor, type Eol } from "./eol";
import { useDocuments } from "../../stores/documents";
import { highlight, monoMetrics } from "./highlight";
import { chain, registerSourceReview, sourceReviewExtensions } from "../review/install";
import { imagePasteDropExtension } from "../images/cmImages";
import { frontMatterPasteExtension } from "../frontmatter/pasteHandlers";
import { writingExtension } from "../writing/cmWriting";
import { citationSourceExtension } from "../sources/sourceMarks";
import { sourceLinkAt, sourceLinkSpec } from "../links/sourceLink";
import { useSettings } from "../../stores/settings";
import { useCursor } from "../shell/cursor";
import { mainKey } from "../../app/keymap";
import { withOrigin } from "../review/origin";

interface Props {
  docId: string;
  value: string;
  visible: boolean;
  lineNumbers: boolean;
  onChange: (markdown: string) => void;
}

const theme = EditorView.theme({
  "&": { color: "var(--fg)", backgroundColor: "transparent" },
  // The text is a centred column of at most 52rem, and the line numbers stand right beside it.
  ".cm-scroller": { ...monoMetrics("var(--text-source)", "var(--lh-source)"), justifyContent: "center" },
  ".cm-content": { padding: "24px 0 160px", caretColor: "var(--fg)", maxWidth: "52rem", flex: "0 1 52rem", minWidth: "0", margin: "0" },
  ".cm-line": { padding: "0 32px" },
  ".cm-gutters + .cm-content .cm-line": { paddingLeft: "14px" },
  // Same font metrics as the text, so a gutter row can never be sized differently from its line.
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--faint)", border: "none", fontFamily: "var(--font-mono)", fontSize: "inherit", lineHeight: "inherit" },
  ".cm-activeLine": { backgroundColor: "var(--hover)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--muted)" },
  "&.cm-focused .cm-cursor": { borderLeftColor: "var(--fg)" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--selection)",
  },
});

/**
 * CodeMirror measures its text metrics (line height, character width) and the real height of every
 * line in a `requestAnimationFrame` callback. A webview that is not visible (a covered or minimised
 * window, a window that was never frontmost, a scripted run) gets no animation frames, so an editor
 * created or edited meanwhile keeps its defaults (14px lines, estimated wrapping): the gutter numbers
 * are then packed at that height while the text lines are taller, and they drift apart. Not a CSS
 * problem: the gutter and the lines have the same font and line height.
 *
 * So while the webview is hidden, and once an editor becomes visible, measure synchronously
 * (`view.measure()`); `refresh` also re-reads the text metrics when they are stale.
 */
export function syncMeasure(view: EditorView): void {
  if (view.contentDOM.getBoundingClientRect().height === 0) return; // not laid out (hidden tab): nothing to measure yet
  const css = parseFloat(getComputedStyle(view.contentDOM).lineHeight);
  if (Number.isFinite(css) && Math.abs(view.defaultLineHeight - css) >= 0.5) {
    const state = (view as unknown as { viewState?: { mustMeasureContent?: unknown } }).viewState;
    if (state) state.mustMeasureContent = "refresh";
  }
  // `measure` is in CodeMirror's source (synchronous, what the animation frame would run) but not in its typings.
  const sync = (view as unknown as { measure?: (flush?: boolean) => void }).measure;
  if (typeof sync === "function") sync.call(view);
  else view.requestMeasure();
}

/** Replace only the differing middle so the cursor and scroll position survive. */
function diffRange(a: string, b: string): { from: number; to: number; insert: string } {
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  return { from: start, to: endA, insert: b.slice(start, endB) };
}

const fmtKey = (id: string, cmd: FormatCommand) => ({
  key: mainKey(id),
  run: (v: EditorView) => runSourceCommand(v, cmd),
  preventDefault: true,
});

export function SourceEditor({ docId, value, visible, lineNumbers: showLines, onChange }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lineCompartment = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  /**
   * CodeMirror holds LF only. The document's own line ending (CRLF files) is applied at this boundary
   * in both directions and every comparison happens in the editor's LF space, so opening a CRLF file
   * dispatches nothing and never rewrites it.
   */
  const eol = useRef<Eol>(detectEol(value) ?? "\n");
  const initial = useRef({ value: toEditor(value), showLines });

  useEffect(() => {
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    const root = host.current;
    if (!root) return;
    const view = new EditorView({
      parent: root,
      state: EditorState.create({
        doc: initial.current.value,
        extensions: [
          lineCompartment.current.of(initial.current.showLines ? lineNumbers() : []),
          history(),
          drawSelection(),
          highlightActiveLine(),
          EditorView.lineWrapping,
          markdown({ base: markdownLanguage, codeLanguages: languages }),
          syntaxHighlighting(highlight),
          findExtensions,
          ...sourceReviewExtensions(docId),
          imagePasteDropExtension(docId),
          frontMatterPasteExtension,
          sourceLinkClicks(docId),
          writingExtension,
          citationSourceExtension(),
          theme,
          keymap.of([
            fmtKey("bold", { type: "bold" }),
            fmtKey("italic", { type: "italic" }),
            fmtKey("strikethrough", { type: "strike" }),
            fmtKey("inline_code", { type: "code" }),
            fmtKey("paragraph", { type: "heading", level: 0 }),
            ...([1, 2, 3, 4, 5, 6] as const).map((level) => fmtKey(`heading_${level}`, { type: "heading", level })),
            fmtKey("ordered_list", { type: "ordered" }),
            fmtKey("bullet_list", { type: "bullet" }),
            fmtKey("quote", { type: "quote" }),
            fmtKey("code_block", { type: "codeblock" }),
            { key: mainKey("follow_link"), run: () => followSourceLink(docId) },
            { key: mainKey("select_next_occurrence"), run: selectNextOccurrence, preventDefault: true },
            { key: mainKey("select_all_occurrences"), run: selectSelectionMatches, preventDefault: true },
            indentWithTab,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              const text = fromEditor(u.state.doc.toString(), eol.current);
              // What the editor's own Undo / Redo puts back can be anyone's text (from outside, an
              // agent's): the review does not take it as yours (round 3, item 8).
              const history = u.transactions.some((t) => t.isUserEvent("undo") || t.isUserEvent("redo"));
              if (history) withOrigin("unknown", () => onChangeRef.current(text));
              else onChangeRef.current(text);
            }
            if (u.selectionSet || u.docChanged) {
              const head = u.state.selection.main.head;
              const line = u.state.doc.lineAt(head);
              useCursor.getState().set(docId, line.number, head - line.from + 1);
            }
            if (document.visibilityState === "hidden") queueSyncMeasure();
          }),
        ],
      }),
    });
    viewRef.current = view;
    // No animation frames while the webview is hidden: do what CodeMirror's own measure would (see syncMeasure).
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const queueSyncMeasure = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (document.visibilityState === "hidden" && viewRef.current === view) syncMeasure(view);
      }, 80);
    };
    queueSyncMeasure();
    const handle: EditorHandle = {
      // Every change of this view is reported as it happens (the update listener below), so all that
      // can be pending is what the browser changed and CodeMirror has not read yet. The view's text
      // itself must not be pushed: while the view is hidden it can be older than the document.
      flush: () => (view as unknown as { observer?: { flush?: () => void } }).observer?.flush?.(),
      find: makeCmFindAdapter(view),
      outline: makeCmOutlineNav(view),
      exec: (cmd) => void runSourceCommand(view, cmd),
      linkAtSelection: () => sourceLinkAt(view.state),
      setLink: (target, value) => {
        const spec = sourceLinkSpec(view.state, target, value);
        if (!spec) return false;
        view.dispatch(spec);
        view.focus();
        return true;
      },
      focus: () => view.focus(),
      occurrences: (which) => void (which === "all" ? selectSelectionMatches(view) : selectNextOccurrence(view)),
      cursorOffset: () => {
        const text = useDocuments.getState().docs.find((d) => d.id === docId)?.text;
        if (text === undefined || toEditor(text) !== view.state.doc.toString()) return null;
        return documentOffset(text, view.state.selection.main.to);
      },
      undo: () => void undo(view),
      redo: () => void redo(view),
      applyText: (text) => {
        eol.current = detectEol(text) ?? eol.current;
        const current = view.state.doc.toString();
        const next = toEditor(text);
        // Its own undo step (an accepted proposal, an agent edit, a merge), never joined with typing.
        if (current !== next) view.dispatch({ changes: diffRange(current, next), userEvent: "input.agent", annotations: isolateHistory.of("full") });
      },
      applyEdits: (before, edits, after) => {
        // Not the text the offsets are for (a view that has not caught up yet): replace the whole.
        if (view.state.doc.toString() !== toEditor(before)) return handle.applyText(after);
        eol.current = detectEol(after) ?? eol.current;
        const at = (pos: number) => toEditor(before.slice(0, pos)).length;
        view.dispatch({ changes: edits.map((e) => ({ from: at(e.from), to: at(e.to), insert: toEditor(e.insert) })), userEvent: "input.agent", annotations: isolateHistory.of("full") });
      },
      placeCaretAt: (x, y) => cmCaretAtPoint(view, { x, y }),
      getSelection: () => {
        const sel = view.state.selection.main;
        const doc = view.state.doc;
        return {
          text: doc.sliceString(sel.from, sel.to),
          from: sel.from,
          to: sel.to,
          fromLine: doc.lineAt(sel.from).number,
          toLine: doc.lineAt(sel.to).number,
          cursorLine: doc.lineAt(sel.head).number,
        };
      },
      insertAtCursor: (md) => {
        // Insert at the selection's head; never replace what the user has selected.
        view.dispatch(cmInsertAtHead(view.state, md));
      },
      revealLine: (line) => {
        const n = Math.min(Math.max(1, line), view.state.doc.lines);
        view.dispatch({ selection: { anchor: view.state.doc.line(n).from }, effects: EditorView.scrollIntoView(view.state.doc.line(n).from, { y: "start", yMargin: 40 }) });
        view.focus();
      },
    };
    const unregister = chain(registerEditor(docId, "source", handle), registerSourceReview(docId, view));
    return () => {
      clearTimeout(watchdog);
      unregister();
      view.destroy();
      viewRef.current = null;
    };
  }, [docId]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: lineCompartment.current.reconfigure(showLines ? lineNumbers() : []) });
  }, [showLines]);

  // The reading settings change the font metrics through CSS variables: have them read again (after
  // app/reading.ts has set the variables, which a parent's effect does after this one).
  const reading = useSettings((s) => `${s.prefs.body_font_size}/${s.prefs.line_height}`);
  useEffect(() => {
    const t = setTimeout(() => {
      const view = viewRef.current;
      if (!view) return;
      view.requestMeasure();
      syncMeasure(view);
    }, 0);
    return () => clearTimeout(t);
  }, [reading]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !visible) return;
    eol.current = detectEol(value) ?? eol.current;
    const current = view.state.doc.toString();
    const next = toEditor(value);
    if (current !== next) view.dispatch({ changes: diffRange(current, next) });
  }, [value, visible]);

  useEffect(() => {
    if (!visible) return;
    viewRef.current?.focus();
    // Once the tab has its real size, make sure the editor has measured it (see syncMeasure); a second
    // look covers a layout that settles a moment later.
    const timers = [60, 400].map((ms) => setTimeout(() => viewRef.current && syncMeasure(viewRef.current), ms));
    return () => timers.forEach(clearTimeout);
  }, [visible]);

  return <div ref={host} className="h-full" />;
}
