/**
 * The words the review UI uses (M7): who changed something (You / Agent / Outside AMark and their
 * combinations), what kind of change it is, and how a change is shown in a list. Ids, kinds and the
 * internal origin names stay in tooltips and in the agent-facing commands.
 */
import type { Author, Change, Origin } from "./changes";
import { ANY_TOKEN } from "../comments/markerGrammar";

const WORD: Record<Author, string> = { "in-app": "You", agent: "Agent", incoming: "Outside AMark" };

/**
 * Who wrote a change, in words. A change the record cannot prove (`unproven`) is never "You" (R1):
 * its writer is not known. A "mixed" change without its authors is "More than one writer".
 */
export function originLabel(c: { origin: Origin; authors?: Author[]; unproven?: true }): string {
  if (c.unproven) return UNKNOWN;
  if (c.origin !== "mixed") return WORD[c.origin];
  if (!c.authors || c.authors.length < 2) return "More than one writer";
  return c.authors.map((a, i) => (i === 0 ? WORD[a] : a === "agent" ? "agent" : "outside AMark")).join(" + ");
}

const UNKNOWN = "Writer not known";

export function originHint(c: { origin: Origin; authors?: Author[]; unproven?: true }): string {
  if (c.unproven) return "AMark's record cannot prove who wrote this (it was stored by an older version, or no longer matches the text): it may be yours, the agent's or from outside AMark.";
  switch (c.origin) {
    case "in-app":
      return "Written by you in AMark";
    case "agent":
      return "Written by the agent in AMark";
    case "incoming":
      return "Changed outside AMark (another program, or a git commit)";
    default:
      return `Written by more than one: ${originLabel(c)}`;
  }
}

/** The class suffix of the colour and underline of an origin (`rv-badge-*`, `am-ins-*`). */
export function originClass(c: { origin: Origin }): "app" | "agent" | "incoming" | "mixed" {
  return c.origin === "incoming" ? "incoming" : c.origin === "agent" ? "agent" : c.origin === "mixed" ? "mixed" : "app";
}

const MARKERS = new RegExp(ANY_TOKEN, "g");

/** A list bullet or number, heading marks or a quote mark at the start of a line. */
const BLOCK_SYNTAX = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|>[ \t]?)/gm;

/**
 * Removed text without the syntax that starts its lines: where a removal crosses into the next list
 * item, "- " is the item's bullet, which is still there. The first line counts only when the text is
 * whole lines (it ends with a line break), else it starts inside a line.
 */
function withoutBlockSyntax(text: string): string {
  if (!text.includes("\n")) return text;
  const whole = /\n[ \t]*$/.test(text);
  const firstEnd = text.indexOf("\n");
  const head = whole ? text.slice(0, firstEnd).replace(BLOCK_SYNTAX, "") : text.slice(0, firstEnd);
  return head + text.slice(firstEnd).replace(BLOCK_SYNTAX, "");
}

/**
 * Text without the line breaks at its ends (`leading` keeps the ones in front: in the text itself
 * they say that a break was removed), the ones inside shown as ⏎; "" when only white space is left.
 */
export function trimmedPreview(text: string, leading = false, max = 300): string {
  let core = withoutBlockSyntax(text.replace(MARKERS, "")).replace(/(?:\r?\n[ \t]*)+$/, "");
  if (!leading) core = core.replace(/^(?:[ \t]*\r?\n)+/, "");
  if (core.trim() === "") return "";
  const one = core.replace(/\s*\r?\n\s*/g, " ⏎ ");
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export interface Parts {
  /** Removed text, "" for none. */
  del: string;
  /** Added text, "" for none. */
  ins: string;
  kind: "Added" | "Removed" | "Replaced" | "Spacing";
}

/** What a change did, ready to show: a removal that leaves only line breaks behind is a removal. */
export function changeParts(c: Pick<Change, "oldText" | "newText">, clean: (s: string) => string = (s) => s): Parts {
  const del = trimmedPreview(clean(c.oldText));
  const ins = trimmedPreview(clean(c.newText));
  return { del, ins, kind: del && ins ? "Replaced" : del ? "Removed" : ins ? "Added" : "Spacing" };
}

/** Author names that are coding agents, as commits and their trailers write them. */
const AGENT_NAME = /^(claude|claude code|codex|copilot|github copilot|cursor|gemini|devin|aider)\b|[-_ ]agent\b/i;

export const isAgentName = (name: string): boolean => AGENT_NAME.test(name.trim());

/** A commit's co-authors split in two: people (who stay in the byline) and agents (who get a mark). */
export function splitCoauthors(coauthors: string[]): { people: string[]; agents: string[] } {
  return { people: coauthors.filter((n) => !isAgentName(n)), agents: coauthors.filter(isAgentName) };
}
