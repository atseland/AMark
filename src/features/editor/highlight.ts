/**
 * Syntax colours from the `--syn-*` tokens, shared by the Source view and the code blocks of the
 * Formatted view (whose default theme, Crepe's `oneDark`, is made for a dark background only).
 */
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export const highlight = HighlightStyle.define([
  { tag: t.heading, color: "var(--syn-heading)", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--syn-link)" },
  { tag: t.monospace, color: "var(--syn-code)" },
  { tag: t.quote, color: "var(--syn-quote-text)" },
  { tag: [t.processingInstruction, t.contentSeparator, t.meta], color: "var(--syn-mark)" },
  { tag: t.comment, color: "var(--syn-mark)", fontStyle: "italic" },
  { tag: [t.keyword, t.modifier, t.tagName], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.atom, t.null], color: "var(--syn-number)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName), t.attributeName], color: "var(--syn-name)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--syn-type)" },
  { tag: t.invalid, color: "var(--danger)" },
]);

/** Font metrics of a CodeMirror view. Set in a theme, because the base theme outranks a stylesheet rule. */
export function monoMetrics(size: string, lineHeight: string) {
  return { fontFamily: "var(--font-mono)", fontSize: size, lineHeight };
}

/** Theme of the code blocks in the Formatted view. */
export const codeBlockTheme: Extension = [
  EditorView.theme({
    "&": { color: "var(--fg)", backgroundColor: "transparent" },
    ".cm-scroller": monoMetrics("var(--text-code)", "var(--lh-code)"),
    ".cm-content": { caretColor: "var(--fg)" },
    "&.cm-focused .cm-cursor": { borderLeftColor: "var(--fg)" },
    ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
      backgroundColor: "var(--selection)",
    },
  }),
  syntaxHighlighting(highlight),
];
