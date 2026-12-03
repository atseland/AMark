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
import { diffText, type Hunk } from "./diff";
import { isAgentLane, isCommitLane, type Lane } from "./lanes";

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
}

const SENTENCE_END = /[.!?…]["')\]]*\s|\n/;

export function groupHunks(vb: string, hunks: Hunk[], granularity: Granularity): Hunk[] {
  const out: Hunk[] = [];
  for (const h of hunks) {
    const last = out[out.length - 1];
    if (last) {
      const gap = vb.slice(last.aTo, h.aFrom);
      let merge = gap.trim() === "" && !gap.includes("\n\n");
      if (!merge && granularity === "sentence") merge = !SENTENCE_END.test(gap) && gap.length < 200;
      if (!merge && granularity === "block") merge = !/\n\s*\n/.test(gap);
      if (merge) {
        last.aTo = h.aTo;
        last.bTo = h.bTo;
        continue;
      }
    }
    out.push({ ...h });
  }
  return out;
}

/** Normalise Markdown syntax noise so formatting-only differences compare equal. */
export function normalizeCosmetic(s: string): string {
  return s
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/[*_`~\\#>[\]()!|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const PUNCT_ONLY = /^[\s*_`~\\#>\-+]*$/;

export function isCosmetic(oldText: string, newText: string): boolean {
  if (PUNCT_ONLY.test(oldText) && PUNCT_ONLY.test(newText)) return true;
  return normalizeCosmetic(oldText) === normalizeCosmetic(newText);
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
}

export interface Computed {
  changes: Change[];
  /** Every difference was cosmetic or there is none. */
  identical: boolean;
  /** Visible texts, kept for callers that need them. */
  base: VisibleText;
  cur: VisibleText;
}

export function computeChanges({ baseline, current, granularity = "sentence", originOf, attributeOf, agentEditsOf, authorsOf }: ComputeInput): Computed {
  const base = visibleText(baseline);
  const cur = visibleText(current);
  const hunks = groupHunks(base.text, diffText(base.text, cur.text), granularity);
  const changes: Change[] = [];
  for (const h of hunks) {
    const oldText = base.text.slice(h.aFrom, h.aTo);
    const newText = cur.text.slice(h.bFrom, h.bTo);
    const cosmetic = isCosmetic(oldText, newText);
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
    changes.push({
      id: "",
      kind: oldText === "" ? "insert" : newText === "" ? "delete" : "replace",
      curFrom: cr.from,
      curTo: cr.to,
      baseFrom: br.from,
      baseTo: br.to,
      oldText,
      newText,
      origin: originOf ? originOf(cr.from, cr.to, slide) : "in-app",
      ...(attributeOf ? { attribution: attributeOf(cr.from, cr.to, slide) } : {}),
      ...(agentEditsOf ? nonEmpty(agentEditsOf(cr.from, cr.to, slide)) : {}),
      ...(authorsOf ? mixedAuthors(authorsOf(cr.from, cr.to, slide)) : {}),
      cosmetic,
    });
  }
  const shown = changes.filter((c) => !c.cosmetic);
  shown.forEach((c, i) => (c.id = `ch${i + 1}-${contentHash(`${c.oldText}\u0000${c.newText}\u0000${c.curFrom}:${c.baseFrom}`).slice(0, 6)}`));
  return { changes: shown, identical: changes.length === 0, base, cur };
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

/**
 * Reject several changes at once (right to left so offsets stay valid). Changes must come from the
 * same `computeChanges` run.
 */
export function rejectMany(current: string, changes: Change[]): string {
  let out = current;
  for (const c of [...changes].sort((x, y) => y.curFrom - x.curFrom)) out = rejectInCurrent(out, c);
  return out;
}

export function acceptMany(baseline: string, changes: Change[]): string {
  let out = baseline;
  for (const c of [...changes].sort((x, y) => y.baseFrom - x.baseFrom)) out = acceptInBaseline(out, c);
  return out;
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
    if (l === "base") continue;
    found.add(l === "incoming" || isCommitLane(l) ? "incoming" : isAgentLane(l) ? "agent" : "in-app");
  }
  return (["in-app", "agent", "incoming"] as const).filter((a) => found.has(a));
}

/** Resolve a lane set into an origin label. */
export function originFromLanes(input: Set<Lane>): Origin {
  const authors = authorsFromLanes(input);
  return authors.length === 0 ? "in-app" : authors.length > 1 ? "mixed" : authors[0]!;
}
