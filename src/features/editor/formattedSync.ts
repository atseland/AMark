import { applyStyle, detectStyle, mergeEdit, splitFrontMatter, type StyleOptions } from "./fidelity";

/** Style used when a document shows no preference of its own. */
const DEFAULT_STYLE: StyleOptions = { bullet: "-" };

/**
 * Bookkeeping that lets the Formatted view write back minimal edits: the document text the editor was
 * last loaded from / agreed on (`text`) and the editor's own serialisation of that state (`known`).
 */
export class FormattedSync {
  /** Full document text (with front matter) the editor and the store last agreed on. */
  text = "";
  /** The editor's serialisation of the body at `text`. Set by {@link markLoaded}. */
  known = "";
  private loaded = false;
  private front = "";
  private body = "";
  /**
   * Front matter that belonged to the editor states on either side of a *document replacement*
   * (restore a version, outside write, other view), keyed by the editor's serialisation. The
   * editor's undo history only knows the body, so when an explicit undo / redo lands on one of
   * these states the front matter comes back with it. Ordinary typing never reads or writes this
   * map, and editing the front matter by hand clears it: a body string seen before is never a
   * reason to overwrite a newer front matter.
   */
  private frontByState = new Map<string, string>();
  /** An undo / redo transaction happened since the last {@link emit} (reported by the editor's history tagging). */
  private historyStep = false;

  /** Called by the editor when a transaction came from the history plugin (undo / redo). */
  noteHistoryStep(): void {
    this.historyStep = true;
  }
  private options: Record<string, unknown> | null = null;
  private style: StyleOptions = DEFAULT_STYLE;

  /** Hand over the remark-stringify options object (mutated in place from now on). */
  attach(options: Record<string, unknown>): void {
    this.options = options;
    applyStyle(options, this.style);
  }

  /** Register `text` as the new document; returns the Markdown the editor should show. */
  load(text: string): string {
    const { front, body } = splitFrontMatter(text);
    // The state being replaced keeps its front matter for an undo of this replacement.
    if (this.loaded) this.remember(this.known);
    this.text = text;
    this.loaded = false;
    this.front = front;
    this.body = body;
    this.style = { ...DEFAULT_STYLE, ...detectStyle(body) };
    if (this.options) applyStyle(this.options, this.style);
    return body;
  }

  /**
   * `text` differs from the document only in its front matter (the front matter panel edited it):
   * adopt it without touching the editor. Returns false when the body differs too.
   */
  adoptFront(text: string): boolean {
    if (!this.loaded) return false;
    const { front, body } = splitFrontMatter(text);
    if (body !== this.body) return false;
    this.front = front;
    this.text = text;
    // Hand-edited front matter outranks anything remembered about older states.
    this.frontByState.clear();
    return true;
  }

  /** Call right after the editor holds the loaded body; `serialised` is its own output for it. */
  markLoaded(serialised: string): void {
    this.known = serialised;
    this.loaded = true;
    this.remember(serialised);
  }

  /** The editor produced `md`; returns the full text to store, or null when nothing changed. */
  emit(md: string): string | null {
    // Before the editor reported its own serialisation of the loaded text there is nothing to diff against.
    if (!this.loaded || md === this.known) {
      this.historyStep = false;
      return null;
    }
    // Explicit undo / redo that lands on a state either side of a document replacement: restore the
    // front matter that belonged to it. Typing back to a body seen earlier does not qualify.
    const viaHistory = this.historyStep;
    this.historyStep = false;
    const remembered = viaHistory ? this.frontByState.get(md) : undefined;
    if (remembered !== undefined) this.front = remembered;
    const body = mergeEdit(this.body, this.known, md);
    this.known = md;
    this.body = body;
    this.text = this.front + body;
    return this.text;
  }

  /**
   * The document as it would be stored if the editor held `md`, without storing it: how a place in
   * the editor is found in the Markdown.
   */
  preview(md: string): string | null {
    return this.loaded ? this.front + mergeEdit(this.body, this.known, md) : null;
  }

  private remember(state: string): void {
    this.frontByState.delete(state);
    this.frontByState.set(state, this.front);
    if (this.frontByState.size > 200) this.frontByState.delete(this.frontByState.keys().next().value as string);
  }
}
