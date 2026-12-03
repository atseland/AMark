/**
 * M9 fixes from phase 6, round 2, A: removed text is split between writers only where the record
 * proves whose removal it was; otherwise the edit stays one change, as before the split existed.
 */
import { describe, expect, it } from "vitest";
import { reviewOfFile } from "./pending";
import type { Change } from "./changes";
import { applyTextChange, lanesInit, parseLanes, serializeLanes, type Lane, type Lanes } from "./lanes";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}

const start = (baseline: string): State => ({ baseline, text: baseline, lanes: lanesInit(baseline.length) });
const write = (s: State, next: string, lane: Lane): State => ({ ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) });
const changesOfLanes = (s: State, lanes: string): Change[] => {
  const row = { path: "/p/a.md", content: s.baseline, origin_kind: "file", origin_ref: null, lanes, disk_text: s.text, ledger: null, current: s.text, conflict: null };
  return reviewOfFile("/p/a.md", row, [], "sentence", 0).changes;
};
const changesOf = (s: State): Change[] => changesOfLanes(s, serializeLanes(s.lanes));
const shape = (cs: Change[]) => cs.map((c) => [c.origin, c.oldText, c.newText]);

describe("round 2, A1: whose removal it was", () => {
  it("keeps the agent's removal the agent's next to your replacement", () => {
    let s = start("Payment is due within 30 days and late fees do not apply.\n");
    s = write(s, s.text.replace("30", "45"), "app");
    s = write(s, s.text.replace(" days and late fees do not apply", "days"), "a:e1");
    expect(shape(changesOf(s))).toEqual([
      ["in-app", "30", "45"],
      ["agent", " days and late fees do not apply", "days"],
    ]);
  });

  it("the other order: your removal stays yours next to the agent's replacement", () => {
    let s = start("Payment is due within 30 days and late fees do not apply.\n");
    s = write(s, s.text.replace(" days and late fees do not apply", "days"), "a:e1");
    s = write(s, s.text.replace("30", "45"), "app");
    expect(shape(changesOf(s))).toEqual([
      ["in-app", "30", "45"],
      ["agent", " days and late fees do not apply", "days"],
    ]);
  });

  it("does not hide an agent's removal behind your word next to it", () => {
    let s = start("The offer is not binding until signed by both.\n");
    s = write(s, s.text.replace("not", "NOT"), "app");
    s = write(s, s.text.replace(" binding until signed", "!!"), "a:e1");
    const cs = changesOf(s);
    expect(cs.some((c) => c.origin === "agent" && c.oldText.includes("binding until signed"))).toBe(true);
    expect(cs.find((c) => c.origin === "in-app")?.oldText ?? "").not.toContain("binding");
  });

  it("an agent deletion with your insertion at its place: each is its writer's, both orders", () => {
    let s = start("Fees do not apply late.\n");
    s = write(s, s.text.replace(" not", ""), "a:e1");
    s = write(s, s.text.replace("do apply", "do NEVER apply"), "app");
    expect(shape(changesOf(s)).sort()).toEqual([
      ["agent", "not ", ""],
      ["in-app", "", "NEVER "],
    ].sort());
    let t = start("Fees do not apply late.\n");
    t = write(t, t.text.replace(" not", ""), "app");
    t = write(t, t.text.replace("do apply", "do NEVER apply"), "a:e1");
    expect(shape(changesOf(t)).sort()).toEqual([
      ["agent", "", "NEVER "],
      ["in-app", "not ", ""],
    ].sort());
  });

  it("shows a punctuation-only piece when the edit beside it removes words", () => {
    let s = start("Pay now.\n");
    s = write(s, s.text.replace("now", "later"), "app");
    s = write(s, s.text.replace("later", "later!!"), "a:e1");
    expect(changesOf(s).some((c) => c.origin === "agent")).toBe(true);
  });
});

describe("round 2, A2: neighbouring replacements and deletions of two writers", () => {
  it("abcd: outside ab→XY and agent cd→ZZ are two changes with their own old text", () => {
    let s = start("abcd\n");
    s = write(s, "XYcd\n", "incoming");
    s = write(s, "XYZZ\n", "a:e1");
    expect(shape(changesOf(s))).toEqual([
      ["incoming", "ab", "XY"],
      ["agent", "cd", "ZZ"],
    ]);
  });

  it("abcd: adjacent deletions by outside and agent are two deletions", () => {
    let s = start("abcd\n");
    s = write(s, "cd\n", "incoming");
    s = write(s, "\n", "a:e1");
    expect(shape(changesOf(s))).toEqual([
      ["incoming", "ab", ""],
      ["agent", "cd", ""],
    ]);
  });
});

describe("round 2, A: when the record cannot prove it", () => {
  it("lanes stored without the removed text keep touching edits one mixed change", () => {
    let s = start("abcd\n");
    s = write(s, "XYcd\n", "incoming");
    s = write(s, "XYZZ\n", "a:e1");
    // As stored before the removed text was recorded: tombstones (or none) without text.
    const old = JSON.stringify({ r: [[2, "incoming"], [2, "a:e1"], [1, "base"]], t: [] });
    const cs = changesOfLanes(s, old);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ origin: "mixed", oldText: "abcd", newText: "XYZZ" });
  });
});

describe("round 2, D11: a damaged lanes record", () => {
  it("drops only the bad entries", () => {
    const good = { r: [[3, "app"], [2, "base"]], t: [[3, "a:e1", "x"]] };
    expect(parseLanes(JSON.stringify({ ...good, p: [[0, null]] }), 5)).toEqual({ runs: [{ len: 3, lane: "app" }, { len: 2, lane: "base" }], tombs: [{ pos: 3, lane: "a:e1", text: "x" }] });
    expect(parseLanes(JSON.stringify({ ...good, p: {} }), 5).runs).toEqual([{ len: 3, lane: "app" }, { len: 2, lane: "base" }]);
    const bad = parseLanes(JSON.stringify({ r: good.r, t: [[3, null], [99, "app"], "x", [1, "app", 5], [2, "incoming", "y"]] }), 5);
    expect(bad.runs).toHaveLength(2);
    expect(bad.tombs).toEqual([{ pos: 2, lane: "incoming", text: "y" }]);
  });
});
