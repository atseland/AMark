/** What "Insert link" works on, shared by both views. */
export interface LinkTarget {
  /** The range in the view's own positions that the link replaces. */
  from: number;
  to: number;
  /** What that range held when it was read: nothing is written if it changed meanwhile. */
  original: string;
  /** The words of the link (or the selection to turn into one). */
  text: string;
  href: string;
  /** There is a link there already. */
  existing: boolean;
}

export interface LinkValue {
  text: string;
  /** Empty: remove the link, keep the words. */
  href: string;
}

/** A selection that is an address by itself. */
export const looksLikeAddress = (s: string): boolean => /^(https?:\/\/|mailto:)\S+$/i.test(s.trim());
