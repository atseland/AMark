/** Tag numbering (M9): a tag stays its item's for as long as the review lasts. */
import { describe, expect, it } from "vitest";
import { computeChanges, acceptInBaseline } from "./changes";
import { ledgerInputs } from "./items";
import { assign, emptyLedger, KEPT, markDecided, parseLedger, serializeLedger, tagOf, tally, type Ledger, type LedgerInput } from "./ledger";
import type { Origin } from "./changes";

const BASE = "# Spec\n\nAlpha stays here.\n\nBravo stays here.\n\nCharlie stays here.\n";
const NOW = "# Spec\n\nAlpha moved there.\n\nBravo went away now.\n\nCharlie is new here.\n";

function step(ledger: Ledger, baseline: string, text: string, origin: Origin = "agent") {
  const changes = computeChanges({ baseline, current: text, originOf: () => origin }).changes;
  const assigned = assign(ledger, ledgerInputs({ text, changes, proposals: [], conflict: null }).inputs, 1000);
  const tags = changes.map((c) => tagOf(assigned.byId[c.id]!));
  return { ...assigned, changes, tags };
}

const input = (id: string, over: Partial<LedgerInput> = {}): LedgerInput => ({ id, kind: "change", letter: "A", key: "", oldText: id, newText: `${id}!`, pos: 0, ...over });

describe("tag numbering", () => {
  it("numbers changes in one sequence, the letter saying who wrote them", () => {
    const a = assign(emptyLedger(), [input("x", { letter: "Y" }), input("y", { pos: 10 }), input("z", { letter: "O", pos: 20 })], 1);
    expect(["x", "y", "z"].map((id) => tagOf(a.byId[id]!))).toEqual(["Y1", "A2", "O3"]);
  });

  it("keeps every tag when one change is accepted, and counts the decision", () => {
    const first = step(emptyLedger(), BASE, NOW);
    expect(first.tags).toEqual(["A1", "A2", "A3"]);
    const accepted = first.changes[1]!;
    const marked = markDecided(first.ledger, [first.byId[accepted.id]!]);
    const after = step(marked, acceptInBaseline(BASE, accepted), NOW);
    expect(after.tags).toEqual(["A1", "A3"]);
    expect(tally(after.ledger)).toMatchObject({ total: 3, decided: 1, open: 2, by: { A: 3 } });
    // Undo: the same change comes back as itself, undecided.
    const undone = step(after.ledger, BASE, NOW);
    expect(undone.tags).toEqual(["A1", "A2", "A3"]);
    expect(tally(undone.ledger)).toMatchObject({ total: 3, decided: 0 });
  });

  it("keeps a tag while its text grows, and numbers what is new after the rest", () => {
    const first = step(emptyLedger(), BASE, NOW, "in-app");
    expect(first.tags).toEqual(["Y1", "Y2", "Y3"]);
    const typed = `${NOW.replace("went away now", "went away right now")}\nA fresh paragraph at the end.\n`;
    const after = step(first.ledger, BASE, typed, "in-app");
    expect(after.tags).toEqual(["Y1", "Y2", "Y3", "Y4"]);
    // A new change in front of them takes the next number; theirs stay.
    const a = assign(emptyLedger(), [input("x", { pos: 100 })], 1);
    const b = assign(a.ledger, [input("new", { pos: 3 }), input("x", { pos: 104 })], 2);
    expect([tagOf(b.byId.new!), tagOf(b.byId.x!)]).toEqual(["A2", "A1"]);
  });

  it("starts over once everything is decided, unless an Undo brings it back", () => {
    const first = step(emptyLedger(), BASE, NOW);
    const done = step(markDecided(first.ledger, Object.values(first.byId)), NOW, NOW);
    expect(done.ledger.closed).toBe(true);
    expect(tally(done.ledger).total).toBe(0);
    expect(step(done.ledger, BASE, NOW).tags).toEqual(["A1", "A2", "A3"]);
    const fresh = step(done.ledger, NOW, `${NOW}\nAnd one more.\n`);
    expect(fresh.tags).toEqual(["A1"]);
    expect(tally(fresh.ledger)).toMatchObject({ total: 1, decided: 0 });
  });

  it("takes the letter from the commits once they are read, keeping the number", () => {
    const a = assign(emptyLedger(), [input("x", { letter: "O" })], 1);
    expect(tagOf(assign(a.ledger, [input("x", { letter: "A", committed: true })], 2).byId.x!)).toBe("A1");
    // Typing into someone's change does not take it from them.
    expect(tagOf(assign(a.ledger, [input("x", { letter: "Y" })], 2).byId.x!)).toBe("O1");
  });

  it("numbers comments and proposals of their own, and decides a proposal that goes", () => {
    const list = [input("c", { kind: "comment", letter: "C", key: "k1" }), input("p:1", { kind: "proposal", letter: "P", key: "1", pos: 5 }), input("a", { pos: 9 })];
    const a = assign(emptyLedger(), list, 1);
    expect([tagOf(a.byId.c!), tagOf(a.byId["p:1"]!), tagOf(a.byId.a!)]).toEqual(["C1", "P1", "A1"]);
    const b = assign(a.ledger, [list[0]!, list[2]!], 2);
    expect(tally(b.ledger)).toMatchObject({ total: 2, decided: 1 });
    // A comment that is resolved is not a decision.
    const c = assign(b.ledger, [list[2]!], 3);
    expect(tally(c.ledger)).toMatchObject({ total: 2, decided: 1 });
  });

  it("is the same after being stored and read, long texts included", () => {
    const long = "word ".repeat(900);
    const a = assign(emptyLedger(), [input("x", { newText: long })], 5);
    const back = parseLedger(serializeLedger(a.ledger));
    expect(back).toEqual(a.ledger);
    expect(tagOf(assign(back, [input("x", { newText: long })], 9).byId.x!)).toBe("A1");
    expect(parseLedger("junk")).toEqual(emptyLedger());
    expect(parseLedger(null)).toEqual(emptyLedger());
  });
});

