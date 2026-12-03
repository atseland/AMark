/** Pure find logic shared by both editors, the folder search and the `find_in_document` tool. */
import type { TextSearchFlags } from "../../lib/ipc";

export type FindFlags = TextSearchFlags;
export const DEFAULT_FLAGS: FindFlags = { caseSensitive: false, wholeWord: false, regex: false };

export function normaliseFlags(f: Partial<FindFlags> | undefined): FindFlags {
  return { caseSensitive: !!f?.caseSensitive, wholeWord: !!f?.wholeWord, regex: !!f?.regex };
}

export interface Compiled {
  re: RegExp | null;
  error?: string;
}

const WORD = String.raw`[\p{L}\p{N}_]`;

/** Compiles a query into a global regex. `re` is null for an empty query or an invalid pattern. */
export function compile(query: string, flags: FindFlags): Compiled {
  if (query === "") return { re: null };
  const source = flags.regex ? query : query.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const attempts: Array<{ pattern: string; f: string }> = [];
  const base = flags.caseSensitive ? "g" : "gi";
  if (flags.wholeWord) {
    attempts.push({ pattern: `(?<!${WORD})(?:${source})(?!${WORD})`, f: base + "u" });
    attempts.push({ pattern: `\\b(?:${source})\\b`, f: base });
  } else {
    attempts.push({ pattern: source, f: base + "u" });
    attempts.push({ pattern: source, f: base });
  }
  let error = "";
  for (const a of attempts) {
    try {
      return { re: new RegExp(a.pattern, a.f) };
    } catch (e) {
      error = e instanceof Error ? e.message.replace(/^Invalid regular expression: /, "") : String(e);
    }
  }
  return { re: null, error };
}

/** Upper bound on regex iterations over one text: a pattern that matches emptily everywhere stops here. */
export const MAX_MATCH_ITERATIONS = 1_000_000;

/**
 * The one matcher every find / replace path uses. Calls `fn` for each NON-empty match of the global
 * regex `re` in `text`; empty matches are skipped and the scan advances by a whole code point (a
 * plain `lastIndex++` lands inside a surrogate pair, where a unicode-flag regex steps back and
 * matches the same empty string forever). `fn` returns false to stop. Bounded by
 * {@link MAX_MATCH_ITERATIONS}; returns false when that guard ended the scan.
 */
export function forEachMatch(re: RegExp, text: string, fn: (m: RegExpExecArray) => boolean | void): boolean {
  re.lastIndex = 0;
  for (let n = 0; n < MAX_MATCH_ITERATIONS; n++) {
    const m = re.exec(text);
    if (!m) return true;
    if (m[0] === "") {
      const cp = text.codePointAt(m.index);
      re.lastIndex = m.index + (cp !== undefined && cp > 0xffff ? 2 : 1);
      if (m.index >= text.length) return true;
      continue;
    }
    if (fn(m) === false) return true;
  }
  return false;
}

export interface TextMatch {
  from: number;
  to: number;
  /** 1-based. */
  line: number;
  /** 0-based column of the match start inside its line. */
  col: number;
  text: string;
}

export interface FindResult {
  matches: TextMatch[];
  error?: string;
  truncated: boolean;
}

/** Every non-empty match of `query` in `text`, at most `max`. */
export function findAll(text: string, query: string, flags: FindFlags, max = 5000): FindResult {
  const { re, error } = compile(query, flags);
  if (!re) return { matches: [], error, truncated: false };
  const matches: TextMatch[] = [];
  let line = 1;
  let lineStart = 0;
  let scanned = 0; // text[0..scanned) already counted for line numbers
  let truncated = false;
  forEachMatch(re, text, (m) => {
    for (let i = text.indexOf("\n", scanned); i !== -1 && i < m.index; i = text.indexOf("\n", scanned)) {
      line++;
      lineStart = i + 1;
      scanned = i + 1;
    }
    matches.push({ from: m.index, to: m.index + m[0].length, line, col: m.index - lineStart, text: m[0] });
    if (matches.length >= max) {
      truncated = true;
      return false;
    }
    return true;
  });
  return { matches, truncated };
}

/** Replacement text for one regex match (`$&`, `$1`..`$99`, `$<name>`, `$$`); literal otherwise. */
export function expandReplacement(m: ArrayLike<string | undefined> & { groups?: Record<string, string> }, replacement: string, flags: FindFlags): string {
  if (!flags.regex) return replacement;
  return replacement.replace(/\$(\$|&|\d{1,2}|<[^>]*>)/g, (all, tok: string) => {
    if (tok === "$") return "$";
    if (tok === "&") return m[0] ?? "";
    if (tok.startsWith("<")) return m.groups?.[tok.slice(1, -1)] ?? "";
    const n = Number(tok);
    return n >= 1 && n < m.length ? (m[n] ?? "") : all;
  });
}

/** Replaces every match in `text`; returns the new text and how many were replaced. */
export function replaceAllIn(text: string, query: string, flags: FindFlags, replacement: string): { text: string; count: number } {
  const { re } = compile(query, flags);
  if (!re) return { text, count: 0 };
  let count = 0;
  let out = "";
  let last = 0;
  forEachMatch(re, text, (m) => {
    out += text.slice(last, m.index) + expandReplacement(m, replacement, flags);
    last = m.index + m[0].length;
    count++;
  });
  return { text: out + text.slice(last), count };
}

/** One line of context around a match, shortened for display. */
export function lineContext(text: string, from: number, to: number, width = 80): string {
  let s = text.lastIndexOf("\n", from - 1) + 1;
  let e = text.indexOf("\n", to);
  if (e === -1) e = text.length;
  let prefix = "";
  let suffix = "";
  if (from - s > width) {
    s = from - width;
    prefix = "…";
  }
  if (e - to > width) {
    e = to + width;
    suffix = "…";
  }
  return prefix + text.slice(s, e).replace(/\r$/, "") + suffix;
}
