/** Related items across files (M9): what one agent turn changed or proposed elsewhere. */
import { describe, expect, it } from "vitest";
import type { ReviewItem } from "./items";
import { relatedItems, turnsOf } from "./related";
import type { ReviewFile } from "./toReview";

const change = (id: string, tag: string, edits?: string[]) => ({ id, kind: "change", tag, change: { agentEdits: edits } }) as unknown as ReviewItem;
const proposal = (tag: string, id: string, turn: string | null) => ({ id: `p:${id}`, kind: "proposal", tag, proposal: { id, turn } }) as unknown as ReviewItem;
const file = (path: string, items: ReviewItem[]) => ({ path, rel: path.slice(3), items }) as unknown as ReviewFile;

const turns = { "/w/retrieval.md": { e1: "chat:4", e2: "chat:6" } };

describe("related items", () => {
  it("an item's turns come from its agent edits, or from the proposal itself", () => {
    expect(turnsOf(change("a", "A3", ["e1", "gone"]), "/w/retrieval.md", turns)).toEqual(["chat:4"]);
    expect(turnsOf(change("a", "Y1"), "/w/retrieval.md", turns)).toEqual([]);
    expect(turnsOf(proposal("P1", "p1", "chat:4"), "/w/evals.md", turns)).toEqual(["chat:4"]);
    expect(turnsOf(proposal("P1", "p1", null), "/w/evals.md", turns)).toEqual([]);
  });

  it("are the other files' changes and proposals of the same turn, by file", () => {
    const files = [
      file("/w/evals.md", [proposal("P1", "p1", "chat:4"), proposal("P2", "p2", "chat:9")]),
      file("/w/retrieval.md", [change("a", "A3", ["e1"])]),
      file("/w/tools.md", [change("b", "A1", ["t1"]), change("c", "A2", ["t2"])]),
    ];
    const edits = [{ path: "/w/retrieval.md", id: "e1" }, { path: "/w/tools.md", id: "t2" }];
    const proposals = [{ id: "p1", turn: "chat:4" }, { id: "p2", turn: "chat:9" }] as never;
    expect(relatedItems(["chat:4"], "/w/retrieval.md", files, edits, proposals)).toEqual([
      { path: "/w/evals.md", rel: "evals.md", tag: "P1" },
      { path: "/w/tools.md", rel: "tools.md", tag: "A2" },
    ]);
    expect(relatedItems([], "/w/retrieval.md", files, edits, proposals)).toEqual([]);
  });
});
