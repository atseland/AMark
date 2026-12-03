/**
 * M9 fixes from phase 6, round 3. R1: no text is labelled You unless the record proves it. R2: a
 * decision touches only its own change. The reproductions of the round-3 reviews, pure (the record,
 * the changes and the decisions as the service applies them).
 */
import { describe, expect, it } from "vitest";
import { acceptWithLanes, computeChanges, rejectWithLanes, type Change } from "./changes";
import { editHunks } from "./diff";
import { decisionSet } from "./footnotes";
import { r2Problems } from "./invariants";
import { applyTextChange, carryLanes, lanesInit, type Lane, type Lanes } from "./lanes";
import { originLabel } from "./words";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}
const start = (baseline: string): State => ({ baseline, text: baseline, lanes: lanesInit(baseline.length) });
const write = (s: State, next: string, lane: Lane): State => ({ ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) });
const changes = (s: State): Change[] => computeChanges({ baseline: s.baseline, current: s.text, lanes: s.lanes }).changes;
const reject = (s: State, c: Change): State => {
  const r = rejectWithLanes(s.text, s.lanes, decisionSet(changes(s), [c]));
  return { baseline: s.baseline, text: r.text, lanes: r.lanes };
};
const accept = (s: State, c: Change): State => {
  const a = acceptWithLanes(s.baseline, s.lanes, decisionSet(changes(s), [c]));
  return { baseline: a.baseline, text: s.text, lanes: a.lanes };
};
/** R2: after deciding `c` (and its footnote's other half), every other change is still there as it was. */
function keepsOthers(s: State, c: Change, after: State) {
  const all = (x: State) => computeChanges({ baseline: x.baseline, current: x.text, lanes: x.lanes }).all;
  const decided = new Set(decisionSet(changes(s), [c]).map((x) => x.id));
  const verb = after.baseline === s.baseline ? "reject" : "accept";
  expect(r2Problems(s.baseline, all(s), decided, verb, after.baseline, all(after))).toEqual([]);
}

describe("round 3, 1: a decision settles only its own removals", () => {
  it("abcdefgh: rejecting Outside's ab leaves Outside's ef and the agent's cd", () => {
    let s = start("abcdefgh\n");
    s = write(s, "cdefgh\n", "incoming");
    s = write(s, "cdgh\n", "incoming");
    s = write(s, "gh\n", "a:e1");
    const cs = changes(s);
    const ab = cs.find((c) => c.origin === "incoming" && c.oldText.startsWith("ab"))!;
    expect(ab).toBeDefined();
    const after = reject(s, ab);
    expect(after.text).toBe("abgh\n");
    keepsOthers(s, ab, after);
  });

  it("the contract: deciding any one change leaves the others as they were", () => {
    let s = start("1. Payment is due in 30 days. Late fees apply. Interest accrues daily. The buyer bears all costs.\n");
    s = write(s, s.text.replace(" Late fees apply.", ""), "app");
    s = write(s, s.text.replace("Payment is due in 30 days. Interest accrues daily.", "Thanks!"), "a:e1");
    const cs = changes(s);
    expect(cs.some((c) => c.origin === "agent")).toBe(true);
    for (const c of cs) {
      keepsOthers(s, c, reject(s, c));
      keepsOthers(s, c, accept(s, c));
    }
  });
});

describe("round 3, 1: removals keep their baseline order", () => {
  it("taking back your text keeps the agent's removal between two of yours (fuzz seed 51791)", () => {
    let s = start("wa\n- wb\n\nwc, wd..\n");
    s = write(s, s.text.replace(", ", " A0 "), "a:e2");
    s = write(s, s.text.slice(0, 4) + "u0" + s.text.slice(19), "app");
    s = write(s, "u1" + s.text.slice(2), "app");
    s = write(s, s.text.slice(0, 6) + "A1" + s.text.slice(6), "a:e1");
    s = write(s, s.text.slice(0, 4) + s.text.slice(8), "app");
    expect(s.text).toBe("u1\n-\n");
    const cs = changes(s);
    // Your "wa" → "u1" is proven yours, also before the other change is decided.
    expect(cs.find((c) => c.oldText === "wa")?.origin).toBe("in-app");
    const other = cs.find((c) => c.oldText !== "wa")!;
    keepsOthers(s, other, reject(s, other));
    keepsOthers(s, other, accept(s, other));
  });
});

