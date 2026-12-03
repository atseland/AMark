/** Agent errors as sentences; what the CLI actually said stays behind "Details". */

const KNOWN: Array<[RegExp, string]> = [
  [/overloaded|API Error:? 529/i, "Claude is overloaded right now. Try again in a moment."],
  [/rate.?limit|API Error:? 429/i, "Too many requests in a short time. Wait a moment, then try again."],
  [/usage limit|credit balance|quota/i, "You have reached the usage limit of your Claude plan or account."],
  [/authentication_error|invalid (x-)?api.?key|not logged in|please run \/login|oauth token|API Error:? 40[13]/i, "Claude Code could not sign in. Run `claude auth login` in a terminal, then try again."],
  [/prompt is too long|context (window|length)|too many tokens/i, "This chat has grown too long for the model. Start a new chat."],
  [/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|fetch failed|connection error|network error/i, "Claude could not be reached. Check your internet connection, then try again."],
  [/API Error:? 5\d\d/i, "Claude's service had a problem. Try again in a moment."],
  [/^The agent process ended unexpectedly/, "The agent stopped unexpectedly. Try again."],
];

export function friendlyError(raw: string): { message: string; details: string | null } {
  const text = raw.trim();
  const known = KNOWN.find(([re]) => re.test(text));
  if (known) return { message: known[1], details: text };
  // Our own sentences are short and plain; anything long or machine-shaped is detail.
  if (text.length <= 220 && !/[{}]|\n/.test(text)) return { message: text || "The agent stopped with an error.", details: null };
  return { message: "The agent ran into a problem.", details: text };
}
