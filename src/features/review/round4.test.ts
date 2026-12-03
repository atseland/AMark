/**
 * M9 fixes from phase 6, round 4: the reproductions of the round-3 re-checks, pure (the record, the
 * changes and the decisions as the service applies them).
 */
import { describe, expect, it } from "vitest";
import { acceptMany, computeChanges, isCosmetic, rejectMany, type Change } from "./changes";
import { decisionSet, footnoteProblems, jointAccept, leftBehind } from "./footnotes";
import { r2Problems } from "./invariants";
import { applyTextChange, lanesInit, type Lane, type Lanes } from "./lanes";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}
const start = (baseline: string): State => ({ baseline, text: baseline, lanes: lanesInit(baseline.length) });
const write = (s: State, next: string, lane: Lane): State => ({ ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) });
const changes = (s: State): Change[] => computeChanges({ baseline: s.baseline, current: s.text, lanes: s.lanes }).changes;

describe("round 4, 1: joining or splitting words and numbers, or a sign before a number, is never hidden", () => {
  const shown: Array<[string, string, string]> = [
    ["The offer is not able to be withdrawn.\n", "not able", "notable"],
    ["See the therapist on Monday.\n", "therapist", "the rapist"],
    ["Deliver 10-20 units by May.\n", "10-20", "1020"],
    ["The balance is 500 EUR.\n", "500", "-500"],
    ["Pay 5 000 now.\n", "5 000", "5000"],
    ["Items 3 4 are void.\n", "3 4", "34"],
    ["The limit is 100 units.\n", "100", ">100"],
    ["Rate: 1.5% -2% for late.\n", "-2%", "2%"],
    ["This is not binding.\n", "not", "no t"],
    ["Approx ~50 people.\n", "~50", "50"],
    ["Score A-B wins.\n", "A-B", "A+B"],
    ["x_y and non-refundable deposit.\n", "non-refundable", "nonrefundable"],
    ["It is 5 #1 thing\n", "5 #1", "51"],
    ["now here\n", "now here", "nowhere"],
    ["Meet at 10 - 2 pm\n", "10 - 2", "102"],
    ["The fee is 15 000 EUR.\n", "15 000", "1 5000"],
  ];
  for (const [base, a, b] of shown) {
    it(`${JSON.stringify(a)} → ${JSON.stringify(b)}`, () => {
      let s = start(base);
      s = write(s, s.text.replace(a, b), "a:e1");
      expect(changes(s).length).toBeGreaterThan(0);
      expect(isCosmetic(a, b)).toBe(false);
    });
  }
  it("formatting and spacing alone stay hidden", () => {
    expect(isCosmetic("plain words", "**plain** words")).toBe(true);
    expect(isCosmetic("a  b", "a b")).toBe(true);
    expect(isCosmetic("\n- item\n", "\n* item\n")).toBe(true);
    // Round 5: a strikethrough is never formatting only.
    expect(isCosmetic("~~gone~~ word", "gone word")).toBe(false);
  });
});

describe("round 4, 2: an insertion is yours only with proof", () => {
  it("a record that cannot give back the baseline shows nothing as You (Astra #1)", () => {
    const lanes: Lanes = { runs: [{ len: 8, lane: "base" }, { len: 5, lane: "app" }, { len: 3, lane: "base" }], tombs: [] };
    const cs = computeChanges({ baseline: "end", current: "foreign mine end", lanes }).changes;
    expect(cs.length).toBeGreaterThan(0);
    for (const c of cs) expect(c.origin).not.toBe("in-app");
  });
});

describe("round 4: footnote halves in code are no footnotes", () => {
  it("inline code and code blocks are not scanned", () => {
    expect([...footnoteProblems("Write `[^old]` like `[^old]`.\n")]).toEqual([]);
    expect([...footnoteProblems("```\n[^old]\n```\n")]).toEqual([]);
    expect([...footnoteProblems("Real[^x] here.\n")]).toEqual(["ref:x"]);
  });
});

describe("round 4: footnotes never lock you out; a half left behind is said", () => {
  const rejectWords = (s: State, c: Change) => {
    const set = decisionSet(changes(s), [c]);
    return leftBehind("reject", s.baseline, s.text, set, () => rejectMany(s.text, set));
  };
  const acceptWords = (s: State, c: Change) => {
    const set = decisionSet(changes(s), [c]);
    return leftBehind("accept", s.baseline, s.text, set, () => acceptMany(s.baseline, set));
  };

  it("rejecting the only agent change is allowed and says what it leaves (Astra #3)", () => {
    let s = start("Claim.\n\n[^x]: Fixed.\n");
    s = write(s, "Claim[^x].\n\n[^x]: Fixed.\n", "a:e1");
    const [c] = changes(s);
    expect(rejectWords(s, c!)).toEqual(["the definition of [^x] now has nothing referring to it"]);
  });

  it("a reference and a definition from two agent calls: either can be decided alone, with a warning (Astra #4, Fable #2)", () => {
    let s = start("Cat.\n\nDog.\n");
    s = write(s, "Cat.[^x]\n\nDog.\n", "a:e1");
    s = write(s, "Cat.[^x]\n\nDog.\n\n[^x]: Source.\n", "a:e2");
    const cs = changes(s);
    expect(cs).toHaveLength(2);
    const [ref, def] = cs;
    expect(rejectWords(s, ref!)).toEqual(["the definition of [^x] now has nothing referring to it"]);
    expect(rejectWords(s, def!)).toEqual(["[^x] now has no definition"]);
    expect(acceptWords(s, ref!)).toEqual(["in the accepted text, [^x] has no definition"]);
    // The card offers to accept both.
    expect(jointAccept(cs, ref!, s.baseline, s.text).map((c) => c.id)).toEqual([def!.id]);
    expect(jointAccept(cs, def!, s.baseline, s.text).map((c) => c.id)).toEqual([ref!.id]);
  });

  it("a rename is not paired: an unrelated edit on its line is decided alone (Astra)", () => {
    let s = start("Bad claim[^old].\n\n[^old]: S.\n");
    s = write(s, s.text.replace("claim[^old]", "claim[^new]"), "a:e1");
    s = write(s, s.text.replace("Bad", "Good"), "a:e1");
    s = write(s, s.text.replace("[^old]: S.", "[^new]: S."), "a:e1");
    const cs = changes(s);
    expect(cs.every((c) => !c.partners)).toBe(true);
  });

  it("reverting inline-code examples warns of nothing (Astra)", () => {
    let s = start("Write `x` and `y`.\n");
    s = write(s, "Write `[^old]` and `[^old]`.\n", "a:e1");
    for (const c of changes(s)) expect(rejectWords(s, c)).toEqual([]);
  });

  it("a whole footnote decided whole warns of nothing", () => {
    let s = start("Cat.\n\nDog.\n");
    s = write(s, "Cat.[^x]\n\nDog.\n\n[^x]: Source\n", "a:e1");
    for (const c of changes(s)) expect(rejectWords(s, c)).toEqual([]);
  });
});

