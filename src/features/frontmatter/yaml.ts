/** Front matter text helpers (the block `splitFrontMatter` cuts off the top of a document). */
import { parseDocument } from "yaml";
import { splitFrontMatter } from "../editor/fidelity";

export interface FrontParts {
  /** BOM (if any) and the opening `---` line with its line break. */
  open: string;
  /** The YAML between the delimiters, always with `\n` line breaks. */
  yaml: string;
  /** The closing delimiter line (`---` or `...`) with whatever followed it. */
  close: string;
  eol: "\n" | "\r\n";
}

/** Cuts the delimiters off a front matter block as returned by `splitFrontMatter`; null when `front` is not a block. */
export function frontParts(front: string): FrontParts | null {
  if (!front.replace(/^\uFEFF/, "").startsWith("---")) return null;
  const eol = front.includes("\r\n") ? "\r\n" : "\n";
  const lines = front.split(/(?<=\n)/);
  if (lines.length < 2) return null;
  const open = lines[0]!;
  const close = lines[lines.length - 1]!;
  const yaml = lines.slice(1, -1).join("").replace(/\r\n/g, "\n").replace(/\n$/, "");
  return { open, yaml, close: /\n$/.test(close) ? close : close + eol, eol };
}

/**
 * Rebuilds the block with new YAML text. The text is kept exactly (`frontParts` already took the
 * line break before the closing delimiter off, so exactly one is put back); trailing blank lines
 * are content, for instance the lines a final `key: |+` block scalar keeps.
 */
export function joinFront(p: FrontParts, yaml: string): string {
  const inner = yaml === "" ? "" : yaml.replace(/\n/g, p.eol) + p.eol;
  return p.open + inner + p.close;
}

/** A YAML syntax message ("line 3: ...") or null when the text parses. */
export function validateYaml(text: string): string | null {
  const doc = parseDocument(text, { prettyErrors: true });
  const e = doc.errors[0];
  if (!e) return null;
  const line = e.linePos?.[0]?.line;
  return `${line ? `Line ${line}: ` : ""}${e.message.split("\n")[0]!.replace(/ at line \d+, column \d+:?/, "")}`;
}

export function hasFrontMatter(text: string): boolean {
  return splitFrontMatter(text).front.replace(/^\uFEFF/, "") !== "";
}

/** Text without its leading front matter block (unchanged when there is none). */
export function stripFrontMatter(text: string): string {
  const { front, body } = splitFrontMatter(text);
  return front.replace(/^\uFEFF/, "") === "" ? text : body.replace(/^(\r?\n)+/, "");
}

/** A one-line summary for the collapsed bar: the title, else the first key. */
/** The collapsed front matter as one line: "owner: platform · status: draft". */
export function frontLine(yaml: string, most = 4): string {
  const parts = yaml.split("\n").flatMap((l) => {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(l);
    if (!m) return [];
    const value = m[2]!.replace(/^["']|["']$/g, "");
    return [value && value !== "|" && value !== ">" ? `${m[1]}: ${value}` : m[1]!];
  });
  return `${parts.slice(0, most).join(" · ")}${parts.length > most ? " · …" : ""}`;
}

export function frontSummary(yaml: string): string {
  const title = /^title\s*:\s*(.+)$/m.exec(yaml);
  if (title) return title[1]!.replace(/^["']|["']$/g, "").trim();
  const keys = [...yaml.matchAll(/^([A-Za-z_][\w-]*)\s*:/gm)].map((m) => m[1]!);
  return keys.slice(0, 4).join(", ");
}
