/**
 * The agent mode of files in the tree. Open documents have theirs in the policy store (with unsaved
 * front matter); the others are asked about here, a few at a time, and again whenever the policy or
 * the folder may have changed.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { policyIpc, type ModeInfo } from "./ipc";
import { usePolicy } from "./store";

/** The most rows asked about at once: a folder with more on screen shows the tags of the first. */
export const MAX_LOOKUPS = 400;
const AT_ONCE = 6;

interface TreeModes {
  byPath: Record<string, ModeInfo>;
}

export const useTreeModes = create<TreeModes>(() => ({ byPath: {} }));

/** What has been asked since `epoch` began. */
let asked = new Set<string>();
let epoch = "";
const queue: string[] = [];
let running = 0;

function next(): void {
  while (running < AT_ONCE && queue.length) {
    const path = queue.shift()!;
    const mine = epoch;
    running++;
    void policyIpc
      .mode(path)
      .then(
        (info) => {
          if (info && mine === epoch) useTreeModes.setState((s) => ({ byPath: { ...s.byPath, [path]: info } }));
        },
        () => undefined,
      )
      .finally(() => {
        running--;
        next();
      });
  }
}

/** Looks up what is not known of `paths`; a new `version` asks about all of them again. */
export function lookUpModes(paths: readonly string[], version: string): void {
  if (version !== epoch) {
    epoch = version;
    asked = new Set();
    queue.length = 0;
  }
  for (const p of paths.slice(0, MAX_LOOKUPS)) {
    if (asked.has(p)) continue;
    asked.add(p);
    queue.push(p);
  }
  next();
}

/** The mode of each of `paths` that is known. `key`: changes when the folder was read again. */
export function useModes(paths: readonly string[], key: unknown): (path: string) => ModeInfo | undefined {
  const generation = usePolicy((s) => s.generation);
  const open = usePolicy((s) => s.byPath);
  const byPath = useTreeModes((s) => s.byPath);
  const joined = paths.join("\n");
  useEffect(() => {
    lookUpModes(paths, `${generation}:${stamp(key)}`);
  }, [joined, generation, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return (path) => open[path] ?? byPath[path];
}

const stamps = new WeakMap<object, number>();
let stamped = 0;
function stamp(key: unknown): number {
  if (!key || typeof key !== "object") return 0;
  let n = stamps.get(key);
  if (n === undefined) stamps.set(key, (n = ++stamped));
  return n;
}