describe("round 4, 5: a big rewrite keeps an untouched Outside paragraph Outside's (Astra #6)", () => {
  it("5,000 paragraphs, Outside in paragraph 2,500, the agent rewriting every other one", () => {
    const N = 5000;
    const paras = Array.from({ length: N }, (_, i) => `Paragraph ${i} says something.`);
    let s = start(paras.join("\n\n") + "\n");
    const outside = [...paras];
    outside[2501] = "Paragraph 2501 states something else.";
    s = write(s, outside.join("\n\n") + "\n", "incoming");
    const agent = outside.map((p, i) => (i % 2 === 0 ? `Paragraph ${i} was rewritten.` : p));
    s = write(s, agent.join("\n\n") + "\n", "a:e1");
    const cs = changes(s);
    const out = cs.filter((c) => c.newText.includes("states"));
    expect(out).toHaveLength(1);
    expect(out[0]!.origin).toBe("incoming");
    expect(out[0]!.newText).not.toContain("rewritten");
  }, 60000);
});

describe("round 4, 6: R2 by replay: the operations left are the ones there were, however they are cut", () => {
  const B = "Pay the fee now, then sign the form.";
  let n = 0;
  /** A change of `writer` putting `ins` in place of `B`'s [from, to). */
  const ch = (writer: string, from: number, to: number, ins: string, base = B): Change => ({
    id: `c${++n}`,
    kind: "replace",
    origin: "agent",
    writer,
    baseFrom: from,
    baseTo: to,
    curFrom: from,
    curTo: from + ins.length,
    oldText: base.slice(from, to),
    newText: ins,
    cosmetic: false,
  });
  const at = (s: string, base = B) => base.indexOf(s);
  const fee = () => ch("a:e1", at("fee"), at("fee") + 3, "charge");
  const form = () => ch("a:e2", at("form"), at("form") + 4, "contract");
  const comma = () => ch("a:e1", at(","), at(",") + 1, ";");

  it("is clean when the others are as they were, and when one writer's edit is cut in two", () => {
    const [a, b, c] = [fee(), comma(), form()];
    expect(r2Problems(B, [a, b, c], new Set([c.id]), "reject", B, [a, b])).toEqual([]);
    // The same edit of a:e1 shown as one change from "fee" to ",".
    const whole = ch("a:e1", at("fee"), at(",") + 1, "charge now;");
    expect(r2Problems(B, [a, b, c], new Set([c.id]), "reject", B, [whole])).toEqual([]);
  });

  it("catches a punctuation mark moved from one change to another", () => {
    const [a, b, c] = [fee(), comma(), form()];
    const moved = ch("a:e2", at("form"), at("form") + 4, "contract;");
    const noComma = ch("a:e1", at(","), at(",") + 1, "");
    expect(r2Problems(B, [a, b, c], new Set([a.id]), "reject", B, [noComma, moved])).not.toEqual([]);
  });

  it("catches words put in another order", () => {
    const [a, c] = [ch("a:e1", at("now"), at("now") + 3, "today at once"), form()];
    const swapped = ch("a:e1", at("now"), at("now") + 3, "at once today");
    expect(r2Problems(B, [a, c], new Set([c.id]), "reject", B, [swapped])).not.toEqual([]);
  });

  it("catches text passed from one agent call to another", () => {
    const [a, c] = [fee(), form()];
    const other = ch("a:e2", at("fee"), at("fee") + 3, "charge");
    expect(r2Problems(B, [a, c], new Set([c.id]), "reject", B, [other])).not.toEqual([]);
  });

  it("after an acceptance, reads the others in the accepted baseline", () => {
    const [a, c] = [fee(), form()];
    const after = B.replace("fee", "charge");
    const moved = ch("a:e2", at("form", after), at("form", after) + 4, "contract", after);
    expect(r2Problems(B, [a, c], new Set([a.id]), "accept", after, [moved])).toEqual([]);
    const lost = ch("a:e2", at("form", after), at("form", after) + 4, "contracts", after);
    expect(r2Problems(B, [a, c], new Set([a.id]), "accept", after, [lost])).not.toEqual([]);
  });
});
