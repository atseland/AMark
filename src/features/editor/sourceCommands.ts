import { EditorSelection, EditorState, type ChangeSpec, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { FormatCommand } from "./formatCommands";

/** Toggle an inline marker (`**`, `*`, `` ` ``, `~~`) around every selection range. */
export function toggleWrap(state: EditorState, marker: string): TransactionSpec {
  const m = marker.length;
  return state.changeByRange((range) => {
    const doc = state.doc;
    const before = doc.sliceString(Math.max(0, range.from - m), range.from);
    const after = doc.sliceString(range.to, Math.min(doc.length, range.to + m));
    // Markers just outside the selection: remove them.
    if (before === marker && after === marker) {
      return {
        changes: [
          { from: range.from - m, to: range.from },
          { from: range.to, to: range.to + m },
        ],
        range: EditorSelection.range(range.from - m, range.to - m),
      };
    }
    const text = doc.sliceString(range.from, range.to);
    // Markers inside the selection: remove them.
    if (text.length >= 2 * m && text.startsWith(marker) && text.endsWith(marker)) {
      return {
        changes: { from: range.from, to: range.to, insert: text.slice(m, text.length - m) },
        range: EditorSelection.range(range.from, range.to - 2 * m),
      };
    }
    if (range.empty) {
      return {
        changes: { from: range.from, insert: marker + marker },
        range: EditorSelection.cursor(range.from + m),
      };
    }
    return {
      changes: { from: range.from, to: range.to, insert: marker + text + marker },
      range: EditorSelection.range(range.from + m, range.to + m),
    };
  });
}

const LIST_QUOTE_PREFIX = /^\s{0,3}(>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/;

const KIND_PREFIX = {
  bullet: /^\s{0,3}[-*+]\s+/,
  ordered: /^\s{0,3}\d+[.)]\s+/,
  quote: /^\s{0,3}>\s?/,
} as const;

function selectedLines(state: EditorState) {
  const lines = new Map<number, ReturnType<EditorState["doc"]["line"]>>();
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number;
    const last = state.doc.lineAt(r.to).number;
    for (let n = first; n <= last; n++) lines.set(n, state.doc.line(n));
  }
  return [...lines.values()];
}

/** Set (or with level 0 clear) the heading level of every selected line. */
export function setHeading(state: EditorState, level: number): TransactionSpec {
  const changes: ChangeSpec[] = [];
  for (const line of selectedLines(state)) {
    const m = /^(#{1,6})\s+/.exec(line.text);
    const current = m?.[1]?.length ?? 0;
    const want = current === level ? 0 : level; // pressing the same level again clears it
    const stripped = m ? m[0].length : 0;
    changes.push({ from: line.from, to: line.from + stripped, insert: want > 0 ? "#".repeat(want) + " " : "" });
  }
  return { changes, userEvent: "input.format" };
}

/** Toggle a line prefix. Ordered lists are numbered 1., 2., … across the selected lines. */
export function toggleLinePrefix(state: EditorState, kind: "bullet" | "ordered" | "quote"): TransactionSpec {
  const lines = selectedLines(state).filter((l, _i, all) => all.length === 1 || l.text.trim() !== "");
  const allHave = lines.length > 0 && lines.every((l) => KIND_PREFIX[kind].test(l.text));
  const changes: ChangeSpec[] = [];
  lines.forEach((line, i) => {
    const existing = LIST_QUOTE_PREFIX.exec(line.text)?.[0].length ?? 0;
    const prefix = allHave ? "" : kind === "bullet" ? "- " : kind === "ordered" ? `${i + 1}. ` : "> ";
    changes.push({ from: line.from, to: line.from + existing, insert: prefix });
  });
  return { changes, userEvent: "input.format" };
}

/** Wrap the selection in a fenced code block (or unwrap when it already is one). */
export function toggleCodeBlock(state: EditorState): TransactionSpec {
  const r = state.selection.main;
  const first = state.doc.lineAt(r.from);
  const last = state.doc.lineAt(r.to);
  const prev = first.number > 1 ? state.doc.line(first.number - 1) : null;
  const next = last.number < state.doc.lines ? state.doc.line(last.number + 1) : null;
  if (prev && next && /^```/.test(prev.text) && /^```\s*$/.test(next.text)) {
    return {
      changes: [
        { from: prev.from, to: prev.to + 1 },
        { from: next.from - 1, to: next.to },
      ],
      userEvent: "input.format",
    };
  }
  const body = state.doc.sliceString(first.from, last.to);
  const insert = "```\n" + body + "\n```";
  return {
    changes: { from: first.from, to: last.to, insert },
    selection: EditorSelection.cursor(first.from + 4 + (r.empty ? 0 : body.length)),
    userEvent: "input.format",
  };
}

export function sourceCommandSpec(state: EditorState, cmd: FormatCommand): TransactionSpec {
  switch (cmd.type) {
    case "bold":
      return toggleWrap(state, "**");
    case "italic":
      return toggleWrap(state, "*");
    case "code":
      return toggleWrap(state, "`");
    case "strike":
      return toggleWrap(state, "~~");
    case "heading":
      return setHeading(state, cmd.level);
    case "bullet":
    case "ordered":
    case "quote":
      return toggleLinePrefix(state, cmd.type);
    case "codeblock":
      return toggleCodeBlock(state);
  }
}

export function runSourceCommand(view: EditorView, cmd: FormatCommand): boolean {
  view.dispatch(sourceCommandSpec(view.state, cmd));
  view.focus();
  return true;
}
