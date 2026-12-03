/**
 * The short words of a review item: a card's title ("Replaced rule", "Inserted 3 words"), the
 * accessible name of its tag ("Agent change 3, replaced text") and what is announced when the
 * review moves to it ("Change 3 of 10, Agent, replaced rule"). Pure.
 */
import { stripMarkers } from "../comments/markers";
import type { AuditInfo } from "./audit";
import type { Block } from "./blocks";
import type { Change } from "./changes";
import type { Letter } from "./ledger";
import { isAgentName } from "./words";

/**
 * Who a tag's letter stands for, decided once when the item is first numbered. In an audit file the
 * commits that wrote the text say it: an agent as author or co-author is the agent's, the user's own
 * rejection commit theirs; anything else came from outside.
 */
export function letterOf(c: Pick<Change, "origin" | "authors" | "attribution">, audit?: Pick<AuditInfo, "commits"> | null): Letter {
  const named = c.attribution?.commits.map((h) => audit?.commits.find((x) => x.hash === h)).filter((x) => !!x) ?? [];
  if (named.some((x) => !x.own && [x.author, ...x.coauthors].some(isAgentName))) return "A";
  if (named.length && named.every((x) => x.own)) return "Y";
  if (c.origin === "agent") return "A";
  if (c.origin === "incoming") return "O";
  if (c.origin === "mixed") return c.authors?.includes("agent") === false ? "O" : "A";
  return "Y";
}

export const LETTER_WORDS: Record<Letter, string> = { A: "Agent", Y: "You", O: "Outside AMark", C: "Comment", P: "Proposal", X: "Conflict" };

/** The CSS suffix of a letter's colour and line style (`am-tag-agent`, ...). */
export const letterClass = (l: Letter): "agent" | "app" | "incoming" | "comment" | "conflict" =>
  l === "A" || l === "P" ? "agent" : l === "Y" ? "app" : l === "O" ? "incoming" : l === "C" ? "comment" : "conflict";

const RFC = /\b(MUST|SHOULD|MAY|SHALL|NEVER)\b/;
const words = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const clean = (s: string) => stripMarkers(s).replace(/<!--[\s\S]*?-->/g, "");
const sentence = (s: string) => /[.!?…]["')\]]*$/.test(s.trim());

export type Verb = "inserted" | "deleted" | "replaced" | "changed";

export const verbOf = (c: Pick<Change, "oldText" | "newText">): Verb => {
  const a = clean(c.oldText).trim();
  const b = clean(c.newText).trim();
  return a && b ? "replaced" : a ? "deleted" : b ? "inserted" : "changed";
};

/** Does the text cover its block whole (list markers and heading signs aside)? */
function covers(c: Pick<Change, "curFrom" | "curTo">, block: Block | undefined): boolean {
  return !!block && c.curFrom <= block.from + 8 && c.curTo >= block.to;
}

/** The card's title. `block`: the block of the current text the change starts in. */
export function changeTitle(c: Pick<Change, "oldText" | "newText" | "curFrom" | "curTo">, block?: Block): string {
  const was = clean(c.oldText).trim();
  const now = clean(c.newText).trim();
  const verb = verbOf(c);
  if (verb === "changed") return "Changed spacing";
  const rule = block?.kind === "item" && (RFC.test(now) || RFC.test(was));
  const question = (s: string) => s.endsWith("?");
  if (verb === "replaced") {
    if (block?.kind === "heading") return "Renamed heading";
    if (block?.kind === "front") return "Changed front matter";
    if (question(was) && question(now)) return "Rewrote question";
    if (rule) return "Replaced rule";
    return "Replaced text";
  }
  const text = verb === "inserted" ? now : was;
  const done = verb === "inserted" ? "Added" : "Deleted";
  if (verb === "inserted" && covers(c, block)) {
    const kind = block!.kind === "item" ? (rule ? "rule" : "item") : block!.kind === "heading" ? "heading" : block!.kind === "code" ? "code block" : block!.kind === "table" ? "table" : "paragraph";
    return `Added ${kind}`;
  }
  const n = words(text);
  if (sentence(text) && n > 2) return `${done} sentence`;
  if (verb === "inserted" && /^[,;:–—]/.test(text)) return "Added clause";
  if (n === 0) return verb === "inserted" ? "Inserted punctuation" : "Deleted punctuation";
  return `${verb === "inserted" ? "Inserted" : "Deleted"} ${n} ${n === 1 ? "word" : "words"}`;
}

/** "Agent change 3, replaced text": the name of a change's tag. */
export function changeName(letter: Letter, n: number, c: Pick<Change, "oldText" | "newText" | "origin">): string {
  const who = letter === "A" ? "Agent change" : letter === "Y" ? "Your change" : "Outside AMark change";
  const also = c.origin === "mixed" ? ", written by more than one" : "";
  const verb = verbOf(c);
  return `${who} ${n}, ${verb === "changed" ? "changed spacing" : `${verb} text`}${also}`;
}

/** "Change 3 of 10, Agent, replaced rule". */
export function positionWords(at: number, total: number, who: string, title: string, noun = "Change"): string {
  return `${noun} ${at} of ${total}, ${who}, ${title.charAt(0).toLowerCase()}${title.slice(1)}`;
}
