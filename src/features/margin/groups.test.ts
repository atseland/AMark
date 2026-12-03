/** Which items share a card (M9): stacks of a block, lines of the Source view, and no card far from its text. */
import { describe, expect, it } from "vitest";
import { blockName, blocksOf, lineOf } from "../review/blocks";
import type { ReviewItem } from "../review/items";
import { stackedBlocks } from "../review/decor";
import { canFold, countWords, estimate, foldGroups, groupItems, groupName, type Group } from "./groups";
import { mergeCrowded, placeCards, type Bounded } from "./place";

const TEXT = ["---", "owner: platform", "---", "", "# Spec", "", "## Requirements", "", "- Agents MUST read.", "- Keep context small and list the files dropped.", "- Chunks are 800 tokens.", "", "## Precedence", "", "The newer one wins.", ""].join("\n");
const at = (s: string) => TEXT.indexOf(s);
const item = (kind: ReviewItem["kind"], from: number, id = `${kind}${from}`) => ({ id, kind, from, to: from + 1, tag: id }) as unknown as ReviewItem;

describe("blocks", () => {
  it("names list items by their heading and number", () => {
    const blocks = blocksOf(TEXT);
    expect(blocks.map((b) => b.kind)).toEqual(["front", "heading", "heading", "item", "item", "item", "heading", "paragraph"]);
    expect(blockName(blocks[4]!)).toBe("Requirements · item 2");
    expect(blockName(blocks[7]!)).toBe("Precedence · paragraph 1");
    expect(lineOf(TEXT, at("- Keep"))).toBe(10);
  });
});

describe("stacks", () => {
  const inItem2 = [item("change", at("Keep")), item("change", at("context")), item("change", at("dropped"))];

  it("makes one card of three or more changes in a block, titled with the block", () => {
    const { groups, blocks } = groupItems([...inItem2, item("change", at("800")), item("comment", at("files"))], TEXT, "formatted");
    expect(groups.map((g) => [g.kind, g.items.length])).toEqual([["stack", 3], ["single", 1], ["single", 1]]);
    expect(groupName(groups[0]!, blocks, TEXT)).toBe("Requirements · item 2");
    expect(stackedBlocks(TEXT, inItem2).map((b) => b.line)).toEqual([10]);
  });

  it("leaves two changes of a block as cards of their own", () => {
    const { groups } = groupItems(inItem2.slice(0, 2), TEXT, "formatted");
    expect(groups.map((g) => g.kind)).toEqual(["single", "single"]);
    expect(stackedBlocks(TEXT, inItem2.slice(0, 2))).toEqual([]);
  });

  it("in the Source view, makes one card of what shares a line, keyed to the line", () => {
    const { groups, blocks } = groupItems([item("comment", at("800")), item("change", at("tokens.")), item("change", at("newer"))], TEXT, "source");
    expect(groups.map((g) => [g.kind, lineOf(TEXT, g.from)])).toEqual([["line", 11], ["single", 15]]);
    expect(groupName(groups[0]!, blocks, TEXT)).toBe("Line 11");
    expect(countWords(groups[0]!.items)).toBe("1 thread, 1 change");
  });
});

describe("a stack that takes in a neighbour", () => {
  it("keeps its block's title when only a thread joins it, and loses it with another block's change", () => {
    const changes = [item("change", at("Keep")), item("change", at("context")), item("change", at("dropped"))];
    const { groups, blocks } = groupItems([...changes, item("comment", at("800")), item("change", at("newer"))], TEXT, "formatted");
    const [stack, thread, further] = groups;
    const kept = foldGroups(stack!, thread!);
    expect([kept.kind, groupName(kept, blocks, TEXT), countWords(kept.items)]).toEqual(["stack", "Requirements · item 2", "1 thread, 3 changes"]);
    expect(foldGroups(kept, further!).kind).toBe("folded");
  });
});

describe("a card never moves more than one block from its text", () => {
  const PITCH = 34;
  /** Ten blocks of one line each with a change, and cards much taller than a line. */
  const cards = (n: number, height = 80): Bounded<Group>[] =>
    Array.from({ length: n }, (_, i) => {
      const group: Group = { id: `g${i}`, kind: "single", items: [item("change", i, `A${i + 1}`)], from: i, block: i };
      return { id: group.id, group, y: i * PITCH, height, floor: (i - 1) * PITCH, limit: (i + 2) * PITCH, mergeable: true };
    });
  const join = (a: Bounded<Group>, b: Bounded<Group>): Bounded<Group> => ({ ...a, group: foldGroups(a.group, b.group), height: a.height + 36 });
  const check = (list: Bounded<Group>[], selected: string | null) => {
    const tops = placeCards(list, selected);
    for (const c of list) {
      expect(tops.get(c.id)!).toBeLessThanOrEqual(c.limit + 0.5);
      expect(tops.get(c.id)!).toBeGreaterThanOrEqual(c.floor - 0.5);
    }
    return tops;
  };

  it("folds crowded cards into their neighbours until every card is near its text, losing none", () => {
    const out = mergeCrowded(cards(10), () => false, join);
    check(out, null);
    expect(out.flatMap((c) => c.group.items.map((i) => i.id)).sort()).toEqual(cards(10).map((c) => c.group.items[0]!.id).sort());
    expect(out.length).toBeLessThan(10);
  });

  it("leaves cards with room alone", () => {
    expect(mergeCrowded(cards(3, 20), () => false, join)).toHaveLength(3);
  });

  it("keeps the selected card at its text, folding those above that would be pushed away", () => {
    const selected = (g: Group) => g.items.some((i) => i.id === "A8");
    const out = mergeCrowded(cards(10), selected, join);
    const chosen = out.find((c) => selected(c.group))!;
    const tops = check(out, chosen.id);
    expect(tops.get(chosen.id)).toBe(chosen.y);
  });

  it("M9 review fixes 12: closely spaced proposals at a narrow margin keep to the one-block rule (folded, compact)", () => {
    // Ten one-line list items, each with a proposal; at a narrow margin each card is 46 px high, the lines 28 px apart.
    const LINE = 28;
    const list: Bounded<Group>[] = Array.from({ length: 10 }, (_, i) => {
      const group: Group = { id: `p${i}`, kind: "single", items: [item("proposal", i, `P${i + 1}`)], from: i, block: i };
      return { id: group.id, group, y: i * LINE, height: estimate(group, true, false), floor: (i - 1) * LINE, limit: (i + 2) * LINE, mergeable: canFold(group) };
    });
    expect(list.every((c) => c.mergeable)).toBe(true);
    // Round 2, 9: the merged card is as tall as production estimates it (84 + 36 per row), not one line.
    const out = mergeCrowded(list, () => false, (a, b) => {
      const group = foldGroups(a.group, b.group);
      return { ...a, group, height: estimate(group, true, true) };
    });
    expect(out.some((c) => c.height > 46)).toBe(true);
    const tops = placeCards(out);
    for (const c of out) expect(tops.get(c.id)!).toBeLessThanOrEqual(c.limit + 0.5);
    expect(out.flatMap((c) => c.group.items)).toHaveLength(10);
    expect(out.length).toBeLessThan(10);
    // A conflict is never folded.
    expect(canFold({ id: "x", kind: "single", items: [item("conflict", 1)], from: 1, block: 0 })).toBe(false);
  });

  it("never folds a card with a field of its own", () => {
    const list = cards(4).map((c) => ({ ...c, mergeable: false }));
    expect(mergeCrowded(list, () => false, join)).toHaveLength(4);
  });
});
