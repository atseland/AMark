import { describe, expect, it } from "vitest";
import { authorsFromLanes, computeChanges, originFromLanes } from "./changes";
import type { Lane } from "./lanes";
import { changeParts, originLabel, trimmedPreview } from "./words";
import { labelNumbers, readableCitations, readablePair } from "../sources/readable";
import { proposalPassage } from "../proposals/passage";
import { removeCitation } from "../sources/remove";
import { deletedPreview } from "./sourceExtension";
import { drawerBadge } from "../panels/drawerBadge";

const lanes = (...l: Lane[]) => new Set(l);

describe("origin words (M7, A2-08)", () => {
  it("says who, also for a change more than one wrote", () => {
    const label = (...l: Lane[]) => originLabel({ origin: originFromLanes(lanes(...l)), authors: authorsFromLanes(lanes(...l)) });
    expect(label("app")).toBe("You");
    expect(label("base", "a:x1")).toBe("Agent");
    expect(label("incoming")).toBe("Outside AMark");
    expect(label("c:abc", "uncommitted")).toBe("Outside AMark");
    expect(label("app", "agent")).toBe("You + agent");
    expect(label("app", "incoming")).toBe("You + outside AMark");
    expect(label("agent", "incoming")).toBe("Agent + outside AMark");
    expect(label("incoming", "agent", "app")).toBe("You + agent + outside AMark");
  });
});

describe("previews of removals (M7, A2-29)", () => {
  it("shows a removed paragraph as a removal, without stray line breaks", () => {
    const base = "One.\n\nTwo goes away.\n\nThree.\n";
    const [c] = computeChanges({ baseline: base, current: "One.\n\nThree.\n" }).changes;
    const p = changeParts(c!);
    expect(p.kind).toBe("Removed");
    expect(p.ins).toBe("");
    expect(p.del).toBe("Two goes away.");
  });
  it("keeps a removed line break visible in the text", () => {
    expect(deletedPreview("\n\n")).toBe("⏎");
    expect(deletedPreview("\n\nGone.\n\n")).toBe("Gone.");
    expect(deletedPreview("\n\nJoined.", true)).toBe(" ⏎ Joined.");
    expect(trimmedPreview("\n  \n")).toBe("");
  });
});

const ID = "amark-3f2a9c1d";
const FOOT = `[^${ID}]: [Release notes](https://example.org/notes?a=1), accessed 2026-12-02: “Version 1.0 shipped.” <!-- amark-cite {"source":"src_0123456789abcdef"} -->`;
const CITED = `It shipped.[^${ID}]\n\n${FOOT}\n`;

describe("citations in diffs and rows (M7, A2-33)", () => {
  it("hides the bookkeeping comment and the label", () => {
    expect(readableCitations(CITED)).toBe("It shipped.[1]\n\n[1] Release notes: “Version 1.0 shipped.”\n");
    const [from, to] = readablePair("It shipped.\n", CITED);
    expect(from + to).not.toContain("amark-");
    expect(labelNumbers(CITED).get(ID)).toBe(1);
  });
  it("takes a citation out again, references and footnote (A2-24)", () => {
    expect(removeCitation(CITED, ID)).toBe("It shipped.\n");
    expect(removeCitation(`A.[^${ID}] B.\n\n${FOOT}\n\nTail.\n`, ID)).toBe("A. B.\n\nTail.\n");
    expect(removeCitation("No citation.\n", ID)).toBe("No citation.\n");
  });
});

describe("the passage a proposal is about (M7, A2-11)", () => {
  const base = "# T\n\nAlpha line.\n\nBeta line.\n";
  const at = (r: { from: number; to: number } | null, text: string) => (r ? text.slice(r.from, r.to) : null);
  it("finds the line, also after the document moved", () => {
    const proposed = base.replace("Beta line.", "Beta, rewritten.");
    expect(at(proposalPassage(base, proposed, base), base)).toBe("Beta line.");
    const now = "New first.\n\n" + base;
    expect(at(proposalPassage(base, proposed, now), now)).toBe("Beta line.");
  });
  it("points at the block above an insertion", () => {
    const proposed = base.replace("Alpha line.\n", "Alpha line.\n\nInserted.\n");
    expect(at(proposalPassage(base, proposed, base), base)).toBe("Alpha line.");
    expect(proposalPassage(base, base, base)).toBeNull();
  });
});

describe("the drawer's badge (M7, A2-02)", () => {
  const none = { changes: 0, proposals: 0, proposalsHere: 0, unapproved: 0, conflicts: 0, citations: 0 };
  it("counts changes quietly and says when something waits for the user", () => {
    expect(drawerBadge(none)).toEqual({ count: 0, waiting: false, label: "" });
    expect(drawerBadge({ ...none, changes: 2 })).toEqual({ count: 2, waiting: false, label: "2 changes to review" });
    expect(drawerBadge({ ...none, changes: 1, proposals: 3, proposalsHere: 3 })).toEqual({ count: 4, waiting: true, label: "Waiting for you: 3 proposals; 1 change to review" });
    expect(drawerBadge({ ...none, proposals: 6, proposalsHere: 4 }).label).toBe("Waiting for you: 6 proposals (4 in this file, 2 in other files)");
    expect(drawerBadge({ ...none, proposals: 2, proposalsHere: 0 }).label).toBe("Waiting for you: 2 proposals in other files");
    expect(drawerBadge({ ...none, unapproved: 1, citations: 2 })).toMatchObject({ waiting: true, label: "Waiting for you: 1 file changed outside AMark, 2 citations that need attention" });
  });
});
