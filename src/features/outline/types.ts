/** What an editor offers the outline: jump to a heading and report which one is at the top of the viewport. */
export interface OutlineNav {
  /** Scroll to heading number `index` (0-based, document order) at 1-based source `line`, and put the caret there. */
  reveal: (index: number, line: number) => void;
  /** Calls `cb` when the scroll position changes; `index` or `line` identifies the heading the viewport is in. */
  subscribe: (cb: (at: { index?: number; line?: number }) => void) => () => void;
}
