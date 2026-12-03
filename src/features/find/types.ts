import type { FindFlags } from "./model";

export interface FindQuery {
  query: string;
  flags: FindFlags;
}

export interface FindStatus {
  count: number;
  /** 0-based index of the current match, -1 when none. */
  current: number;
  error?: string;
}

/** What each editor (Formatted, Source) offers to the find panel. */
export interface FindAdapter {
  /** Set (or with null, clear) the query: highlights matches and picks the first at/after the caret. */
  setQuery: (q: FindQuery | null) => FindStatus;
  status: () => FindStatus;
  next: () => FindStatus;
  prev: () => FindStatus;
  /** Select match `index`. `hint` helps the Formatted view when its match list differs from the raw text. */
  goTo: (index: number, hint?: { expectedCount: number; lineText: string }) => FindStatus;
  replaceCurrent: (replacement: string) => FindStatus;
  /** Replaces every match in one undo step; resolves with how many were replaced. */
  replaceAll: (replacement: string) => number;
}
