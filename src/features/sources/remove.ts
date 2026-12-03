/** Taking a citation out of the text: its references and its footnote. */
import { scanCitations } from "./citations";

/** `text` without the citation labelled `label`; unchanged when there is none. */
export function removeCitation(text: string, label: string): string {
  const c = scanCitations(text).find((x) => x.label === label);
  if (!c) return text;
  let from = c.def.from;
  let to = c.def.to;
  if (text[to] === "\r") to++;
  if (text[to] === "\n") to++;
  // The blank line that set the footnote apart goes with it, unless text follows right after.
  const rest = text.slice(to);
  if (rest === "" || /^\r?\n/.test(rest)) {
    const blank = /\r?\n(?=\r?\n$)/.exec(text.slice(0, from));
    if (blank) from -= blank[0].length;
  }
  const cuts = [...c.refs.filter((r) => r.to <= from || r.from >= to), { from, to }].sort((a, b) => b.from - a.from);
  let out = text;
  for (const r of cuts) out = out.slice(0, r.from) + out.slice(r.to);
  return out;
}
