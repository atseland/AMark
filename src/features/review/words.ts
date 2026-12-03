/**
 * The words the review UI uses (M7): who changed something (You / Agent / Outside AMark and their
 * combinations), what kind of change it is, and how a change is shown in a list. Ids, kinds and the
 * internal origin names stay in tooltips and in the agent-facing commands.
 */
import type { Author, Change, Origin } from "./changes";
import { ANY_TOKEN } from "../comments/markerGrammar";

const WORD: Record<Author, string> = { "in-app": "You", agent: "Agent", incoming: "Outside AMark" };

export function originLabel(c: { origin: Origin; authors?: Author[] }): string {
  if (c.origin !== "mixed") return WORD[c.origin];
  const parts = c.authors && c.authors.length > 1 ? c.authors : (["in-app", "agent"] as Author[]);
  return parts.map((a, i) => (i === 0 ? WORD[a] : a === "agent" ? "agent" : "outside AMark")).join(" + ");
}

export function originHint(c: { origin: Origin; authors?: Author[] }): string {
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

/**
 * Text without the line breaks at its ends (`leading` keeps the ones in front: in the text itself
 * they say that a break was removed), the ones inside shown as ⏎; "" when only white space is left.
 */
export function trimmedPreview(text: string, leading = false, max = 300): string {
  let core = text.replace(MARKERS, "").replace(/(?:\r?\n[ \t]*)+$/, "");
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

/** Co-author names that are coding agents, as their commit trailers write them. */
const AGENT_NAME = /^(claude|claude code|codex|copilot|github copilot|cursor|gemini|devin|aider)\b/i;

export const isAgentName = (name: string): boolean => AGENT_NAME.test(name.trim());

/** A commit's co-authors split in two: people (who stay in the byline) and agents (who get a mark). */
export function splitCoauthors(coauthors: string[]): { people: string[]; agents: string[] } {
  return { people: coauthors.filter((n) => !isAgentName(n)), agents: coauthors.filter(isAgentName) };
}
