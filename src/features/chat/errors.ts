/** Agent errors as sentences; what the CLI actually said stays behind "Details". */
import { CLAUDE, signInAlso } from "./agents";
import type { AgentInfo } from "./types";

// Claude Code's 401, Codex's "unauthorized" and an ACP agent's "authentication required".
const SIGN_IN = /authentication_error|invalid (x-)?api.?key|not logged in|not signed in|please run \/login|oauth token|API Error:? 40[13]/i;

/** The agent could not run because nobody is signed in to it. */
export const signInProblem = (raw: string): boolean => SIGN_IN.test(raw);

const KNOWN: Array<[RegExp, (agent: AgentInfo) => string]> = [
  [/overloaded|API Error:? 529/i, (a) => `${a.name} is overloaded right now. Try again in a moment.`],
  [/rate.?limit|API Error:? 429/i, () => "Too many requests in a short time. Wait a moment, then try again."],
  [/usage limit|credit balance|quota/i, (a) => `You have reached the usage limit of your ${a.name} plan or account.`],
  // One sentence for every agent.
  [
    SIGN_IN,
    (a) => `${a.product} could not sign in. Run \`${a.loginCommand}\` in a terminal${signInAlso(a.id) ? `, or ${signInAlso(a.id)}` : ""}, then try again.`,
  ],
  [/prompt is too long|context (window|length)|too many tokens/i, () => "This chat has grown too long for the model. Start a new chat."],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|fetch failed|connection error|network error/i, (a) => `${a.name} could not be reached. Check your internet connection, then try again.`],
  [/API Error:? 5\d\d/i, (a) => `${a.name}'s service had a problem. Try again in a moment.`],
  [/^The agent process ended unexpectedly/, () => "The agent stopped unexpectedly. Try again."],
];

export function friendlyError(raw: string, agent: AgentInfo = CLAUDE): { message: string; details: string | null } {
  const text = raw.trim();
  const known = KNOWN.find(([re]) => re.test(text));
  if (known) return { message: known[1](agent), details: text };
  // Our own sentences are short and plain; anything long or machine-shaped is detail.
  if (text.length <= 220 && !/[{}]|\n/.test(text)) return { message: text || "The agent stopped with an error.", details: null };
  return { message: "The agent ran into a problem.", details: text };
}
