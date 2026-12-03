/**
 * Review changes: the difference between the baseline text and the current text, grouped into
 * reviewable units, plus the pure text operations behind accept and reject.
 *
 * Comment markers are not part of the compared text: both sides are reduced to their marker-free
 * "visible" text, diffed, and the result is mapped back to raw offsets. A marker therefore never
 * ends up inside a hunk's boundary and can never be split; rejecting a change keeps every marker
 * that sits inside the range.
 */
import { hasMarker } from "../comments/markerGrammar";
import { parseComments, visibleText, type Comment, type VisibleText } from "../comments/markers";
import { contentHash } from "../../lib/hash";
import { codeRanges, touchesCode } from "./code";
import { diffText, type Hunk } from "./diff";
import { assignJoint, assignPartners } from "./footnotes";
import { agentEditIds, isAgentLane, isCommitLane, lanesIn, settleLanes, writerKey, type Lane, type Lanes, type Tomb } from "./lanes";

export { writerKey };

export type Granularity = "word" | "sentence" | "block";
export type Origin = "in-app" | "incoming" | "agent" | "mixed";
/** One writer of text: what a "mixed" origin is made of. */
export type Author = Exclude<Origin, "mixed">;

export interface Attribution {
  /** Full commit hashes, oldest first (`earlier` stands for commits older than the listed ones). */
  commits: string[];
  /** Part of the change is in the working tree only, in no commit. */
  uncommitted: boolean;
}

export interface Change {
  /**
   * `ch1-<hash>`, `ch2-<hash>`... in document order. The hash covers the hunk's old and new text and
   * its position, so an id that outlived a change to the text or baseline no longer matches anything
   * (it is refused instead of silently acting on whatever hunk now has that number).
   */
  id: string;
  kind: "insert" | "delete" | "replace";
  /** Range of inserted text in the current raw text (empty for a pure deletion). */
  curFrom: number;
  curTo: number;
  /** Range of the old text in the raw baseline. */
  baseFrom: number;
  baseTo: number;
  oldText: string;
  newText: string;
  origin: Origin;
  /** A "mixed" change: who wrote it, for the words in the UI. */
  authors?: Author[];
  /** Audit mode: the commits (oldest first) and/or uncommitted state that wrote this change. */
  attribution?: Attribution;
  /** Ids of the agent edits (with a recorded reason) that wrote or removed this change's text. */
  agentEdits?: string[];
  /** True when only Markdown punctuation/whitespace differs (hidden from the list). */
  cosmetic: boolean;
  /**
   * Who made the change, as a key (see {@link writerKey}): one writer, or several joined by "+" when
   * the record could not tell their parts apart. Absent without provenance.
   */
  writer?: string;
  /**
   * Ids of the changes decided together with this one: they hold the other half of a footnote this
   * change adds (see `footnotes.ts`). Absent when there are none.
   */
  partners?: string[];
  /**
   * For display only (round 6, Fable blocker 2): how a large insertion or replacement by anyone but
   * you differs from the baseline, compared over the blocks around it as the diff without a record
   * cuts them (what main showed), whoever removed what and in how many calls: a dropped "not" in a
   * paragraph put back is seen. `pieces` are the differences in order (at most {@link IN_WORDS_MAX}),
   * `places` how many there are in all (0: the same as the baseline). Absent for your own changes, and
   * for a small change that is itself the whole difference there (round 7).
   */
  inWords?: { pieces: Array<{ old: string; new: string }>; places: number };
  /**
   * The changes that accepting this one together with would keep a footnote whole (round 4, Fable C
   * in round 5: only other halves of the footnote, nothing else): offered as "Accept A1 and A2",
   * framed with it when it is selected. Absent when there are none.
   */
  joint?: string[];
  /**
   * The record does not prove who wrote this change (a stored record without the removed text, or
   * one that no longer matches the text): its `authors` are the writers the record names near it,
   * and it is never shown as only yours (R1). Absent when proven.
   */
  unproven?: true;
  /**
   * The removals that are this change's own: indices into the `lanes.tombs` it was computed from. A
   * decision settles exactly these (R2), never a neighbour's at the same place. Absent without lanes.
   */
  ownTombs?: number[];
}

