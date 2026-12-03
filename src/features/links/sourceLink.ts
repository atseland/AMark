/** "Insert link" in the Source view: plain Markdown. Pure over the CodeMirror state. */
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";
import { looksLikeAddress, type LinkTarget, type LinkValue } from "./linkEdit";

const LABEL = String.raw`(?:\\.|\[(?:\\.|[^\[\]\\])*\]|[^\[\]\\])*`;
const DEST = String.raw`<(?:\\.|[^<>\\])*>|(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))*`;
const TITLE = String.raw`\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`;
const inlineLinks = () => new RegExp(String.raw`(!?)\[(${LABEL})\]\(\s*(${DEST})(${TITLE})?\s*\)`, "g");

function destinationText(dest: string): string {
  const bare = dest.startsWith("<") ? dest.slice(1, -1) : dest;
  return bare.replace(/\\([()<>\\])/g, "$1");
}

/** The link around the selection (on one line), else the selection itself; null across paragraphs. */
export function sourceLinkAt(state: EditorState): LinkTarget | null {
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(from);
  if (to <= line.to) {
    for (const m of line.text.matchAll(inlineLinks())) {
      const start = line.from + m.index;
      const end = start + m[0].length;
      // An image is not a link; a caret just outside a link is not in it.
      if (m[1] || from < start || to > end || (from === to && (from === start || from === end))) continue;
      return { from: start, to: end, original: m[0], text: m[2]!, href: destinationText(m[3]!), existing: true };
    }
  }
  const selected = state.doc.sliceString(from, to);
  if (/\n[ \t]*\n/.test(selected)) return null;
  return { from, to, original: selected, text: selected, href: looksLikeAddress(selected) ? selected.trim() : "", existing: false };
}

/** Brackets that do not pair up would end the label early. */
function label(text: string): string {
  let depth = 0;
  for (const ch of text.replace(/\\./g, "")) {
    if (ch === "[") depth++;
    else if (ch === "]" && --depth < 0) break;
  }
  return depth === 0 ? text : text.replace(/(?<!\\)[[\]]/g, "\\$&");
}

function destination(href: string): string {
  let depth = 0;
  for (const ch of href) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) break;
  }
  return depth === 0 && !/[\s<>]/.test(href) ? href : `<${href.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\n/g, "")}>`;
}

/** The change that writes the link; null when the text there is no longer what was read. */
export function sourceLinkSpec(state: EditorState, target: LinkTarget, value: LinkValue): TransactionSpec | null {
  if (target.to > state.doc.length || state.doc.sliceString(target.from, target.to) !== target.original) return null;
  const href = value.href.trim();
  let insert: string;
  if (!href) insert = target.existing ? value.text : target.original;
  else {
    const title = target.existing ? (inlineLinks().exec(target.original)?.[4] ?? "") : "";
    insert = `[${label(value.text || href)}](${destination(href)}${title})`;
  }
  return { changes: { from: target.from, to: target.to, insert }, selection: EditorSelection.cursor(target.from + insert.length), userEvent: "input.format", scrollIntoView: true };
}
