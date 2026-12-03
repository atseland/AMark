/**
 * Citations as a reader sees them, for diffs and lists: the `amark-cite` bookkeeping comment and the
 * random labels are left out, a reference is its number and a footnote is "[1] Title: “quote”".
 * Display only; nothing here ever goes back into a document.
 */
const LABEL = /\[\^(amark-[0-9a-f]{8})\]/gi;
const DEFINITION = /^((?: {0,3}> ?)* {0,3})\[\^(amark-[0-9a-f]{8})\]:[ \t]*(.*)$/gim;
const LINK_AND_DATE = /^\[((?:\\.|[^\]\\])*)\]\((?:[^()\s]|\([^()\s]*\))*(?:[ \t]+"[^"]*")?\),?[ \t]*(?:accessed:?[ \t]+\d{4}-\d{2}-\d{2}:?)?[ \t]*/i;
const COMMENT = /[ \t]*<!--\s*amark-cite\s+\{[^]*?\}\s*-->/g;

/** Numbers for the labels, in the order of their first appearance in `texts` (the first text first). */
export function labelNumbers(...texts: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of texts) {
    for (const m of t.matchAll(LABEL)) {
      const k = m[1]!.toLowerCase();
      if (!out.has(k)) out.set(k, out.size + 1);
    }
  }
  return out;
}

export function readableCitations(text: string, numbers: Map<string, number> = labelNumbers(text)): string {
  const n = (label: string) => `[${numbers.get(label.toLowerCase()) ?? "source"}]`;
  return text
    .replace(DEFINITION, (_m, lead: string, label: string, body: string) => {
      const link = LINK_AND_DATE.exec(body);
      const rest = link ? `${link[1]!.replace(/\\(.)/g, "$1")}: ${body.slice(link[0].length)}` : body;
      return `${lead}${n(label)} ${rest}`;
    })
    .replace(LABEL, (_m, label: string) => n(label))
    .replace(COMMENT, "");
}

/** Both sides of a diff, numbered alike (as the new text numbers them). */
export function readablePair(from: string, to: string): [string, string] {
  const numbers = labelNumbers(to, from);
  return [readableCitations(from, numbers), readableCitations(to, numbers)];
}
