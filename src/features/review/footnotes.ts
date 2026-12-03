/**
 * Footnotes decided whole: when one writer's edit adds a footnote reference in one change and its
 * definition in another (an agent's citation is a reference in the text and a definition at the
 * end), accepting or rejecting one alone would leave a definition without a reference, or a reference
 * that shows as raw `[^x]`. Such changes are partners and are decided together.
 *
 * They are partners only when that is certain, read from the parsed documents (a `[^x]` in a code
 * block is no footnote):
 *  - one writer: the same key (an agent edit with its own reason is its own writer);
 *  - the footnote is new: its label is nowhere in the baseline;
 *  - every reference to and definition of the label in the text lies whole inside one of these
 *    changes (another writer's words in a definition, or a reference anywhere else, and they are not
 *    partners: deciding one would change text the user did not decide on);
 *  - each change other than the one decided is nothing but references (an insertion of `[^x]`) or
 *    nothing but definitions (an insertion of `[^x]: …` blocks), so what comes along is only the other
 *    half of the footnote, never other text.
 */
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
// `acceptMany` is used only when called (changes.ts imports this module for `assignPartners`).
import type { Change } from "./changes";
import { withoutCode } from "./code";

/**
 * `text` with code and HTML comments blanked (same length, line breaks kept): where a "[^x]" is no
 * footnote mark (final check, Astra: a "[^q]" inside a comment was paired with a real definition).
 */
function scannable(text: string): string {
  const t = withoutCode(text);
  return t.includes("<!--") ? t.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " ")) : t;
}

interface Note {
  label: string;
  from: number;
  to: number;
  def: boolean;
}

interface MdNode {
  type: string;
  identifier?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MdNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm);

