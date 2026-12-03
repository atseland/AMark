/**
 * Heading anchors the way GitHub makes them: lower case, punctuation and symbols dropped (letters,
 * combining marks, digits, `_`, `-` and spaces stay, in any language), every space a `-`, and a
 * repeated heading gets `-1`, `-2`, ... . One slugger for the outline and for `#anchor` links.
 */
const DROPPED = /[^\p{L}\p{M}\p{N}\p{Pc} -]/gu;

export function slugify(text: string): string {
  return text.trim().toLowerCase().replace(DROPPED, "").replace(/ /g, "-");
}

/** Gives the headings of one document their anchors, in document order. */
export class Slugger {
  private seen = new Map<string, number>();

  slug(text: string): string {
    const base = slugify(text);
    let slug = base;
    // A heading literally called "a-1" can collide with the second "a": keep counting until free.
    while (this.seen.has(slug)) {
      const n = this.seen.get(base)! + 1;
      this.seen.set(base, n);
      slug = `${base}-${n}`;
    }
    this.seen.set(slug, 0);
    return slug;
  }
}
