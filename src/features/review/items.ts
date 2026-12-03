/**
 * What a file has in its review, as one list in the order of the text: pending changes, open
 * proposals, a conflict with the disk, and the comment threads. Pure: the margin's cards, the tags
 * in both views, the review bar's numbers and the "To review" counts are all made from it.
 */
import { parseComments, stripMarkers, type Comment } from "../comments/markers";
import { hasMarker } from "../comments/markerGrammar";
import { contentHash } from "../../lib/hash";
import { moved } from "../proposals/passage";
import type { Proposal } from "../proposals/ipc";
import type { AuditInfo } from "./audit";
import { blockIndex, blocksOf, endOfWords } from "./blocks";
import { computeChanges, type Change } from "./changes";
import type { Entry, LedgerInput } from "./ledger";
import { letterOf } from "./titles";

export interface ConflictState {
  theirs: string;
  at: string;
}

/** A passage a proposal wants to change: the range of the current text and what would stand there. */
export interface ProposalPart {
  from: number;
  to: number;
  oldText: string;
  newText: string;
}

export interface ConflictPassage {
  from: number;
  to: number;
  mine: string;
  theirs: string;
}

export const proposalItemId = (id: string) => `p:${id}`;
export const commentItemId = (id: string) => `c:${id}`;
export const CONFLICT_ID = "conflict";

export const commentKey = (c: Pick<Comment, "author" | "time" | "body">) => contentHash(`${c.author ?? ""}\u0000${c.time ?? ""}\u0000${c.body}`);

/**
 * Where a proposal's part stands in the text: whole blocks put in belong behind the words before
 * them (not at the start of the block that follows), anything else at its own range.
 */
export function partPlace(text: string, part: ProposalPart): { from: number; to: number } {
  const blocks = !part.oldText && /^\s|\n\s*$/.test(part.newText);
  const after = blocks ? endOfWords(text, 0, part.from) : 0;
  if (after > 0) return { from: after, to: after };
  return { from: part.from, to: Math.max(part.from, endOfWords(text, part.from, part.to)) };
}

const proposalCache = new WeakMap<Proposal, { text: string; parts: ProposalPart[] }>();

/** Where in `text` a proposal wants to change what. Empty for one that is out of date. */
export function proposalParts(p: Proposal, text: string): ProposalPart[] {
  if (p.status !== "pending") return [];
  const hit = proposalCache.get(p);
  if (hit && hit.text === text) return hit.parts;
  const parts = computeChanges({ baseline: p.base_text, current: p.proposed_text, granularity: "sentence" }).changes.map((c) => {
    const from = moved(p.base_text, text, c.baseFrom);
    const to = Math.max(from, moved(p.base_text, text, c.baseTo));
    return { from, to, oldText: c.oldText, newText: c.newText };
  });
  proposalCache.set(p, { text, parts });
  return parts;
}

let conflictCache: { ours: string; theirs: string; passage: ConflictPassage } | null = null;

/** The blocks both sides disagree about, as one passage of the editor's text and the disk's. */
export function conflictPassage(ours: string, theirs: string): ConflictPassage {
  if (conflictCache && conflictCache.ours === ours && conflictCache.theirs === theirs) return conflictCache.passage;
  const { changes } = computeChanges({ baseline: ours, current: theirs, granularity: "block" });
  let passage: ConflictPassage = { from: 0, to: 0, mine: "", theirs: "" };
  if (changes.length) {
    const first = changes[0]!;
    const last = changes[changes.length - 1]!;
    const span = (text: string, a: number, b: number) => {
      const blocks = blocksOf(text);
      if (!blocks.length) return { from: 0, to: text.length };
      const i = blockIndex(blocks, a);
      const j = blockIndex(blocks, Math.max(a, b - 1));
      return { from: blocks[i]!.from, to: Math.max(blocks[j]!.to, Math.min(text.length, b)) };
    };
    const m = span(ours, first.baseFrom, last.baseTo);
    const t = span(theirs, first.curFrom, last.curTo);
    passage = { ...m, mine: stripMarkers(ours.slice(m.from, m.to)), theirs: stripMarkers(theirs.slice(t.from, t.to)) };
  }
  conflictCache = { ours, theirs, passage };
  return passage;
}