/** The footnote references and definitions of a Markdown text, with their source ranges. */
export function footnotesOf(text: string): Note[] {
  if (!text.includes("[^")) return [];
  const out: Note[] = [];
  const walk = (n: MdNode) => {
    if ((n.type === "footnoteReference" || n.type === "footnoteDefinition") && n.identifier !== undefined && n.position?.start.offset !== undefined && n.position.end.offset !== undefined) {
      out.push({ label: n.identifier, from: n.position.start.offset, to: n.position.end.offset, def: n.type === "footnoteDefinition" });
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(parser.parse(text) as unknown as MdNode);
  return out;
}

const inside = (n: Note, c: Change) => n.from >= c.curFrom && n.to <= c.curTo;

/** The change's text is nothing but `notes` (and white space). */
function onlyNotes(current: string, c: Change, notes: Note[]): boolean {
  if (c.kind !== "insert" || !notes.length) return false;
  let rest = "";
  let at = c.curFrom;
  for (const n of [...notes].sort((a, b) => a.from - b.from)) {
    rest += current.slice(at, n.from);
    at = n.to;
  }
  rest += current.slice(at, c.curTo);
  return rest.trim() === "";
}

/** Sets `partners` on the changes (computed from the same baseline and current text). */
export function assignPartners(changes: Change[], baseline: string, current: string): void {
  for (const c of changes) delete c.partners;
  pairAdded(changes, baseline, current);
}

/**
 * The halves of a footnote one edit added. The changes that hold the new notes, joined by shared
 * labels, form groups; a group is computed once (each change's closure is its whole group), with
 * each note's holder found by binary search, so a long document with many citations stays fast
 * (round 3, item 12).
 */
function pairAdded(changes: Change[], baseline: string, current: string): void {
  if (!changes.some((c) => c.newText.includes("[^"))) return;
  const notes = footnotesOf(current);
  if (!notes.length) return;
  const old = new Set(footnotesOf(baseline).map((n) => n.label));
  const fresh = notes.filter((n) => !old.has(n.label));
  if (!fresh.length) return;
  // Changes are in document order and do not overlap.
  const holderOf = (n: Note): number => {
    let lo = 0;
    let hi = changes.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = changes[mid]!;
      if (c.curTo < n.from) lo = mid + 1;
      else if (c.curFrom > n.from) hi = mid - 1;
      else return inside(n, c) ? mid : -1;
    }
    return -1;
  };
  const parent = changes.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const notesOf = new Map<number, Note[]>();
  const firstOf = new Map<string, number>();
  const badLabels = new Set<string>();
  for (const n of fresh) {
    const h = holderOf(n);
    if (h < 0) {
      badLabels.add(n.label);
      continue;
    }
    notesOf.set(h, [...(notesOf.get(h) ?? []), n]);
    const f = firstOf.get(n.label);
    if (f === undefined) firstOf.set(n.label, h);
    else parent[find(h)] = find(f);
  }
  interface Group {
    members: number[];
    ok: boolean;
    def: boolean;
    ref: boolean;
    unfit: number;
  }
  const groups = new Map<number, Group>();
  for (const [i, ns] of notesOf) {
    const root = find(i);
    const g = groups.get(root) ?? { members: [], ok: true, def: false, ref: false, unfit: 0 };
    groups.set(root, g);
    g.members.push(i);
    const c = changes[i]!;
    if (ns.some((n) => badLabels.has(n.label))) g.ok = false;
    if (ns.some((n) => n.def)) g.def = true;
    if (ns.some((n) => !n.def)) g.ref = true;
    // What may come along with another change: only references, or only definitions.
    if (!(onlyNotes(current, c, ns) && (ns.every((n) => n.def) || ns.every((n) => !n.def)))) g.unfit++;
  }
  // A label whose note lies outside every change spoils the group that holds its other notes.
  for (const l of badLabels) {
    const f = firstOf.get(l);
    if (f !== undefined) groups.get(find(f))!.ok = false;
  }
  for (const g of groups.values()) {
    if (!g.ok || g.members.length < 2 || !g.def || !g.ref) continue;
    const writer = changes[g.members[0]!]!.writer;
    // One writer that is one edit: a plain `agent` lane (stored before every agent edit had its own
    // id) can be several calls, so it never pairs (round 3, item 5).
    if (!writer || writer.includes("+") || writer === "agent" || g.members.some((i) => changes[i]!.writer !== writer)) continue;
    const fit = (i: number) => onlyNotes(current, changes[i]!, notesOf.get(i)!) && (notesOf.get(i)!.every((n) => n.def) || notesOf.get(i)!.every((n) => !n.def));
    for (const i of g.members) {
      // Every other member brings only footnote halves along.
      if (g.unfit - (fit(i) ? 0 : 1) > 0) continue;
      changes[i]!.partners = g.members
        .filter((j) => j !== i)
        .sort((x, y) => x - y)
        .map((j) => changes[j]!.id);
    }
  }
}

/** The changes a decision on `picked` takes: each with its partners, once, in document order. */
export function decisionSet(changes: readonly Change[], picked: readonly Change[]): Change[] {
  const ids = new Set(picked.flatMap((c) => [c.id, ...(c.partners ?? [])]));
  return changes.filter((c) => ids.has(c.id));
}

/**
 * What identifies a change as it was shown: its kind, writer, place in the baseline and both texts.
 * A decision carries the prints of the set it was shown with (the change and the other halves of its
 * footnotes) and is refused when the set it would take now differs (round 3, item 4).
 */
export function decisionPrint(c: Change): string {
  return [c.kind, c.writer ?? c.origin, `${c.baseFrom}:${c.baseTo}`, c.oldText, c.newText].join("\u0000");
}

/** Said when the set a decision would take is not the one that was shown. */
export const CHANGED_WHILE_DECIDING =
  "What this decision takes changed while you were deciding (a change in it, or the other half of a footnote, was edited, added or decided). Nothing was decided. Look at it again, then decide.";

/** Throws {@link CHANGED_WHILE_DECIDING} unless `set` is exactly the set shown as `seen` (prints). */
export function checkSeen(set: readonly Change[], seen: readonly string[] | undefined): void {
  if (!seen) return;
  const a = set.map(decisionPrint).sort();
  const b = [...seen].sort();
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) throw new Error(CHANGED_WHILE_DECIDING);
}

// ---- a half footnote left behind is said, never refused (round 4) ----

const REF_TOKEN = /\[\^([^\]\s]+)\](?!:)/g;
const TOKEN = /\[\^([^\]\s]+)\]/g;
const norm = (label: string) => label.toLowerCase();

/**
 * The footnote halves of a text that stand alone: `ref:<label>` a reference with no definition
 * (Markdown then shows it as raw `[^x]`, so it is read from the text, not the parse), `def:<label>` a
 * definition nothing refers to. Code is not read.
 */
export function footnoteProblems(text: string): Set<string> {
  const out = new Set<string>();
  if (!text.includes("[^")) return out;
  const notes = footnotesOf(text);
  const defs = new Set(notes.filter((n) => n.def).map((n) => norm(n.label)));
  const refs = new Set(notes.filter((n) => !n.def).map((n) => norm(n.label)));
  for (const d of defs) if (!refs.has(d)) out.add(`def:${d}`);
  for (const m of scannable(text).matchAll(REF_TOKEN)) {
    const l = norm(m[1]!);
    // A definition's own label is followed by ":" and is not matched.
    if (!defs.has(l)) out.add(`ref:${l}`);
  }
  return out;
}

/** The problems of `after` that none of `before` had. */
export function newProblems(before: readonly string[], after: string): string[] {
  const had = new Set(before.flatMap((t) => [...footnoteProblems(t)]));
  return [...footnoteProblems(after)].filter((p) => !had.has(p));
}

interface Mark {
  label: string;
  from: number;
  to: number;
  def: boolean;
}

