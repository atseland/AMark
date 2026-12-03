/** Find for the Formatted view: a ProseMirror plugin that highlights matches (per text block). */
import { Plugin, PluginKey, TextSelection, type EditorState } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import type { Node as PMNode } from "@milkdown/kit/prose/model";
import { $prose } from "@milkdown/kit/utils";
import { compile, expandReplacement, forEachMatch } from "./model";
import type { FindAdapter, FindQuery, FindStatus } from "./types";

interface PmMatch {
  from: number;
  to: number;
  m: RegExpExecArray;
  block: string;
}
interface PmFind {
  q: FindQuery | null;
  matches: PmMatch[];
  current: number;
  error?: string;
  decos: DecorationSet;
}

const key = new PluginKey<PmFind>("amark-find");

/** Text of a textblock with one character per document position (atoms and breaks included). */
function blockText(node: PMNode): string {
  let s = "";
  node.forEach((child) => {
    if (child.isText) s += child.text;
    else if (child.type.name === "hardbreak") s += "\n";
    else s += "￼".repeat(child.nodeSize);
  });
  return s;
}

function compute(state: EditorState, q: FindQuery | null, prefer: number, anchor: number): Omit<PmFind, "q"> {
  if (!q || q.query === "") return { matches: [], current: -1, decos: DecorationSet.empty };
  const { re, error } = compile(q.query, q.flags);
  if (!re) return { matches: [], current: -1, error, decos: DecorationSet.empty };
  const matches: PmMatch[] = [];
  state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = blockText(node);
    forEachMatch(re, text, (m) => {
      matches.push({ from: pos + 1 + m.index, to: pos + 1 + m.index + m[0].length, m, block: text });
    });
    return false;
  });
  let current = -1;
  if (matches.length) {
    if (prefer >= 0) current = Math.min(prefer, matches.length - 1);
    else {
      current = matches.findIndex((x) => x.from >= anchor);
      if (current < 0) current = 0;
    }
  }
  const decos = DecorationSet.create(
    state.doc,
    matches.map((x, i) => Decoration.inline(x.from, x.to, { class: i === current ? "amark-find-match amark-find-current" : "amark-find-match" })),
  );
  return { matches, current, decos };
}

type Meta = { q: FindQuery | null; current?: number };

export const findPlugin = $prose(
  () =>
    new Plugin<PmFind>({
      key,
      state: {
        init: () => ({ q: null, matches: [], current: -1, decos: DecorationSet.empty }),
        apply(tr, value, _old, state) {
          const meta = tr.getMeta(key) as Meta | undefined;
          if (meta) return { q: meta.q, ...compute(state, meta.q, meta.current ?? -1, state.selection.from) };
          if (tr.docChanged && value.q) return { q: value.q, ...compute(state, value.q, Math.max(0, value.current), 0) };
          return value;
        },
      },
      props: { decorations: (state) => key.getState(state)?.decos ?? DecorationSet.empty },
    }),
);

export function makePmFindAdapter(getView: () => EditorView): FindAdapter {
  const get = () => key.getState(getView().state);
  const st = (): FindStatus => {
    const v = get();
    return { count: v?.matches.length ?? 0, current: v?.current ?? -1, error: v?.error };
  };
  const show = (index: number): FindStatus => {
    const view = getView();
    const v = get();
    const x = v?.matches[index];
    if (!v || !x) return st();
    const tr = view.state.tr.setMeta(key, { q: v.q, current: index } satisfies Meta);
    tr.setSelection(TextSelection.create(tr.doc, x.from, x.to)).scrollIntoView();
    view.dispatch(tr);
    return st();
  };
  const step = (dir: 1 | -1): FindStatus => {
    const v = get();
    const n = v?.matches.length ?? 0;
    if (!v || !n) return st();
    return show((Math.max(0, v.current) + dir + n) % n);
  };
  return {
    setQuery: (q) => {
      const view = getView();
      view.dispatch(view.state.tr.setMeta(key, { q } satisfies Meta));
      return st();
    },
    status: st,
    next: () => step(1),
    prev: () => step(-1),
    goTo: (index, hint) => {
      const v = get();
      if (!v) return st();
      let i = index;
      if (hint && v.matches.length !== hint.expectedCount) {
        // The rendered text differs from the raw Markdown: pick the match whose paragraph looks like the source line.
        const plain = hint.lineText.replace(/[*_`~#>[\]()!|-]/g, "").replace(/\s+/g, " ").trim();
        const hit = v.matches.findIndex((x) => x.block.replace(/\s+/g, " ").trim() === plain || plain.includes(x.block.trim()) || x.block.includes(plain));
        i = hit >= 0 ? hit : Math.min(index, v.matches.length - 1);
      }
      return show(i);
    },
    replaceCurrent: (replacement) => {
      const view = getView();
      const v = get();
      const x = v?.matches[v.current];
      if (!v || !v.q || !x) return st();
      const text = expandReplacement(x.m, replacement, v.q.flags);
      const tr = view.state.tr;
      if (text === "") tr.delete(x.from, x.to);
      else tr.insertText(text, x.from, x.to);
      tr.setMeta(key, { q: v.q, current: v.current } satisfies Meta);
      view.dispatch(tr);
      const after = get();
      if (!after || !after.matches.length) return st();
      const next = after.matches.findIndex((y) => y.from >= x.from + text.length);
      return show(next < 0 ? 0 : next);
    },
    replaceAll: (replacement) => {
      const view = getView();
      const v = get();
      if (!v || !v.q || !v.matches.length) return 0;
      const tr = view.state.tr;
      for (const x of [...v.matches].reverse()) {
        const text = expandReplacement(x.m, replacement, v.q.flags);
        if (text === "") tr.delete(x.from, x.to);
        else tr.insertText(text, x.from, x.to);
      }
      view.dispatch(tr);
      return v.matches.length;
    },
  };
}