export interface Sources {
  text: string;
  changes: readonly Change[];
  proposals: readonly Proposal[];
  conflict: ConflictState | null;
  /** Audit mode: who committed what the changes hold. */
  audit?: AuditInfo | null;
}

export interface Located {
  inputs: LedgerInput[];
  comments: Comment[];
}

/** The ledger's view of a file: every item with what identifies it, in document order. */
export function ledgerInputs({ text, changes, proposals, conflict, audit }: Sources): Located {
  const comments = hasMarker(text) ? parseComments(text) : [];
  const inputs: LedgerInput[] = [];
  for (const c of changes) inputs.push({ id: c.id, kind: "change", letter: letterOf(c, audit), committed: !!audit && !!c.attribution?.commits.length, key: "", oldText: c.oldText, newText: c.newText, pos: c.curFrom, base: c.baseFrom });
  for (const p of proposals) {
    const first = proposalParts(p, text)[0];
    const pos = first ? partPlace(text, first).from : text.length;
    inputs.push({ id: proposalItemId(p.id), kind: "proposal", letter: "P", key: p.id, oldText: "", newText: "", pos });
  }
  if (conflict) inputs.push({ id: CONFLICT_ID, kind: "conflict", letter: "X", key: conflict.at, oldText: "", newText: "", pos: conflictPassage(text, conflict.theirs).from });
  for (const c of comments) inputs.push({ id: commentItemId(c.id), kind: "comment", letter: "C", key: commentKey(c), oldText: "", newText: c.body, pos: c.anchorFrom });
  inputs.sort((a, b) => a.pos - b.pos || (a.kind === "comment" ? -1 : 1) - (b.kind === "comment" ? -1 : 1));
  return { inputs, comments };
}

interface Base {
  id: string;
  tag: string;
  entry: Entry;
  from: number;
  to: number;
}
export type ReviewItem =
  | (Base & { kind: "change"; change: Change })
  | (Base & { kind: "proposal"; proposal: Proposal; parts: ProposalPart[] })
  | (Base & { kind: "conflict"; passage: ConflictPassage })
  | (Base & { kind: "comment"; comment: Comment });

export type ItemKind = ReviewItem["kind"];

/** The items with their tags, in document order. An item the ledger has not numbered yet is left out. */
export function reviewItems(sources: Sources, byId: Readonly<Record<string, Entry>>): ReviewItem[] {
  const { inputs, comments } = ledgerInputs(sources);
  const out: ReviewItem[] = [];
  const tag = (e: Entry) => (e.kind === "conflict" ? "conflict" : `${e.letter}${e.n}`);
  for (const input of inputs) {
    const entry = byId[input.id];
    if (!entry) continue;
    const base = { id: input.id, tag: tag(entry), entry };
    if (input.kind === "change") {
      const change = sources.changes.find((c) => c.id === input.id)!;
      out.push({ ...base, kind: "change", change, from: change.curFrom, to: change.curTo });
    } else if (input.kind === "proposal") {
      const proposal = sources.proposals.find((p) => proposalItemId(p.id) === input.id)!;
      const parts = proposalParts(proposal, sources.text);
      out.push({ ...base, kind: "proposal", proposal, parts, from: input.pos, to: parts[0] ? partPlace(sources.text, parts[0]).to : input.pos });
    } else if (input.kind === "conflict") {
      const passage = conflictPassage(sources.text, sources.conflict!.theirs);
      out.push({ ...base, kind: "conflict", passage, from: passage.from, to: passage.to });
    } else {
      const comment = comments.find((c) => commentItemId(c.id) === input.id)!;
      out.push({ ...base, kind: "comment", comment, from: comment.anchorFrom, to: comment.anchorTo });
    }
  }
  return out;
}