/** The footnote marks of the last texts asked about (outside code), in order. */
const markCache: Array<[string, Mark[]]> = [];
function marksOf(text: string): Mark[] {
  if (!text.includes("[^")) return [];
  const hit = markCache.find((x) => x[0] === text);
  if (hit) return hit[1];
  // A definition is one the Markdown parser finds (round 7, Astra): not a "[^x]:" inside a sentence
  // or a heading (round 6), an HTML comment or a fence the line scan misread.
  const defs = new Set(footnotesOf(text).flatMap((n) => (n.def ? [n.from] : [])));
  const marks = [...scannable(text).matchAll(TOKEN)].map((m) => ({ label: norm(m[1]!), from: m.index!, to: m.index! + m[0].length, def: text[m.index! + m[0].length] === ":" && defs.has(m.index!) }));
  markCache.unshift([text, marks]);
  markCache.length = Math.min(markCache.length, 4);
  return marks;
}

/** The labels of the footnote marks (`[^x]`, `[^x]:`) in `text` that [from, to) is in or touches (outside code). */
function labelsAround(text: string, from: number, to: number): string[] {
  const marks = marksOf(text);
  if (!marks.length) return [];
  // Marks are in order: start at the first that can touch [from, to).
  let lo = 0;
  let hi = marks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (marks[mid]!.to < from) lo = mid + 1;
    else hi = mid;
  }
  const out: string[] = [];
  for (let i = lo; i < marks.length && marks[i]!.from <= to; i++) out.push(marks[i]!.label);
  return out;
}

/**
 * The footnote labels a change is about: those its texts name, and those of the marks it is inside
 * in the baseline or the text (round 5, item 6: renaming `[^old]` to `[^new]` is a change of
 * "old" to "new", with no `[^` in it).
 */
function labelsOf(c: Change, baseline: string, current: string): Set<string> {
  const out = new Set<string>();
  for (const t of [c.oldText, c.newText]) for (const m of scannable(t).matchAll(TOKEN)) out.add(norm(m[1]!));
  for (const l of labelsAround(baseline, c.baseFrom, c.baseTo)) out.add(l);
  for (const l of labelsAround(current, c.curFrom, c.curTo)) out.add(l);
  return out;
}

const touchesNotes = (c: Change, baseline: string, current: string) => labelsOf(c, baseline, current).size > 0;

/**
 * Whether [from, to) of `text` holds nothing but footnote marks (a definition with the rest of its
 * line) and spacing. A line after a definition is not part of it here, even where Markdown would
 * read it so: what is not surely the note is other text.
 */
/** Just after the line break ending the line at `at` (a lone "\r" ends a line too, as for the parser; final check, Fable). */
function lineEnd(text: string, at: number): number {
  const m = /\r\n?|\n/.exec(text.slice(at));
  return m ? at + m.index + m[0].length : text.length;
}

function onlyNoteText(text: string, from: number, to: number): boolean {
  if (from >= to || !text.slice(from, to).trim()) return true;
  let rest = "";
  let at = from;
  for (const m of marksOf(text)) {
    const end = m.def ? lineEnd(text, m.to) : m.to;
    if (end <= from || m.from >= to) continue;
    if (m.from > at) rest += text.slice(at, m.from);
    at = Math.max(at, end);
  }
  if (at < to) rest += text.slice(at, to);
  return rest.trim() === "";
}

/** A change that is nothing but footnote halves, in the baseline and in the text. */
const onlyNoteChange = (c: Change, baseline: string, current: string) => onlyNoteText(current, c.curFrom, c.curTo) && onlyNoteText(baseline, c.baseFrom, c.baseTo);

/**
 * What deciding `set` leaves of a footnote that was whole before, in words ("[^x] now has no
 * definition"); empty when nothing. A decision is never refused for it (round 4): a leftover half is
 * harmless, and refusing could keep the user from removing an agent's text. `after`: the text a
 * rejection leaves, or the baseline an acceptance makes.
 */
export function leftBehind(verb: "accept" | "reject", baseline: string, current: string, set: readonly Change[], after: () => string): string[] {
  if (!set.some((c) => touchesNotes(c, baseline, current))) return [];
  const probs = newProblems(verb === "reject" ? [current] : [baseline, current], after());
  return probs.map((p) => {
    const label = `[^${p.slice(4)}]`;
    const ref = p.startsWith("ref:");
    if (verb === "accept") return ref ? `in the accepted text, ${label} has no definition` : `in the accepted text, the definition of ${label} has nothing referring to it`;
    return ref ? `${label} now has no definition` : `the definition of ${label} now has nothing referring to it`;
  });
}

