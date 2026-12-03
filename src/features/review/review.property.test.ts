/** Property tests (seeded, deterministic) for diff, provenance lanes, the change list and merge3. */
import { describe, expect, it } from "vitest";
import { forSeeds, line, mutate, text, type Rng } from "../../lib/testRandom";
import { COMMENT_TOKEN, hasMarker } from "../comments/markerGrammar";
import { addCommentRaw, parseComments } from "../comments/markers";
import { acceptMany, computeChanges, rejectMany, type Granularity } from "./changes";
import { diffText, editHunks, splitLines, tokenize, type Hunk } from "./diff";
import { applyTextChange, lanesIn, lanesInit, lanesLength, parseLanes, serializeLanes, type Lane } from "./lanes";
import { merge3 } from "./merge3";

const RUNS = 250;

function applyHunks(a: string, b: string, hunks: Hunk[]): string {
  let out = "";
  let pos = 0;
  for (const h of [...hunks].sort((x, y) => x.aFrom - y.aFrom)) {
    expect(h.aFrom).toBeGreaterThanOrEqual(pos);
    out += a.slice(pos, h.aFrom) + b.slice(h.bFrom, h.bTo);
    pos = h.aTo;
  }
  return out + a.slice(pos);
}

/** Text that sometimes carries comments (so markers take part in every property). */
function doc(r: Rng): string {
  let t = text(r, 10);
  for (let i = 0, n = r.int(0, 2); i < n; i++) {
    const a = r.int(0, t.length);
    t = addCommentRaw(t, a, Math.min(t.length, a + r.int(0, 20)), { author: "A", time: "t", body: line(r, 2) }).text;
  }
  return t;
}

const MARKER_TOKENS = new RegExp(COMMENT_TOKEN, "g");
const markerList = (s: string) => (s.match(MARKER_TOKENS) ?? []).join("|");
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Edits of the visible text only: the editors treat markers as atoms, and never split a character. */
function edit(r: Rng, s: string): string {
  let out = s;
  for (let i = 0, n = r.int(1, 3); i < n; i++) {
    const next = mutate(r, out);
    // (and no backtick pair that turns a marker into code text: that is the user's own edit to the comment)
    if (markerList(next) === markerList(out) && !LONE_SURROGATE.test(next) && parseComments(next).length === parseComments(out).length && strayCount(next) === strayCount(out)) out = next;
  }
  return out;
}

describe("tokenize / splitLines / diff (property)", () => {
  it("tokens and lines cover the text exactly; markers are single tokens", () => {
    forSeeds(RUNS, (r) => {
      const s = doc(r);
      expect(tokenize(s).join("")).toBe(s);
      expect(splitLines(s).join("")).toBe(s);
      for (const t of tokenize(s)) if (hasMarker(t)) expect(t.endsWith("-->")).toBe(true);
    });
  });

  it("applying diffText's hunks to a gives b; editHunks too", () => {
    forSeeds(RUNS, (r) => {
      const a = doc(r);
      const b = r.bool(0.1) ? a : edit(r, a);
      expect(applyHunks(a, b, diffText(a, b))).toBe(b);
      expect(applyHunks(a, b, editHunks(a, b))).toBe(b);
      if (a === b) expect(diffText(a, b)).toEqual([]);
    });
  });
});

describe("provenance lanes (property)", () => {
  it("lanes always cover the current text, survive serialisation, and mark what was written", () => {
    forSeeds(RUNS, (r) => {
      let cur = doc(r);
      let lanes = lanesInit(cur.length);
      for (let i = 0, n = r.int(1, 6); i < n; i++) {
        const next = edit(r, cur);
        const lane: Lane = r.pick(["app", "incoming", "agent", "a:e1", "a:e2", "c:abc"] as const);
        lanes = applyTextChange(lanes, cur, next, lane);
        expect(lanesLength(lanes)).toBe(next.length);
        // text inserted by this edit carries its lane
        for (const h of editHunks(cur, next)) if (h.bTo > h.bFrom) expect(lanesIn(lanes, h.bFrom, h.bTo).has(lane)).toBe(true);
        cur = next;
      }
      expect(parseLanes(serializeLanes(lanes), cur.length)).toEqual(lanes);
      // a length mismatch (stale lanes) falls back to all-baseline instead of misattributing
      expect(parseLanes(serializeLanes(lanes), cur.length + 1)).toEqual(lanesInit(cur.length + 1));
      for (const t of lanes.tombs) expect(t.pos).toBeLessThanOrEqual(cur.length);
    });
  });
});

