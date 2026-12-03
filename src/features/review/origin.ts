/** Provenance context: who is writing the text change that is about to be reported by an editor. */
import type { Lane } from "./lanes";

let current: Lane | null = null;

/** Run `fn` (which applies text through an editor, synchronously reporting it) as `lane`. */
export function withOrigin<T>(lane: Lane, fn: () => T): T {
  const prev = current;
  current = lane;
  try {
    return fn();
  } finally {
    current = prev;
  }
}

export function currentOrigin(): Lane {
  return current ?? "app";
}