describe("round 3, R1: never You without proof", () => {
  it("2: an agent deletion inside your pending text makes it both of yours", () => {
    let s = start("Terms.\n");
    s = write(s, "Terms.\n\nDo not send money to Bob.\n", "app");
    s = write(s, s.text.replace("Do not send", "Do send"), "a:e1");
    const cs = changes(s);
    expect(cs.some((c) => c.origin === "in-app")).toBe(false);
    expect(cs.some((c) => c.origin === "mixed" && c.authors?.includes("agent"))).toBe(true);
  });

  it("2: the agent taking over your 30→45 is not shown as only yours or only the agent's", () => {
    let s = start("Payment is due within 30 days.\n");
    s = write(s, s.text.replace("30", "45"), "app");
    s = write(s, s.text.replace("within 45", "under90"), "a:e1");
    const cs = changes(s);
    expect(cs.find((c) => c.newText.includes("under90"))?.origin).toBe("mixed");
    expect(cs.some((c) => c.origin === "in-app")).toBe(false);
  });

  it("13: your deleting the agent's replacement keeps the agent in the change", () => {
    let s = start("Pay in 30 days.\n");
    s = write(s, s.text.replace("30 days", "two weeks"), "a:e1");
    s = write(s, s.text.replace(" two weeks", ""), "app");
    const cs = changes(s);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.origin).toBe("mixed");
  });

  it("3: an agent's coarse rewrite keeps Outside's untouched X Outside's", () => {
    let s = start("abcdef\n");
    s = write(s, "abcXdef\n", "incoming");
    s = write(s, "AbcXdeF\n", "a:e1");
    const cs = changes(s);
    for (const c of cs) if (c.newText.includes("X")) expect(c.origin).not.toBe("agent");
    const x = cs.find((c) => c.newText.includes("X"))!;
    // Accepting the agent's changes never takes Outside's X along.
    for (const c of cs.filter((y) => y.origin === "agent")) expect(c.newText).not.toContain("X");
    expect(x).toBeDefined();
  });

  it("a change whose lane set is empty is not You", () => {
    const base = "abc def\n";
    const cur = "abc XYZ def\n";
    // A record that says nothing about the inserted text (all baseline), as a broken record could.
    const lanes: Lanes = { runs: [{ len: cur.length, lane: "base" }], tombs: [] };
    const cs = computeChanges({ baseline: base, current: cur, lanes }).changes;
    expect(cs).toHaveLength(1);
    expect(cs[0]!.origin).not.toBe("in-app");
  });

  it("an unproven record shows your replacement as not known, never as only yours", () => {
    let s = start("Pay 30 now.\n");
    s = write(s, s.text.replace("30", "45"), "app");
    const legacy: Lanes = { runs: s.lanes.runs, tombs: [] };
    const cs = computeChanges({ baseline: s.baseline, current: s.text, lanes: legacy }).changes;
    expect(cs.map((c) => c.origin)).toEqual(["mixed"]);
  });
});