const SENTENCE_END = /[.!?…]["')\]]*\s|\n/;

/** A hunk with who wrote it (`key`, see {@link writerKey}) and, when it was split off, its exact lanes. */
interface Piece extends Hunk {
  key?: string;
  lanes?: Set<Lane>;
  /** The whole edit is formatting only. */
  cos?: boolean;
  /** Its removals: index into `lanes.tombs`, and the baseline (visible) range each took out. */
  own?: Array<[number, number, number]>;
  /** It holds a removal of another writer's pending text: the whole edit is both of theirs. */
  took?: Set<Lane>;
}

/**
 * Hunks next to each other are joined only when the same writer made them (equal `key`). A hunk of
 * nobody's text (`""`: the baseline's own words, which a diff can read as removed and put back) goes
 * with its neighbour.
 */
export function groupHunks<H extends Hunk & { key?: string; lanes?: Set<Lane>; cos?: boolean; own?: Array<[number, number, number]> }>(vb: string, hunks: H[], granularity: Granularity): H[] {
  const out: H[] = [];
  for (const h of hunks) {
    const last = out[out.length - 1];
    if (last && (last.key === h.key || last.key === "" || h.key === "")) {
      const gap = vb.slice(last.aTo, h.aFrom);
      let merge = gap.trim() === "" && !gap.includes("\n\n");
      if (!merge && granularity === "sentence") merge = !SENTENCE_END.test(gap) && gap.length < 200;
      if (!merge && granularity === "block") merge = !/\n\s*\n/.test(gap);
      if (merge) {
        last.aTo = h.aTo;
        last.bTo = h.bTo;
        if (last.key === "") last.key = h.key;
        if (last.lanes || h.lanes) last.lanes = new Set([...(last.lanes ?? []), ...(h.lanes ?? [])]);
        if (last.cos !== undefined || h.cos !== undefined) last.cos = (last.cos ?? true) && (h.cos ?? true);
        if (last.own || h.own) last.own = [...(last.own ?? []), ...(h.own ?? [])];
        continue;
      }
    }
    out.push({ ...h });
  }
  return out;
}


/**
 * Spacing: what separates tokens. Invisible and direction characters (`\p{Cf}`: zero-width space,
 * word joiner, soft hyphen, RLO / PDF, U+FEFF; and U+034F) are not spacing: they are tokens, so
 * joining "not able" with one of them, or turning a number around, is shown (round 5).
 */
const SPACE = /\p{White_Space}/u;
const ALNUM = /[\p{L}\p{N}]/u;
/**
 * A Markdown mark that starts a line: a bullet or number, a heading, a quote. Only after a line break:
 * a slice of a line cannot tell "- 5" in a sentence from a bullet.
 */
const LINE_MARK = /(\n)[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)(?=[ \t]|\n)/g;

/**
 * What a text says, for {@link isCosmetic}: every character that is not spacing, in runs between
 * spacing, except a short list of pure formatting marks (round 5 inverts round 4's list of what
 * counts): `*` and `_` used as emphasis (not between two letters or digits, not beside a digit, not
 * standing alone between spaces), a backtick, link brackets `[` `]`, and the mark that starts a line
 * (bullet, number, heading, quote; compared on their own by {@link blocksOf}). `~~`, `|`, `\`,
 * quotes, signs, currency and every other character count.
 */
function tokensOf(t: string): string[] {
  const s = t.replace(LINE_MARK, "$1");
  let kept = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "`" || ch === "[" || ch === "]") continue;
    if (ch === "*" || ch === "_") {
      // The whole run of the mark at once (round 6: once per run, not once per character).
      let e = i + 1;
      while (e < s.length && s[e] === ch) e++;
      const before = s[i - 1] ?? " ";
      const after = s[e] ?? " ";
      const inWord = ALNUM.test(before) && ALNUM.test(after);
      const byNumber = /\p{N}/u.test(before) || /\p{N}/u.test(after);
      const alone = SPACE.test(before) && SPACE.test(after);
      if (inWord || byNumber || alone) kept += s.slice(i, e);
      i = e - 1;
      continue;
    }
    kept += SPACE.test(ch) ? " " : ch;
  }
  return kept.split(" ").filter(Boolean);
}