describe("M9 review fixes", () => {
  it("6. two items with the same text get identities of their own, kept through storing", () => {
    const a = assign(emptyLedger(), [input("x", { oldText: "here", newText: "changed", pos: 10 }), input("y", { oldText: "here", newText: "changed", pos: 40 })], 1000);
    expect(a.byId.x!.uid).not.toBe(a.byId.y!.uid);
    const back = parseLedger(serializeLedger(a.ledger));
    expect(back.entries.map((e) => e.uid)).toEqual(a.ledger.entries.map((e) => e.uid));
    // Matched again later (the text moved), an item keeps its identity.
    const again = assign(back, [input("x2", { oldText: "here", newText: "changed", pos: 12 }), input("y2", { oldText: "here", newText: "changed", pos: 42 })], 2000);
    expect([again.byId.x2!.uid, again.byId.y2!.uid]).toEqual([a.byId.x!.uid, a.byId.y!.uid]);
    // A ledger stored before identities existed gets one per entry, distinct.
    const old = JSON.stringify({ v: 1, c: [2, 0, 0], x: false, e: [["change", "A", 1, "open", "", "here", "changed", 10, 5], ["change", "A", 2, "open", "", "here", "changed", 40, 5]] });
    const legacy = parseLedger(old).entries.map((e) => e.uid);
    expect(new Set(legacy).size).toBe(2);
  });

  it("round 2, 5: two identical edits keep their own identities when text is written above both", () => {
    const base = "Intro.\n\nOne here.\n\nTwo here.\n";
    const now = base.replace(/here/g, "there");
    const first = step(emptyLedger(), base, now);
    expect(first.changes).toHaveLength(2);
    const uids = first.changes.map((c) => first.byId[c.id]!.uid);
    // Typing above both shifts them by the same amount: the nearest old position of the first is now the second's.
    const typed = now.replace("Intro.", "Intro, with a long sentence typed above both of the edits.");
    const again = step(first.ledger, base, typed, "in-app");
    const twins = again.changes.filter((c) => c.newText === first.changes[0]!.newText);
    expect(twins.map((c) => again.byId[c.id]!.uid)).toEqual(uids);
    expect(twins.map((c) => tagOf(again.byId[c.id]!))).toEqual(first.tags);
  });

  it("round 2, 5: when it cannot be told which of two identical edits is left, it gets an identity of its own", () => {
    const a = assign(emptyLedger(), [input("x", { oldText: "here", newText: "there", pos: 10, base: 10 }), input("y", { oldText: "here", newText: "there", pos: 50, base: 50 })], 1000);
    // One is left, at a place that is neither's.
    const b = assign(a.ledger, [input("z", { oldText: "here", newText: "there", pos: 30, base: 30 })], 2000);
    expect([a.byId.x!.uid, a.byId.y!.uid]).not.toContain(b.byId.z!.uid);
    // Where it is the one at the same place in the baseline, it is that one.
    const c = assign(a.ledger, [input("w", { oldText: "here", newText: "there", pos: 70, base: 50 })], 2000);
    expect(c.byId.w!.uid).toBe(a.byId.y!.uid);
    // Stored and read back, the baseline place is still known.
    const d = assign(parseLedger(serializeLedger(a.ledger)), [input("v", { oldText: "here", newText: "there", pos: 12, base: 10 })], 2000);
    expect(d.byId.v!.uid).toBe(a.byId.x!.uid);
  });

  it("final re-check, 5: accepting one of two identical edits and undoing it gives it back its own tag and identity", () => {
    const base = "Intro.\n\nOne here.\n\nTwo here.\n";
    const now = base.replace(/here/g, "there");
    const first = step(emptyLedger(), base, now);
    expect(first.tags).toEqual(["A1", "A2"]);
    const uids = first.changes.map((c) => first.byId[c.id]!.uid);
    const second = first.changes[1]!;
    const accepted = step(markDecided(first.ledger, [first.byId[second.id]!]), acceptInBaseline(base, second), now);
    expect(accepted.tags).toEqual(["A1"]);
    // Undo: the old baseline again.
    const undone = step(accepted.ledger, base, now);
    expect(undone.tags).toEqual(["A1", "A2"]);
    expect(undone.changes.map((c) => undone.byId[c.id]!.uid)).toEqual(uids);
  });

  it("7. a large review keeps every open item's number through storing and reopening", () => {
    const many = Array.from({ length: KEPT + 100 }, (_, i) => input(`c${i}`, { oldText: `w${i}`, newText: `v${i}`, pos: i * 10 }));
    const first = assign(emptyLedger(), many, 1000);
    const back = parseLedger(serializeLedger(first.ledger));
    expect(back.entries).toHaveLength(KEPT + 100);
    const reopened = assign(back, many, 2000);
    expect(many.map((m) => tagOf(reopened.byId[m.id]!))).toEqual(many.map((m) => tagOf(first.byId[m.id]!)));
    expect(reopened.byId[`c${KEPT + 99}`]!.n).toBe(KEPT + 100);
  });

  it("7. dropping old decided history keeps the decision totals", () => {
    const many = Array.from({ length: KEPT + 50 }, (_, i) => input(`c${i}`, { oldText: `w${i}`, newText: `v${i}`, pos: i * 10, letter: i % 2 ? "A" : "Y" }));
    const first = assign(emptyLedger(), many, 1000);
    // All but the last ten were decided.
    const decided = markDecided(first.ledger, many.slice(0, -10).map((m) => first.byId[m.id]!));
    const before = tally(decided);
    const back = parseLedger(serializeLedger(decided));
    expect(back.entries.length).toBeLessThanOrEqual(KEPT);
    expect(back.entries.filter((e) => e.state === "open")).toHaveLength(10);
    expect(tally(back)).toEqual(before);
    expect(before).toMatchObject({ total: KEPT + 50, decided: KEPT + 40, open: 10 });
    // Stored again, the totals still hold.
    expect(tally(parseLedger(serializeLedger(back)))).toEqual(before);
  });
});