/**
 * When accepting `c` (with its partners) alone would leave half of a footnote that is whole in the
 * text, the other changes that name the same labels and make it whole when accepted with it: the
 * card offers "Accept A1 and A2". Only changes that are nothing but footnote halves are offered
 * (round 5, item 5). Empty when accepting alone leaves nothing, or when no such set exists. Counted
 * on the marks (`[^x]`, `[^x]:`), not parsed, so every card can have it at once.
 */
export function jointAccept(changes: readonly Change[], c: Change, baseline: string, current: string): Change[] {
  return jointWith(changes, c, jointContext(baseline, current));
}

interface JointContext {
  baseline: string;
  current: string;
  inB: Mark[];
  inC: Mark[];
  /** Per label: how many definitions and references the baseline has. */
  base: Map<string, { def: number; ref: number }>;
  /** Labels with a definition and a reference in the text. */
  wholeNow: Set<string>;
  labels: Map<Change, Set<string>>;
  onlyNotes: Map<Change, boolean>;
}

function jointContext(baseline: string, current: string): JointContext {
  const inB = marksOf(baseline);
  const inC = marksOf(current);
  const base = new Map<string, { def: number; ref: number }>();
  for (const m of inB) {
    const n = base.get(m.label) ?? { def: 0, ref: 0 };
    if (m.def) n.def++;
    else n.ref++;
    base.set(m.label, n);
  }
  const def = new Set(inC.filter((m) => m.def).map((m) => m.label));
  const wholeNow = new Set(inC.filter((m) => !m.def && def.has(m.label)).map((m) => m.label));
  return { baseline, current, inB, inC, base, wholeNow, labels: new Map(), onlyNotes: new Map() };
}

/** The marks of `marks` (in order) a change over [from, to) touches: accepting it puts the change's version of them in the baseline. */
function touched(marks: Mark[], from: number, to: number): Mark[] {
  let lo = 0;
  let hi = marks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (marks[mid]!.to <= from) lo = mid + 1;
    else hi = mid;
  }
  const out: Mark[] = [];
  for (let i = lo; i < marks.length && marks[i]!.from < Math.max(to, from + 1); i++) {
    const m = marks[i]!;
    if (to > from ? m.from < to && m.to > from : m.from < from && m.to > from) out.push(m);
  }
  return out;
}

function jointWith(changes: readonly Change[], c: Change, ctx: JointContext): Change[] {
  const { baseline, current } = ctx;
  const labelsOfC = (x: Change) => {
    let l = ctx.labels.get(x);
    if (!l) ctx.labels.set(x, (l = labelsOf(x, baseline, current)));
    return l;
  };
  const set = decisionSet(changes, [c]);
  const labels = new Set(set.flatMap((x) => [...labelsOfC(x)]));
  if (!labels.size) return [];
  /** The labels that accepting `s` leaves with references and no definition, or the other way round. */
  const halves = (s: readonly Change[]) => {
    const gone = new Set<Mark>();
    const come = new Set<Mark>();
    for (const x of s) {
      for (const m of touched(ctx.inB, x.baseFrom, x.baseTo)) gone.add(m);
      for (const m of touched(ctx.inC, x.curFrom, x.curTo)) come.add(m);
    }
    const n = new Map<string, { def: number; ref: number }>();
    const at = (l: string) => n.get(l) ?? (n.set(l, { ...(ctx.base.get(l) ?? { def: 0, ref: 0 }) }), n.get(l)!);
    for (const m of gone) at(m.label)[m.def ? "def" : "ref"]--;
    for (const m of come) at(m.label)[m.def ? "def" : "ref"]++;
    return new Set([...n].filter(([, k]) => k.def > 0 !== k.ref > 0).map(([l]) => l));
  };
  const alone = halves(set);
  const bad = [...labels].filter((l) => ctx.wholeNow.has(l) && alone.has(l));
  if (!bad.length) return [];
  const more = changes.filter((x) => !set.includes(x) && bad.some((l) => labelsOfC(x).has(l)));
  if (!more.length) return [];
  const all = decisionSet(changes, [...set, ...more]);
  const others = all.filter((x) => !set.includes(x));
  // Round 5, item 5: the button takes nothing along but the other halves of the footnote.
  const pure = (x: Change) => {
    let v = ctx.onlyNotes.get(x);
    if (v === undefined) ctx.onlyNotes.set(x, (v = onlyNoteChange(x, baseline, current)));
    return v;
  };
  if (!others.every(pure)) return [];
  const together = halves(all);
  if ([...together].some((l) => ctx.wholeNow.has(l))) return [];
  return others;
}

/** Sets {@link Change.joint}: the changes the card's "Accept A1 and A2" would take along. */
export function assignJoint(changes: Change[], baseline: string, current: string): void {
  if (!marksOf(baseline).length && !marksOf(current).length) return;
  const ctx = jointContext(baseline, current);
  for (const c of changes) {
    const j = jointWith(changes, c, ctx);
    if (j.length) c.joint = j.map((x) => x.id);
  }
}
