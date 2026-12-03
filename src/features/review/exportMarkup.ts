/**
 * Track-changes source for the exporter (features/export/trackChanges.ts): the document text with
 * `<!--amark-ins-->…<!--amark-end-ins-->` around every pending insertion and
 * `<!--amark-del-->…<!--amark-end-del-->` around the text that was removed, for the changes of
 * the review baseline. When the author is known the opening marker carries it as JSON. Cosmetic-only differences are left as plain current text.
 */
import { changeEnd, changeOpen, type ChangeKind } from "../comments/markerGrammar";
import { commitByline, EARLIER, type AuditInfo } from "./audit";
import type { Change } from "./changes";

export const INS = changeOpen("ins");
export const END_INS = changeEnd("ins");
export const DEL = changeOpen("del");
export const END_DEL = changeEnd("del");

/** Who made a tracked change, as far as AMark knows. */
export interface ChangeAuthor {
  author?: string;
  /** ISO 8601. */
  time?: string;
}

/** Audit files: the newest commit that wrote the change. An agent's edit: the agent. Otherwise unknown. */
export function changeAuthor(c: Pick<Change, "origin" | "attribution">, audit: Pick<AuditInfo, "commits"> | null): ChangeAuthor | null {
  const a = c.attribution;
  if (a && audit && !a.uncommitted) {
    const commit = [...audit.commits].reverse().find((x) => x.hash !== EARLIER && a.commits.includes(x.hash));
    if (commit) return { author: commitByline(commit), time: commit.date };
  }
  return c.origin === "agent" ? { author: "AMark agent" } : null;
}

/** `<!--amark-ins-->`, with the author and time as JSON when known (as comment markers carry them). */
function opening(kind: ChangeKind, who: ChangeAuthor | null): string {
  if (!who?.author && !who?.time) return kind === "ins" ? INS : DEL;
  // `<`, `>` and `@` are escaped so the JSON can not end the HTML comment.
  const json = JSON.stringify({ author: who.author, time: who.time }).replace(/[<>@]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  return changeOpen(kind, json);
}

/** `current` marked up for `changes` (as computed against `current`). Null when nothing is pending. */
export function markupChanges(current: string, changes: Change[], authorOf: (c: Change) => ChangeAuthor | null = () => null): string | null {
  if (changes.length === 0) return null;
  let out = "";
  let pos = 0;
  for (const c of [...changes].sort((a, b) => a.curFrom - b.curFrom)) {
    if (c.curFrom < pos) continue; // overlapping ranges cannot happen for one computeChanges run
    out += current.slice(pos, c.curFrom);
    const who = authorOf(c);
    if (c.oldText) out += `${opening("del", who)}${c.oldText}${END_DEL}`;
    if (c.curTo > c.curFrom) out += `${opening("ins", who)}${current.slice(c.curFrom, c.curTo)}${END_INS}`;
    pos = c.curTo;
  }
  return out + current.slice(pos);
}
