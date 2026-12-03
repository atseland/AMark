/**
 * Seeded pseudo-random generators for property tests (no dependency, deterministic: a failing
 * case prints its seed and is reproduced by running that seed alone). Not used by the app.
 */
export interface Rng {
  /** In [0, 1). */
  next(): number;
  int(lo: number, hi: number): number;
  pick<T>(xs: readonly T[]): T;
  bool(p?: number): boolean;
}

export function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    // mulberry32
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, int, pick: (xs) => xs[int(0, xs.length - 1)]!, bool: (p = 0.5) => next() < p };
}

/** Runs `body` for `runs` seeds starting at `base`; a failure names the seed. */
export function forSeeds(runs: number, body: (r: Rng, seed: number) => void, base = 1): void {
  for (let s = base; s < base + runs; s++) {
    try {
      body(rng(s), s);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      err.message = `seed ${s}: ${err.message}`;
      throw err;
    }
  }
}

const WORDS = ["alpha", "beta", "Gamma", "delta", "æøå", "naïve", "über", "日本語", "x", "42", "foo_bar", "😀", "a-b", "end."];
const PUNCT = [",", ".", ";", "!", "?", ":", "(", ")", "-", "'", '"', "*", "_", "`", "#", "[", "]", "&", "<", ">", "@@", "-->", "\\", "\\n"];

export function word(r: Rng): string {
  return r.bool(0.8) ? r.pick(WORDS) : r.pick(PUNCT);
}

/** A line of 1..n words and punctuation separated by single spaces. */
export function line(r: Rng, maxWords = 8): string {
  const n = r.int(1, maxWords);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(word(r));
  return out.join(" ");
}

/** Free text over several lines, sometimes blank lines between them. */
export function text(r: Rng, maxLines = 8): string {
  const n = r.int(1, maxLines);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(r.bool(0.15) ? "" : line(r));
  return out.join("\n") + (r.bool(0.7) ? "\n" : "");
}

/** `s` with a random small edit: insert, delete or replace a few characters or words. */
export function mutate(r: Rng, s: string): string {
  const at = r.int(0, s.length);
  switch (r.int(0, 3)) {
    case 0:
      return s.slice(0, at) + (r.bool() ? " " : "") + word(r) + s.slice(at);
    case 1:
      return s.slice(0, at) + s.slice(Math.min(s.length, at + r.int(1, 8)));
    case 2:
      return s.slice(0, at) + line(r, 3) + s.slice(Math.min(s.length, at + r.int(0, 6)));
    default:
      return s.slice(0, at) + "\n" + line(r, 4) + "\n" + s.slice(at);
  }
}