describe("change list: accept all / reject all (property)", () => {
  it("accepting every change leaves nothing to review; rejecting every change too; comments keep their pairing", () => {
    forSeeds(RUNS, (r) => {
      const base = doc(r);
      const cur = edit(r, base);
      const granularity = r.pick(["word", "sentence", "block"] as Granularity[]);
      const { changes } = computeChanges({ baseline: base, current: cur, granularity });
      const accepted = acceptMany(base, changes);
      expect(computeChanges({ baseline: accepted, current: cur, granularity }).changes).toEqual([]);
      const rejected = rejectMany(cur, changes);
      expect(computeChanges({ baseline: base, current: rejected, granularity }).changes).toEqual([]);
      expect(parseComments(accepted)).toHaveLength(parseComments(base).length);
      expect(parseComments(rejected)).toHaveLength(parseComments(cur).length);
      // ids are unique and offsets ordered
      expect(new Set(changes.map((c) => c.id)).size).toBe(changes.length);
      for (const c of changes) expect(c.curFrom).toBeLessThanOrEqual(c.curTo);
    });
  });
});

describe("merge3 (property)", () => {
  it("trivial cases", () => {
    forSeeds(RUNS, (r) => {
      const b = doc(r);
      const o = edit(r, b);
      expect(merge3(b, o, b)).toEqual({ ok: true, text: o });
      expect(merge3(b, b, o)).toEqual({ ok: true, text: o });
      expect(merge3(b, o, o)).toEqual({ ok: true, text: o });
    });
  });

  it("edits to lines far apart merge cleanly and keep both", () => {
    forSeeds(RUNS, (r) => {
      const n = r.int(8, 20);
      const lines = Array.from({ length: n }, (_, i) => `line ${i} ${line(r, 4)}\n`);
      const base = lines.join("");
      const i = r.int(0, n - 5);
      const j = r.int(i + 3, n - 1);
      const ours = [...lines];
      const theirs = [...lines];
      ours[i] = r.bool(0.2) ? "" : `ours ${line(r, 3)}\n`;
      theirs[j] = r.bool(0.2) ? "" : `theirs ${line(r, 3)}\n`;
      if (r.bool(0.3)) theirs.splice(j, 0, `inserted ${line(r, 2)}\n`);
      // theirs (with its insertion at or after j) plus ours' line i, which sits before any of that
      const expected = theirs.map((l, k) => (k === i ? ours[i]! : l)).join("");
      const m = merge3(base, ours.join(""), theirs.join(""));
      expect(m).toEqual({ ok: true, text: expected });
    });
  });

  it("a successful merge never cuts or loses a comment marker", () => {
    forSeeds(RUNS, (r) => {
      const b = doc(r);
      const o = edit(r, b);
      const t = edit(r, b);
      const m = merge3(b, o, t);
      if (!m.ok) return;
      const markers = (s: string) => (s.match(MARKER_TOKENS) ?? []).length;
      expect(markers(m.text)).toBe(parseComments(m.text).reduce((n, c) => n + c.tokens.length, 0) + strayCount(m.text));
      // markers were not edited on either side, so every comment survives the merge paired
      expect(strayCount(m.text)).toBe(strayCount(b));
      expect(parseComments(m.text)).toHaveLength(parseComments(b).length);
    });
  });
});

/** Markers that pair with nothing (an edit that removed one end on one side) are allowed; count them. */
function strayCount(s: string): number {
  const paired = parseComments(s).reduce((n, c) => n + c.tokens.length, 0);
  const all = (s.match(MARKER_TOKENS) ?? []).length;
  return all - paired;
}
