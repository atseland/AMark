/** Where a citation stands in its document, in words a card can show. Pure. */
import type { ScannedCitation } from "./citations";

/** A line of Markdown as the words on it: block markers, references and emphasis taken off. */
function plain(line: string): string {
  return line
    .replace(/\[\^[^\]]*\]/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)?/, "")
    .replace(/(\*\*|__|`|~~)/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

/** The sentence a reference at `at` stands behind (or in): what the citation is cited for. */
export function citedSentence(text: string, at: number, max = 240): string {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  const line = text.slice(from, end < 0 ? text.length : end);
  // Sentences of the line, each with the references that follow its full stop.
  const parts: Array<{ to: number; words: string }> = [];
  const stop = /[.!?]["”’)]*(?:\[\^[^\]]*\])*(?=\s+|$)/g;
  let start = 0;
  for (let m = stop.exec(line); m; m = stop.exec(line)) {
    const to = m.index + m[0].length;
    parts.push({ to, words: line.slice(start, to) });
    start = to;
  }
  if (start < line.length) parts.push({ to: line.length, words: line.slice(start) });
  const rel = at - from;
  const found = parts.find((p) => rel < p.to) ?? parts[parts.length - 1];
  const words = plain(found?.words ?? line);
  return words.length > max ? `${words.slice(0, max).trimEnd()}…` : words;
}

/** The headings above the positions `at`, in order and each once; "" for text before the first. */
export function headingsAt(text: string, positions: readonly number[]): string[] {
  const headings: Array<{ from: number; title: string }> = [];
  let fence: string | null = null;
  let pos = 0;
  for (const line of text.split("\n")) {
    const mark = /^\s{0,3}(```+|~~~+)/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark[0]!;
      else if (mark[0] === fence) fence = null;
    } else if (!fence) {
      const h = /^\s{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?\s*$/.exec(line);
      if (h) headings.push({ from: pos, title: plain(h[1]!) });
    }
    pos += line.length + 1;
  }
  const out: string[] = [];
  for (const at of positions) {
    const title = [...headings].reverse().find((h) => h.from <= at)?.title ?? "";
    if (!out.includes(title)) out.push(title);
  }
  return out;
}

const list = (names: string[]) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/** "Cited once, in Precedence." */
export function citedWords(text: string, c: Pick<ScannedCitation, "refs">): string {
  const n = c.refs.length;
  if (!n) return "Not referenced in the text.";
  const times = n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
  const names = headingsAt(
    text,
    c.refs.map((r) => r.from),
  ).filter(Boolean);
  return `Cited ${times}${names.length ? `, in ${list(names)}` : ""}.`;
}

/** The local calendar day of the capture: when the page was accessed. */
export function accessDate(iso: string, now: Date = new Date()): string {
  const parsed = new Date(iso);
  const d = Number.isNaN(parsed.getTime()) ? now : parsed;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
