/** Find for the Source view: a CodeMirror state field that highlights matches. */
import { EditorSelection, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { expandReplacement, findAll, compile, forEachMatch, type FindFlags } from "./model";
import type { FindAdapter, FindQuery, FindStatus } from "./types";

interface CmFind {
  q: FindQuery | null;
  ranges: Array<{ from: number; to: number }>;
  current: number;
  error?: string;
  decos: DecorationSet;
}

const setFind = StateEffect.define<{ q: FindQuery | null; current?: number }>();
const matchDeco = Decoration.mark({ class: "amark-find-match" });
const currentDeco = Decoration.mark({ class: "amark-find-match amark-find-current" });

function compute(doc: string, q: FindQuery | null, prefer: number, anchor: number): Omit<CmFind, "q"> {
  if (!q || q.query === "") return { ranges: [], current: -1, decos: Decoration.none };
  const r = findAll(doc, q.query, q.flags);
  const ranges = r.matches.map((m) => ({ from: m.from, to: m.to }));
  let current = -1;
  if (ranges.length) {
    if (prefer >= 0) current = Math.min(prefer, ranges.length - 1);
    else {
      current = ranges.findIndex((x) => x.from >= anchor);
      if (current < 0) current = 0;
    }
  }
  const decos = Decoration.set(ranges.map((x, i) => (i === current ? currentDeco : matchDeco).range(x.from, x.to)));
  return { ranges, current, error: r.error, decos };
}

const field = StateField.define<CmFind>({
  create: () => ({ q: null, ranges: [], current: -1, decos: Decoration.none }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setFind)) {
        const prefer = e.value.current ?? -1;
        return { q: e.value.q, ...compute(tr.state.doc.toString(), e.value.q, prefer, tr.state.selection.main.from) };
      }
    }
    if (tr.docChanged && value.q) return { q: value.q, ...compute(tr.state.doc.toString(), value.q, Math.max(0, value.current), 0) };
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
});

export const findExtensions: Extension = [field];

export function makeCmFindAdapter(view: EditorView): FindAdapter {
  const st = (): FindStatus => {
    const v = view.state.field(field);
    return { count: v.ranges.length, current: v.current, error: v.error };
  };
  const show = (index: number): FindStatus => {
    const v = view.state.field(field);
    const r = v.ranges[index];
    if (!r) return st();
    view.dispatch({
      effects: [setFind.of({ q: v.q, current: index }), EditorView.scrollIntoView(r.from, { y: "center" })],
      selection: EditorSelection.single(r.from, r.to),
    });
    return st();
  };
  const step = (dir: 1 | -1): FindStatus => {
    const v = view.state.field(field);
    const n = v.ranges.length;
    if (!n) return st();
    return show((Math.max(0, v.current) + dir + n) % n);
  };
  return {
    setQuery: (q) => {
      view.dispatch({ effects: setFind.of({ q }) });
      return st();
    },
    status: st,
    next: () => step(1),
    prev: () => step(-1),
    goTo: (index) => show(index),
    replaceCurrent: (replacement) => {
      const v = view.state.field(field);
      const r = v.ranges[v.current];
      if (!v.q || !r) return st();
      const { re } = compile(v.q.query, v.q.flags);
      if (!re) return st();
      re.lastIndex = r.from;
      const m = re.exec(view.state.doc.toString());
      const text = m && m.index === r.from ? expandReplacement(m, replacement, v.q.flags) : replacement;
      const keep = v.current;
      view.dispatch({
        changes: { from: r.from, to: r.to, insert: text },
        effects: setFind.of({ q: v.q, current: keep }),
        userEvent: "input.replace",
      });
      const after = view.state.field(field);
      // Move on to the next match at or after the replacement.
      const idx = after.ranges.findIndex((x) => x.from >= r.from + text.length);
      return after.ranges.length ? show(idx < 0 ? 0 : idx) : st();
    },
    replaceAll: (replacement) => {
      const v = view.state.field(field);
      if (!v.q || !v.ranges.length) return 0;
      const { re } = compile(v.q.query, v.q.flags as FindFlags);
      if (!re) return 0;
      const doc = view.state.doc.toString();
      const flags = v.q.flags;
      const changes: Array<{ from: number; to: number; insert: string }> = [];
      forEachMatch(re, doc, (m) => {
        changes.push({ from: m.index, to: m.index + m[0].length, insert: expandReplacement(m, replacement, flags) });
      });
      view.dispatch({ changes, userEvent: "input.replace" });
      return changes.length;
    },
  };
}