describe("round 3, 8 and 9: text whose writer is not proven", () => {
  it("8: what an editor Undo puts back (lane unknown) is shown as Writer not known, never as You", () => {
    let s = start("Pay in 30 days.\n");
    s = write(s, s.text.replace("30 days", "two weeks"), "unknown");
    const cs = changes(s);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.origin).not.toBe("in-app");
    expect(cs[0]!.unproven).toBe(true);
    expect(originLabel(cs[0]!)).toBe("Writer not known");
  });

  it("9: undoing an accept with a record that no longer fits the text labels nothing You", () => {
    let s = start("Pay in 30 days.\n");
    s = write(s, s.text.replace("30", "45"), "a:e1");
    const [c] = changes(s);
    const accepted = accept(s, c!);
    // Meanwhile something wrote "Net " and the record of the text now is lost (it no longer fits).
    const now = "Net " + accepted.text;
    const broken: Lanes = lanesInit(3);
    const lanes = carryLanes(s.lanes, s.text, broken, now);
    const cs = computeChanges({ baseline: s.baseline, current: now, lanes }).changes;
    expect(cs.some((x) => x.newText.includes("Net"))).toBe(true);
    for (const x of cs) if (x.newText.includes("Net")) expect(x.origin).not.toBe("in-app");
  });

  it("9: undoing an accept keeps an agent edit made in between the agent's", () => {
    let s = start("Pay in 30 days.\n");
    s = write(s, s.text.replace("30", "45"), "a:e1");
    const [c] = changes(s);
    const ac = accept(s, c!);
    const mid = write(ac, ac.text.replace("days", "weeks"), "a:e2");
    const lanes = carryLanes(s.lanes, s.text, mid.lanes, mid.text);
    const cs = computeChanges({ baseline: s.baseline, current: mid.text, lanes }).changes;
    expect(cs.find((x) => x.newText.includes("weeks"))?.origin).toBe("agent");
    expect(cs.some((x) => x.origin === "in-app")).toBe(false);
  });
});

describe("round 3, 10: the record's diff at the start of the text", () => {
  it("replays to the new text", () => {
    const cases: Array<[string, string]> = [
      ["\nabc", "Xnew"],
      ["\n\nabc def", "X\n\nabc deF"],
      ["abc", "\nabc"],
    ];
    for (const [a, b] of cases) {
      let out = a;
      for (const h of [...editHunks(a, b)].reverse()) out = out.slice(0, h.aFrom) + b.slice(h.bFrom, h.bTo) + out.slice(h.aTo);
      expect(out).toBe(b);
    }
  });
});

describe("round 3, 5: a plain agent lane never pairs", () => {
  it("a reference and a definition stored as plain `agent` are decided on their own", () => {
    let s = start("Cat.\n\nDog.\n");
    s = write(s, "Cat.[^x]\n\nDog.\n\n[^x]: Source\n", "agent");
    const cs = changes(s);
    expect(cs.filter((c) => c.newText.includes("[^x]"))).toHaveLength(2);
    expect(cs.every((c) => !c.partners)).toBe(true);
  });

  it("the same with an edit id pairs", () => {
    let s = start("Cat.\n\nDog.\n");
    s = write(s, "Cat.[^x]\n\nDog.\n\n[^x]: Source\n", "a:e1");
    expect(changes(s).some((c) => c.partners?.length)).toBe(true);
  });
});

describe("round 3, 12: footnote partners in a long document", () => {
  it("800 citations of one edit are paired in well under a second", () => {
    const N = 800;
    const paras = Array.from({ length: N }, (_, i) => `Paragraph ${i} says something.`);
    const base = paras.join("\n\n") + "\n";
    let s = start(base);
    const ps = [...paras];
    const defs: string[] = [];
    for (let i = 0; i < N; i++) {
      ps[i] = `${paras[i]}[^n${i}]`;
      defs.push(`[^n${i}]: Source ${i}.`);
      s = write(s, ps.join("\n\n") + "\n\n" + defs.join("\n") + "\n", "a:e1");
    }
    const t = performance.now();
    const cs = changes(s);
    const ms = performance.now() - t;
    expect(cs.some((c) => c.partners?.length)).toBe(true);
    // Was 13 s here (quadratic in the notes); now well under a second.
    expect(ms).toBeLessThan(1500);
  });
});