/** Normalise Markdown syntax noise so formatting-only differences compare equal (main's rule, kept as a floor). */
export function normalizeCosmetic(s: string): string {
  return s
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/[*_`~\\#>[\]()!|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Spacing and formatting only: the same tokens in the same order ({@link tokensOf}), and equal by
 * main's rule too ({@link normalizeCosmetic}), so nothing main showed is hidden (round 5).
 */
export function isCosmetic(oldText: string, newText: string): boolean {
  const a = tokensOf(oldText);
  const b = tokensOf(newText);
  return a.length === b.length && a.every((x, i) => x === b[i]) && normalizeCosmetic(oldText) === normalizeCosmetic(newText);
}

/** The code ranges of the last texts asked about (a computation asks about the same two texts often). */
const codeCache: Array<[string, Array<[number, number]>]> = [];
function codeOf(t: string): Array<[number, number]> {
  const hit = codeCache.find((x) => x[0] === t);
  if (hit) return hit[1];
  const r = codeRanges(t);
  codeCache.unshift([t, r]);
  codeCache.length = Math.min(codeCache.length, 4);
  return r;
}

/**
 * {@link isCosmetic} for `a[aFrom, aTo)` → `b[bFrom, bTo)` with the tokens that touch it on each
 * side: removing the space of "now here" or adding the "-" of "-500" changes what the words beside it
 * say, which the edit alone does not show. Never in or beside code, and never when the marks that
 * start lines differ (the first line of the text too).
 */
export function cosmeticAt(a: string, aFrom: number, aTo: number, b: string, bFrom: number, bTo: number): boolean {
  if (touchesCode(codeOf(a), aFrom - 1, aTo + 1) || touchesCode(codeOf(b), bFrom - 1, bTo + 1)) return false;
  // A line break before the text, so its first line starts like every other.
  const A = "\n" + a;
  const B = "\n" + b;
  if (blocksOf(A.slice(aFrom, aTo + 4)) !== blocksOf(B.slice(bFrom, bTo + 4))) return false;
  if (marksIn(a, aFrom, aTo) !== marksIn(b, bFrom, bTo)) return false;
  return isCosmetic(around(A, aFrom + 1, aTo + 1), around(B, bFrom + 1, bTo + 1));
}

/**
 * Rule C (round 6): `a[aFrom, aTo)` and `b[bFrom, bTo)` differ only in spaces or tabs at the ends of
 * lines: the same line breaks, the same indents, every other character the same, and no hard line
 * break (two spaces before a line that goes on) made or removed. The one difference a change by
 * anyone but you may have and still be hidden. Judged on the change's own text and the rest of its
 * last line, so another change on the same line does not matter.
 */
export function trailingSpaceOnly(a: string, aFrom: number, aTo: number, b: string, bFrom: number, bTo: number): boolean {
  const side = (t: string, from: number, to: number) => {
    const end = t.indexOf("\n", to);
    const lineEnd = end < 0 ? t.length : end;
    const n = end < 0 ? -1 : t.indexOf("\n", end + 1);
    let w = from;
    while (w > 0 && (t[w - 1] === " " || t[w - 1] === "\t")) w--;
    return {
      segs: t.slice(from, to).split("\n"),
      tail: t.slice(to, lineEnd),
      // The spacing just before the change, which ends its first line when it has nothing else.
      before: t.slice(w, from),
      next: end < 0 ? undefined : t.slice(end + 1, n < 0 ? t.length : n),
    };
  };
  const A = side(a, aFrom, aTo);
  const B = side(b, bFrom, bTo);
  if (A.segs.length !== B.segs.length) return false;
  const last = A.segs.length - 1;
  const blank = (x: string) => /^[ \t]*$/.test(x);
  // The last piece ends a line only when nothing but spacing follows it there.
  const ends = blank(A.tail) && blank(B.tail);
  const bare = (x: string) => x.replace(/[ \t]+$/, "");
  const hard = (line: string, next: string | undefined) => / {2}$/.test(line.replace(/\t+$/, "")) && next !== undefined && next.trim() !== "";
  const lineOf = (S: typeof A, i: number) => (i === 0 ? S.before : "") + S.segs[i]! + (i === last ? S.tail : "");
  const nextOf = (S: typeof A, i: number) => (i < last ? S.segs[i + 1]! + (i + 1 === last ? S.tail : "") : S.next);
  for (let i = 0; i <= last; i++) {
    const x = A.segs[i]!;
    const y = B.segs[i]!;
    if (i === last && !ends) {
      if (x !== y) return false;
      continue;
    }
    if (bare(i === last ? x + A.tail : x) !== bare(i === last ? y + B.tail : y)) return false;
    if (hard(lineOf(A, i), nextOf(A, i)) !== hard(lineOf(B, i), nextOf(B, i))) return false;
  }
  return true;
}

/**
 * Whether a change is hidden (round 6, rule C): one written only by you (as the record proves) by
 * {@link cosmeticAt}, the noise of your own editing and of saving; any other only by
 * {@link trailingSpaceOnly}.
 */
export function hiddenAs(you: boolean, a: string, aFrom: number, aTo: number, b: string, bFrom: number, bTo: number): boolean {
  return you ? cosmeticAt(a, aFrom, aTo, b, bFrom, bTo) : trailingSpaceOnly(a, aFrom, aTo, b, bFrom, bTo);
}

/** Written by you alone, as far as these lanes say. */
export function onlyYou(set: ReadonlySet<Lane>): boolean {
  const authors = authorsFromLanes(set as Set<Lane>);
  return !set.has("unknown") && authors.length === 1 && authors[0] === "in-app";
}

/** The block marks that start lines in `s` (a list item, a heading, a quote): joining a line onto the one before turns "- " into a sign. */
function blocksOf(s: string): string {
  // A bullet is a bullet ("- " or "* "); a heading, a quote and a number are themselves.
  // A mark is followed by a space or a line break; the end of the slice is not the end of a line.
  return [...s.matchAll(/\n[ \t]*(#{1,6}|>|[-*+]|\d+[.)])(?=[ \t]|\n)/g)].map((m) => (/^[-*+]$/.test(m[1]!) ? "•" : m[1])).join(" ");
}

/**
 * The marks that start lines (bullet, number, heading, quote) whose own characters lie in
 * `t[from, to)`, in the whole text: removing or adding one is never formatting only, even when
 * another line's mark comes to stand in the same window (round 5, fuzz). A bullet is a bullet.
 */
function marksIn(t: string, from: number, to: number): string {
  if (to <= from) return "";
  const out: string[] = [];
  for (let p = t.lastIndexOf("\n", from - 1) + 1; p <= to && p < t.length; p = t.indexOf("\n", p) + 1 || t.length) {
    const m = /^[ \t]*(#{1,6}|>|[-*+]|\d+[.)])(?=[ \t]|\n|$)/.exec(t.slice(p, p + 16));
    if (m) {
      const at = p + m[0].length - m[1]!.length;
      if (at < to && at + m[1]!.length > from) out.push(/^[-*+]$/.test(m[1]!) ? "•" : m[1]!);
    }
    if (t.indexOf("\n", p) < 0) break;
  }
  return out.join(" ");
}

/** `t[from, to)` with the tokens that touch it ("20." of "20. 30"), and one more character. */
function around(t: string, from: number, to: number): string {
  const tok = (c: string | undefined) => c !== undefined && !SPACE.test(c);
  let f = Math.max(0, from - 1);
  for (let k = 0; k < 40 && f > 0 && tok(t[f - 1]) && tok(t[f]); k++) f--;
  let e = Math.min(t.length, to + 1);
  for (let k = 0; k < 40 && e < t.length && tok(t[e]) && tok(t[e - 1]); k++) e++;
  return t.slice(f, e);
}

function rawRange(v: VisibleText, from: number, to: number): { from: number; to: number } {
  const len = v.text.length;
  const rf = from < len ? v.rawIndex[from]! : v.rawIndex[len]!;
  if (to > from) return { from: rf, to: v.rawIndex[to - 1]! + 1 };
  return { from: rf, to: rf };
}

export interface ComputeInput {
  baseline: string;
  current: string;
  granularity?: Granularity;
  /** Provenance lookup for a range of the current raw text. */
  originOf?: (curFrom: number, curTo: number, slide?: { from: number; to: number }) => Origin;
  /** Audit mode: which commits wrote a range of the current raw text. */
  attributeOf?: (curFrom: number, curTo: number, slide?: { from: number; to: number }) => Attribution;
  agentEditsOf?: (curFrom: number, curTo: number, slide?: { from: number; to: number }) => string[];
  authorsOf?: (curFrom: number, curTo: number, slide?: { from: number; to: number }) => Author[];
  /**
   * Who wrote the current text. Given, it decides origin, authors and agent edits (the callbacks above
   * are not asked). When the record proves how every character came from the baseline (each removal
   * with the baseline text it took out), the edits of different writers become changes of their own
   * even where they touch, each with exactly its own old and new text. When it does not, the changes
   * are the diff's, each with all the writers in its range ("mixed" when there are several).
   */
  lanes?: Lanes;
  /** With `lanes`, audit mode: which commits wrote a change, from its lanes. */
  attributeLanes?: (lanes: Set<Lane>) => Attribution;
}

export interface Computed {
  changes: Change[];
  /** Every difference was cosmetic or there is none. */
  identical: boolean;
  /** `changes` with the cosmetic ones (which have no id), in order; for the R2 check. */
  all: Change[];
  /** Visible texts, kept for callers that need them. */
  base: VisibleText;
  cur: VisibleText;
}

export function computeChanges({ baseline, current, granularity = "sentence", originOf, attributeOf, agentEditsOf, authorsOf, lanes, attributeLanes }: ComputeInput): Computed {
  const base = visibleText(baseline);
  const cur = visibleText(current);
  const proven = lanes ? provenPieces(base, cur, lanes) : null;
  const hunks: Piece[] = groupHunks(base.text, proven ?? diffText(base.text, cur.text), granularity);
  const changes: Change[] = [];
  /** Each change's place in the visible texts ([bFrom, bTo, aFrom, aTo]) and its lanes, for In words. */
  const visible = new Map<Change, [number, number, number, number]>();
  const own = new Map<Change, Set<Lane>>();
  const claims = new Map<Change, number[]>();
  for (const h of hunks) {
    const oldText = base.text.slice(h.aFrom, h.aTo);
    const newText = cur.text.slice(h.bFrom, h.bTo);
    // Rule C (round 6): what is hidden depends on who wrote it, so it is judged below.
    const hide = (you: boolean) => hiddenAs(you, base.text, h.aFrom, h.aTo, cur.text, h.bFrom, h.bTo) && (h.cos ?? true);
    const br = rawRange(base, h.aFrom, h.aTo);
    const cr = rawRange(cur, h.bFrom, h.bTo);
    let slide: { from: number; to: number } | undefined;
    if (h.bFrom === h.bTo && h.aTo > h.aFrom) {
      // A pure deletion can be cut at several equivalent places (the text beside it repeats the
      // deleted edge); remember them all so provenance recorded by another diff still matches.
      let l = 0;
      while (h.aFrom - l > 0 && base.text[h.aFrom - l - 1] === base.text[h.aTo - l - 1]) l++;
      let r = 0;
      while (h.aTo + r < base.text.length && base.text[h.aFrom + r] === base.text[h.aTo + r]) r++;
      if (l || r) slide = { from: rawRange(cur, h.bFrom - l, h.bFrom - l).from, to: rawRange(cur, h.bFrom + r, h.bFrom + r).from };
    }
    const shape = {
      id: "",
      kind: oldText === "" ? ("insert" as const) : newText === "" ? ("delete" as const) : ("replace" as const),
      curFrom: cr.from,
      curTo: cr.to,
      baseFrom: br.from,
      baseTo: br.to,
      oldText,
      newText,
    };
    if (lanes) {
      const set = h.lanes ?? lanesIn(lanes, cr.from, cr.to, slide);
      const authors = authorsFromLanes(set);
      // R1: without proof, a change with removed text, or with nobody's lanes, is never only yours.
      // Text an Undo put back (`unknown`) is nobody's that the record knows of.
      const unproven = set.has("unknown") || authors.length === 0 || (!proven && authors.includes("in-app"));
      const c: Change = {
        ...shape,
        origin: unproven ? "mixed" : originFromLanes(set),
        ...(attributeLanes ? { attribution: attributeLanes(set) } : {}),
        ...nonEmpty(agentEditIds(set)),
        ...(unproven ? { authors, unproven: true as const } : mixedAuthors(authors)),
        cosmetic: hide(!unproven && onlyYou(set)),
        writer: h.key ?? keyOfSet(set),
        ownTombs: proven ? [...new Set((h.own ?? []).map((o) => o[0]))].sort((x, y) => x - y) : [],
      };
      if (!proven) {
        const tf = Math.min(cr.from, slide?.from ?? cr.from);
        const tt = Math.max(cr.to, slide?.to ?? cr.to);
        claims.set(
          c,
          lanes.tombs.flatMap((t, i) => (t.pos >= tf && t.pos <= tt ? [i] : [])),
        );
      }
      changes.push(c);
      visible.set(c, [h.bFrom, h.bTo, h.aFrom, h.aTo]);
      own.set(c, set);
      continue;
    }
    const origin = originOf ? originOf(cr.from, cr.to, slide) : "in-app";
    changes.push({
      ...shape,
      origin,
      ...(attributeOf ? { attribution: attributeOf(cr.from, cr.to, slide) } : {}),
      ...(agentEditsOf ? nonEmpty(agentEditsOf(cr.from, cr.to, slide)) : {}),
      ...(authorsOf ? mixedAuthors(authorsOf(cr.from, cr.to, slide)) : {}),
      cosmetic: hide(origin === "in-app"),
    });
  }
  const shown = changes.filter((c) => !c.cosmetic);
  if (lanes && !proven) ownByClaims(shown, claims, lanes);
  shown.forEach((c, i) => (c.id = `ch${i + 1}-${contentHash(`${c.oldText}\u0000${c.newText}\u0000${c.curFrom}:${c.baseFrom}`).slice(0, 6)}`));
  assignPartners(shown, baseline, current);
  assignJoint(shown, baseline, current);
  describeInWords(shown, base.text, cur, visible, own, lanes ? laneLookup(lanes) : null);
  return { changes: shown, identical: changes.length === 0, all: changes, base, cur };
}

/** The most differences a card lists before "Show all" (round 6; round 7: the rest one click away). */
export const IN_WORDS_MAX = 12;
/** The size from which an insertion or replacement always says how it differs from the baseline. */
const IN_WORDS_FROM = 60;

/**
 * Sets {@link Change.inWords} (display only; what is decided stays the change) on every insertion or
 * replacement that is not only yours: the differences of the baseline and the current text, cut as
 * the diff without a record cuts them (line by line, then word by word in each changed block), that
 * overlap or touch the change, all of them (round 7: none left out). Never depends on the changes
 * beside it, so how many calls took text out and put it back does not matter. A change of fewer than
 * {@link IN_WORDS_FROM} characters says it only when those differences are not just the change itself
 * (round 7: a sentence put back in short pieces, one of them without "not").
 */
function describeInWords(shown: Change[], a: string, cur: VisibleText, visible: Map<Change, [number, number, number, number]>, own: Map<Change, Set<Lane>>, laneOf: ((raw: number) => Lane) | null): void {
  const b = cur.text;
  let plain: Hunk[] | undefined;
  for (const c of shown) {
    if (!c.newText || (c.origin === "in-app" && !c.unproven)) continue;
    const at = visible.get(c);
    if (!at) continue;
    plain ??= diffText(a, b);
    const [f, t] = at;
    // Overlapping or touching: a removal just before or after the change is part of what it did.
    // The hunks are in order: the first that ends at or after `f`, then on while they start by `t`.
    let lo = 0;
    let hi = plain.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (plain[mid]!.bTo < f) lo = mid + 1;
      else hi = mid;
    }
    const near: Hunk[] = [];
    for (let k = lo; k < plain.length && plain[k]!.bFrom <= t; k++) if (plain[k]!.bTo >= f) near.push(plain[k]!);
    // Never another writer's text (round 7, Astra): the new side only within the change and only
    // its own writers' characters and the baseline's (another writer's are "…"); the old side whole.
    const mine = own.get(c);
    const keep = (v: number) => {
      if (!laneOf || !mine) return true;
      const l = laneOf(cur.rawIndex[v]!);
      return l === "base" || mine.has(l);
    };
    const pieces = near
      .map((h) => {
        const from = Math.max(h.bFrom, f);
        const to = Math.min(h.bTo, t);
        let ins = "";
        for (let v = from; v < to; v++) {
          if (keep(v)) ins += b[v];
          else if (!ins.endsWith("…")) ins += "…";
        }
        // The old side is baseline text, never another writer's: it is never clipped (final check,
        // Fable: a replaced word split across two agent calls left both cards without the old word).
        return { old: a.slice(h.aFrom, h.aTo), new: ins };
      })
      .filter((p) => p.old || p.new);
    const itself = pieces.length === 1 && pieces[0]!.old === c.oldText && pieces[0]!.new === c.newText;
    if (c.newText.length < IN_WORDS_FROM && itself) continue;
    c.inWords = { pieces, places: pieces.length };
  }
}

// ---- who wrote what ----

/**
 * Without a proven record, a change's removals are the tombstones in its range. One that two changes
 * touch (it stands where they meet) is the one whose writer made it, else the first's; one that a
 * hidden (formatting-only) change touches is nobody's here.
 */
function ownByClaims(shown: Change[], claims: Map<Change, number[]>, lanes: Lanes): void {
  const by = new Map<number, Change[]>();
  for (const c of shown) for (const i of claims.get(c) ?? []) by.set(i, [...(by.get(i) ?? []), c]);
  for (const [i, cs] of by) {
    const key = writerKey(lanes.tombs[i]!.lane);
    const owner = cs.find((c) => (c.writer ?? "").split("+").includes(key)) ?? cs[0]!;
    owner.ownTombs!.push(i);
  }
  for (const c of shown) c.ownTombs!.sort((x, y) => x - y);
}

const keyOfSet = (set: Set<Lane>): string => [...new Set([...set].map(writerKey).filter(Boolean))].sort().join("+");

/** Lane of each character of the raw current text, by run. */
function laneLookup(lanes: Lanes): (raw: number) => Lane {
  const starts: number[] = [];
  let pos = 0;
  for (const r of lanes.runs) {
    starts.push(pos);
    pos += r.len;
  }
  return (raw) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= raw) lo = mid;
      else hi = mid - 1;
    }
    return lanes.runs[lo]?.lane ?? "base";
  };
}

/** Visible offset of a raw offset (the first visible character at or after it). */
function visibleAt(v: VisibleText, raw: number): number {
  let lo = 0;
  let hi = v.text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v.rawIndex[mid]! < raw) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The changes as the record of who wrote what says they were made, or null when it cannot prove it.
 *
 * Walking the current text: a baseline character (lane `base`) is the next character of the
 * baseline; a tombstone is the baseline text a writer removed there; any other character was written
 * by its lane's writer. When that reads back the baseline exactly, every removed and written piece
 * has a known writer and a known place in both texts, and the pieces of one edit (the stretch between
 * two baseline characters) are cut where the writer changes. Otherwise (a tombstone without its
 * text, as stored before it was recorded, or a record that no longer matches) nothing is split.
 */
function provenPieces(base: VisibleText, cur: VisibleText, lanes: Lanes): Piece[] | null {
  const n = cur.text.length;
  const removalsAt = new Map<number, Array<{ lane: Lane; text: string; i: number; took?: Lane[] }>>();
  for (let i = 0; i < lanes.tombs.length; i++) {
    const t = lanes.tombs[i]!;
    if (t.text === undefined || t.lane === "base") return null;
    const text = hasMarker(t.text) ? visibleText(t.text).text : t.text;
    if (!text && !t.took?.length) continue;
    const at = visibleAt(cur, t.pos);
    removalsAt.set(at, [...(removalsAt.get(at) ?? []), { lane: t.lane, text, i, ...(t.took?.length ? { took: t.took } : {}) }]);
  }
  const laneAt = laneLookup(lanes);
  const edits: Piece[][] = [];
  let edit: Piece[] = [];
  const take = (key: string, lane: Lane, aLen: number, bLen: number, a: number, b: number, own?: number, took?: Lane[]) => {
    const last = edit[edit.length - 1];
    let x: Piece;
    if (last && last.key === key && last.aTo === a && last.bTo === b) {
      last.aTo += aLen;
      last.bTo += bLen;
      last.lanes!.add(lane);
      x = last;
    } else {
      x = { aFrom: a, aTo: a + aLen, bFrom: b, bTo: b + bLen, key, lanes: new Set([lane]) };
      edit.push(x);
    }
    if (own !== undefined) x.own = [...(x.own ?? []), [own, a, a + aLen]];
    if (took?.length) x.took = new Set([...(x.took ?? []), ...took]);
  };
  let p = 0;
  for (let i = 0; i <= n; i++) {
    for (const r of removalsAt.get(i) ?? []) {
      if (!base.text.startsWith(r.text, p)) return null;
      take(writerKey(r.lane), r.lane, r.text.length, 0, p, i, r.i, r.took);
      p += r.text.length;
    }
    if (i === n) break;
    const lane = laneAt(cur.rawIndex[i]!);
    if (lane === "base") {
      if (base.text[p] !== cur.text[i]) return null;
      if (edit.length) edits.push(edit);
      edit = [];
      p++;
    } else take(writerKey(lane), lane, 0, 1, p, i);
  }
  if (p !== base.text.length) return null;
  if (edit.length) edits.push(edit);
  const out: Piece[] = [];
  let stop = 0;
  edits.forEach((e, k) => {
    const pieces = settleEdit(base.text, cur.text, tainted(e), stop, edits[k + 1]?.[0]!.aFrom ?? base.text.length);
    out.push(...pieces);
    // Where the record of this edit ends, even when the word diff shows it ending earlier ("b w"
    // removed, shown as "wb " removed): the next change is never widened onto text this one removed.
    stop = Math.max(pieces.length ? pieces[pieces.length - 1]!.aTo : 0, e[e.length - 1]!.aTo);
  });
  return out;
}

/**
 * An edit in which one writer removed another's pending text is one piece of both of theirs: the
 * record proves that both wrote there, not which part is whose (R1).
 */
function tainted(e: Piece[]): Piece[] {
  if (!e.some((x) => x.took)) return e;
  const lanes = new Set<Lane>(e.flatMap((x) => [...x.lanes!, ...(x.took ?? [])]));
  const first = e[0]!;
  const last = e[e.length - 1]!;
  return [{ aFrom: first.aFrom, aTo: last.aTo, bFrom: first.bFrom, bTo: last.bTo, key: keyOfSet(lanes), lanes, own: e.flatMap((x) => x.own ?? []), took: new Set(e.flatMap((x) => [...(x.took ?? [])])) }];
}

const WORD = /[\p{L}\p{N}_]/u;

/**
 * One edit of the record, as changes are shown: widened to whole words (the record cuts where the
 * characters differ, "laz" → "sleep" inside "lazy" → "sleepy"; the words around are the baseline's
 * own and the same on both sides), never into the piece before it (`leftStop`, where the last one
 * shown ends) or the next edit (`rightStop`). One writer's edit is one change with all its removals;
 * an edit of several writers keeps its pieces. Every piece is marked cosmetic only when the whole
 * edit is.
 */
function settleEdit(a: string, b: string, e: Piece[], leftStop: number, rightStop: number): Piece[] {
  const first = e[0]!;
  const last = e[e.length - 1]!;
  let { aFrom, bFrom } = first;
  let { aTo, bTo } = last;
  const wordIn = (x: string, at: number) => at >= 0 && at < x.length && WORD.test(x[at]!);
  const innerLeft = () => wordIn(a, aFrom) || wordIn(b, bFrom);
  const innerRight = () => wordIn(a, aTo - 1) || wordIn(b, bTo - 1);
  let left = 0;
  while (aFrom - left > leftStop && wordIn(a, aFrom - left - 1) && innerLeft()) left++;
  let right = 0;
  while (aTo + right < rightStop && wordIn(a, aTo + right) && innerRight()) right++;
  aFrom -= left;
  bFrom -= left;
  aTo += right;
  bTo += right;
  const lanes = new Set(e.flatMap((x) => [...x.lanes!]));
  const cos = hiddenAs(onlyYou(lanes), a, aFrom, aTo, b, bFrom, bTo);
  if (lanes.size === 1) {
    // One writer's edit is one change, as the record holds it: the review shows what the record can
    // decide, so a decision never needs the record rewritten first (round 4, item 6).
    return [{ aFrom, aTo, bFrom, bTo, key: first.key!, lanes, cos, own: e.flatMap((x) => x.own ?? []) }];
  }
  return e.map((x, i) => ({
    ...x,
    ...(i === 0 ? { aFrom, bFrom } : {}),
    ...(i === e.length - 1 ? { aTo, bTo } : {}),
    cos,
  }));
}

// ---- accept / reject ----

/**
 * Replace the raw range [from, to) (first to last visible character of a hunk) by `text` without
 * ever dropping, duplicating or splitting a comment marker. Markers inside the range are re-laid
 * around the new text; each comment keeps its pairing:
 *  - a comment whose markers are both inside wraps the new text (nested, original order);
 *  - a comment that was opened before the range and closes inside it now closes after the new
 *    text (its anchor expands to the end of the replaced span);
 *  - a comment that opens inside the range and closes after it opens after the new text (its
 *    anchor shrinks to what follows the replaced span).
 */
export function replaceKeepingMarkers(raw: string, from: number, to: number, text: string): string {
  if (!hasMarker(raw)) return raw.slice(0, from) + text + raw.slice(to);
  const inside = (t: { from: number; to: number }) => t.from >= from && t.to <= to;
  const fullOpens: string[] = [];
  const fullEnds: string[] = [];
  const type3Ends: string[] = [];
  const type2Opens: string[] = [];
  const strayReplies: string[] = [];
  const comments: Comment[] = parseComments(raw);
  for (const c of comments) {
    const head = c.tokens.filter((t) => t.kind !== "end" && inside(t));
    const endIn = inside(c.end);
    const openIn = inside(c.open);
    const slice = (ts: Array<{ from: number; to: number }>) => ts.map((t) => raw.slice(t.from, t.to)).join("");
    if (!openIn) strayReplies.push(slice(head));
    if (openIn && endIn) {
      fullOpens.push(slice(head));
      fullEnds.unshift(raw.slice(c.end.from, c.end.to));
    } else if (openIn) type2Opens.push(slice(head));
    else if (endIn) type3Ends.push(raw.slice(c.end.from, c.end.to));
  }
  const markers = [...strayReplies, ...fullOpens].join("");
  return raw.slice(0, from) + markers + text + [...fullEnds, ...type3Ends, ...type2Opens].join("") + raw.slice(to);
}

/** Accept: fold the change into the baseline. */
export function acceptInBaseline(baseline: string, c: Change): string {
  return replaceKeepingMarkers(baseline, c.baseFrom, c.baseTo, c.newText);
}

/** Reject: put the old text back into the current document; comment markers keep their pairing (see {@link replaceKeepingMarkers}). */
export function rejectInCurrent(current: string, c: Change): string {
  return replaceKeepingMarkers(current, c.curFrom, c.curTo, c.oldText);
}

/** Document order of a change from its id (`ch12-…` is the 12th), for ties at one place. */
const ordinal = (c: Change): number => Number(/^ch(\d+)-/.exec(c.id)?.[1] ?? 0);

/**
 * Right to left: by place, and at one place (an insertion next to another, or next to a replacement
 * starting there) the later change in the document first, so the earlier one lands in front of it.
 */
function rightToLeft(changes: readonly Change[], at: (c: Change) => number): Change[] {
  return [...changes].sort((x, y) => at(y) - at(x) || ordinal(y) - ordinal(x));
}

/**
 * Reject several changes at once (right to left so offsets stay valid). Changes must come from the
 * same `computeChanges` run.
 */
export function rejectMany(current: string, changes: Change[]): string {
  let out = current;
  for (const c of rightToLeft(changes, (x) => x.curFrom)) out = rejectInCurrent(out, c);
  return out;
}

export function acceptMany(baseline: string, changes: Change[]): string {
  let out = baseline;
  for (const c of rightToLeft(changes, (x) => x.baseFrom)) out = acceptInBaseline(out, c);
  return out;
}

/** A tombstone with the index it had in the record the changes were computed from. */
type Tagged = Tomb & { idx?: number };

/**
 * The tombstones that are change `c`'s own removals: exactly the ones it was computed with (R2).
 * A change made without that (by hand, in a test) owns those inside its range, and those of its
 * writers at its ends.
 */
const ownedBy = (c: Change) => {
  if (c.ownTombs) {
    const own = new Set(c.ownTombs);
    return (t: Tagged) => t.idx !== undefined && own.has(t.idx);
  }
  const keys = new Set((c.writer ?? "").split("+").filter(Boolean));
  return (t: Tomb) => (t.pos > c.curFrom && t.pos < c.curTo) || ((t.pos === c.curFrom || t.pos === c.curTo) && keys.has(writerKey(t.lane)));
};

const tag = (l: Lanes): Lanes => ({ runs: l.runs, tombs: l.tombs.map((t, idx): Tagged => ({ ...t, idx })) });
const untag = (l: Lanes): Lanes => ({ runs: l.runs, tombs: l.tombs.map(({ idx: _, ...t }: Tagged) => t) });

/**
 * Reject with the record kept exact: each change's range is settled on its own, right to left, so
 * the text put back is the baseline's and every other change keeps its writers and its removals (a
 * rejection is never one big replacement that a diff could attribute wholesale). `lanes` must be the
 * record the changes were computed from.
 */
export function rejectWithLanes(current: string, lanes: Lanes, changes: Change[]): { text: string; lanes: Lanes } {
  let text = current;
  let l = tag(lanes);
  for (const c of rightToLeft(changes, (x) => x.curFrom)) {
    const next = rejectInCurrent(text, c);
    l = settleLanes(l, c.curFrom, c.curTo, next.length - text.length + (c.curTo - c.curFrom), ownedBy(c));
    text = next;
  }
  return { text, lanes: untag(l) };
}

/** Accept: the changes' text becomes the baseline's, and their own removals are no one's any more. */
export function acceptWithLanes(baseline: string, lanes: Lanes, changes: Change[]): { baseline: string; lanes: Lanes } {
  let l = tag(lanes);
  for (const c of changes) l = settleLanes(l, c.curFrom, c.curTo, c.curTo - c.curFrom, ownedBy(c));
  return { baseline: acceptMany(baseline, changes), lanes: untag(l) };
}

function nonEmpty(ids: string[]): { agentEdits?: string[] } {
  return ids.length ? { agentEdits: ids } : {};
}

function mixedAuthors(authors: Author[]): { authors?: Author[] } {
  return authors.length > 1 ? { authors } : {};
}

/** Who wrote the text under a lane set (the baseline's own text is nobody's change). */
export function authorsFromLanes(input: Set<Lane>): Author[] {
  // Text written by a commit (or sitting uncommitted on disk) came from outside the editor.
  const found = new Set<Author>();
  for (const l of input) {
    if (l === "base" || l === "unknown") continue;
    found.add(l === "incoming" || isCommitLane(l) ? "incoming" : isAgentLane(l) ? "agent" : "in-app");
  }
  return (["in-app", "agent", "incoming"] as const).filter((a) => found.has(a));
}

/** Resolve a lane set into an origin label. */
export function originFromLanes(input: Set<Lane>): Origin {
  const authors = authorsFromLanes(input);
  return authors.length === 0 ? "in-app" : authors.length > 1 ? "mixed" : authors[0]!;
}
