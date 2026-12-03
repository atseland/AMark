/** Outline counts and search tags (M9). */
import { describe, expect, it } from "vitest";
import { normaliseFlags } from "../find/model";
import type { ReviewItem } from "./items";
import { endOfWords } from "./blocks";
import { countsByHeading, proposedHits, tagOfHit } from "./places";
import { letterOf } from "./titles";

const TEXT = "# Spec\n\nIntro.\n\n## Rules\n\nKeep specs under 40k tokens.\n\nOther.\n\n## Open\n\nNone.\n";
const change = (s: string, tag: string) => {
  const from = TEXT.indexOf(s);
  return { id: tag, kind: "change", tag, from, to: from + s.length, entry: { letter: "A" }, change: { curFrom: from, curTo: from + s.length } } as unknown as ReviewItem;
};

describe("outline counts", () => {
  it("counts what sits under each heading", () => {
    expect(countsByHeading(TEXT, [1, 5, 11], [change("Intro", "A1"), change("40k", "A2"), change("Other", "A3")])).toEqual([1, 2, 0]);
  });
});

describe("search hits", () => {
  const line = "Keep specs under 40k tokens.";
  it("carry the tag of the pending change they are inside", () => {
    const items = [change("under 40k", "A3")];
    expect(tagOfHit(TEXT, items, 7, line, [[17, 20]])).toMatchObject({ tag: "A3", letter: "A" });
    expect(tagOfHit(TEXT, items, 7, line, [[0, 4]])).toBeNull();
    expect(tagOfHit(TEXT, items, 3, "Intro.", [[0, 5]])).toBeNull();
  });

  it("are found in proposed text too, with the proposal's tag", () => {
    const proposal = { kind: "proposal", tag: "P1", parts: [{ newText: "\n- Context limit: 40k tokens.\n" }] } as unknown as ReviewItem;
    expect(proposedHits([proposal], "40k", normaliseFlags(undefined))).toEqual([{ tag: "P1", line: "- Context limit: 40k tokens.", ranges: [[17, 20]] }]);
  });
});

describe("where a tag stands", () => {
  it("is behind the last words of a change, never on the next block", () => {
    const t = "- One rule.\n- Two.\n\n## Next\n";
    expect(endOfWords(t, 0, t.indexOf("Two"))).toBe(t.indexOf("\n"));
    expect(endOfWords(t, 0, t.indexOf("Next"))).toBe(t.indexOf("\n\n##"));
    expect(endOfWords(t, 0, 6)).toBe(5);
  });
});

describe("the letter of an audit file's change", () => {
  const commit = (hash: string, author: string, coauthors: string[] = [], own = false) => ({ hash, short: hash, author, coauthors, own, date: "", subject: "" });
  const audit = { commits: [commit("a", "indexer-agent", ["Claude"]), commit("b", "Dana Ong"), commit("c", "Sam", [], true)] };
  const letter = (commits: string[]) => letterOf({ origin: "incoming", attribution: { commits, uncommitted: false } }, audit);
  it("follows who committed it", () => {
    expect([letter(["a"]), letter(["b"]), letter(["c"]), letterOf({ origin: "incoming" }, audit), letterOf({ origin: "in-app" }, audit)]).toEqual(["A", "O", "Y", "O", "Y"]);
  });
});
