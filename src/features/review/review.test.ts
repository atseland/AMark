import { describe, expect, it } from "vitest";
import { diffText, diffWords, editHunks, tokenize } from "./diff";
import { acceptInBaseline, computeChanges, originFromLanes, groupHunks, rejectInCurrent, rejectMany, acceptMany } from "./changes";
import { applyEdit, applyTextChange, lanesInit, lanesIn, parseLanes, serializeLanes } from "./lanes";
import { merge3, merge3Words } from "./merge3";
import { addCommentRaw, addReplyRaw, openMarker, parseComments, stripMarkers } from "../comments/markers";

const A = { author: "Ann", time: "2026-01-01T10:00:00Z" };

function apply(a: string, b: string, hunks: ReturnType<typeof diffText>): string {
  let out = a;
  for (const h of [...hunks].reverse()) out = out.slice(0, h.aFrom) + b.slice(h.bFrom, h.bTo) + out.slice(h.aTo);
  return out;
}

describe("diff", () => {
  it("tokenises words, spaces, punctuation and keeps markers whole", () => {
    expect(tokenize("Hello, wörld  2x")).toEqual(["Hello", ",", " ", "wörld", "  ", "2x"]);
    const m = openMarker({ ...A, body: "a b" });
    expect(tokenize(`x${m}y`)).toEqual(["x", m, "y"]);
  });

  it("produces hunks that transform a into b", () => {
    const cases: Array<[string, string]> = [
      ["", "new"],
      ["old", ""],
      ["same\n", "same\n"],
      ["The quick brown fox.\nSecond line.\n", "The slow brown fox jumps.\nSecond line.\nThird.\n"],
      ["a b c d e f g\n", "a x c d y f g h\n"],
      ["line1\nline2\nline3\n", "line1\nline3\nline4\n"],
    ];
    for (const [a, b] of cases) expect(apply(a, b, diffText(a, b)), JSON.stringify([a, b])).toBe(b);
  });

  it("works at word granularity inside a line", () => {
    const h = diffWords("The quick brown fox", "The slow brown fox");
    expect(h).toEqual([{ aFrom: 4, aTo: 9, bFrom: 4, bTo: 8 }]);
  });

  it("randomised: hunks always reproduce the target", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const words = ["alpha", "beta", "gamma", "delta", ".", "\n", "\n\n", " ", "eps"];
    const gen = () => Array.from({ length: 30 + Math.floor(rnd() * 30) }, () => words[Math.floor(rnd() * words.length)]).join(" ");
    for (let i = 0; i < 60; i++) {
      const a = gen();
      const b = gen();
      expect(apply(a, b, diffText(a, b))).toBe(b);
    }
  });

  it("editHunks is one hunk for typing", () => {
    expect(editHunks("hello world", "hello brave world")).toEqual([{ aFrom: 6, aTo: 6, bFrom: 6, bTo: 12 }]);
    expect(editHunks("same", "same")).toEqual([]);
  });

  it("editHunks keeps untouched text between two far edits out of the hunks", () => {
    const mid = " the unchanged middle part of the document that is quite long, long enough to matter, ";
    const a = "alpha" + mid + "omega";
    const b = "ALPHA" + mid + "OMEGA";
    const hs = editHunks(a, b);
    expect(hs).toHaveLength(2);
    expect(hs[0]).toMatchObject({ aFrom: 0, aTo: 5 });
    expect(hs[1]!.aFrom).toBe(a.length - 5);
  });
});

describe("changes", () => {
  const base = "The quick brown fox jumps over the lazy dog. It was a sunny day.\n\nSecond paragraph here.\n";

  it("lists changes with kind, old and new text", () => {
    const cur = "The quick red fox jumps over the lazy dog. It was a sunny day.\n\nSecond paragraph here, with more.\n";
    const { changes } = computeChanges({ baseline: base, current: cur, granularity: "word" });
    expect(changes.map((c) => [c.id.replace(/-.*/, ""), c.kind, c.oldText, c.newText])).toEqual([
      ["ch1", "replace", "brown", "red"],
      ["ch2", "insert", "", ", with more"],
    ]);
  });

  it("keeps an edit and an appended section apart", () => {
    const a = "Final paragraph closes the document.\n";
    const b = "Final paragraph wraps up the document.\n\n## Appended\n\nA new note.\n";
    const { changes } = computeChanges({ baseline: a, current: b, granularity: "sentence" });
    expect(changes.map((c) => [c.kind, c.oldText, c.newText])).toEqual([
      ["replace", "closes", "wraps up"],
      ["insert", "", "\n## Appended\n\nA new note.\n"],
    ]);
  });

  it("groups by sentence and by block", () => {
    const cur = "The slow brown fox leaps over the lazy dog. It was a sunny day.\n\nSecond paragraph here.\n";
    const hunks = diffText(base, cur);
    expect(hunks.length).toBeGreaterThan(1);
    expect(groupHunks(base, hunks, "word").length).toBe(hunks.length);
    expect(groupHunks(base, hunks, "sentence")).toHaveLength(1);
    expect(groupHunks(base, hunks, "block")).toHaveLength(1);
    const far = "The slow brown fox jumps over the lazy dog. It was a rainy day.\n\nSecond paragraph here.\n";
    expect(computeChanges({ baseline: base, current: far, granularity: "sentence" }).changes).toHaveLength(2);
    expect(computeChanges({ baseline: base, current: far, granularity: "block" }).changes).toHaveLength(1);
  });

  it("accept folds into the baseline, reject restores the document", () => {
    const cur = "The quick red fox jumps over the lazy dog. It was a sunny day.\n\nSecond paragraph here.\n\nNew third.\n";
    const { changes } = computeChanges({ baseline: base, current: cur, granularity: "word" });
    expect(changes).toHaveLength(2);
    const b1 = acceptInBaseline(base, changes[0]!);
    expect(computeChanges({ baseline: b1, current: cur, granularity: "word" }).changes).toHaveLength(1);
    expect(rejectInCurrent(cur, changes[1]!)).toBe(cur.replace("\nNew third.\n", ""));
    expect(rejectMany(cur, changes)).toBe(base);
    expect(acceptMany(base, changes)).toBe(cur);
  });

  it("restores deleted text on reject", () => {
    const cur = base.replace(" jumps over the lazy dog", "");
    const { changes } = computeChanges({ baseline: base, current: cur });
    expect(changes).toHaveLength(1);
    expect(changes[0]!.kind).toBe("delete");
    expect(rejectInCurrent(cur, changes[0]!)).toBe(base);
  });

  it("ignores comment markers when diffing and keeps them when rejecting", () => {
    const withComment = addCommentRaw(base, 4, 9, { ...A, body: "why quick?" }).text;
    expect(computeChanges({ baseline: base, current: withComment }).changes).toHaveLength(0);
    // an edit inside the commented text
    const edited = withComment.replace("quick<!--amark-end-->", "speedy<!--amark-end-->");
    const { changes } = computeChanges({ baseline: base, current: edited, granularity: "word" });
    expect(changes).toHaveLength(1);
    expect(changes[0]!.oldText).toBe("quick");
    const rejected = rejectInCurrent(edited, changes[0]!);
    expect(stripMarkers(rejected)).toBe(base);
    expect(rejected).toContain(openMarker({ ...A, body: "why quick?" }));
    expect(rejected).toContain("<!--amark-end-->");
  });

  it("never splits a marker that sits inside an inserted range", () => {
    const cur = base + "Extra " + openMarker({ ...A, body: "x y z" }) + "inserted words" + "<!--amark-end-->" + " end.\n";
    const { changes } = computeChanges({ baseline: base, current: cur });
    expect(changes).toHaveLength(1);
    const c = changes[0]!;
    expect(c.newText).toBe("Extra inserted words end.\n");
    const rejected = rejectInCurrent(cur, c);
    expect(stripMarkers(rejected)).toBe(base);
    // the marker pair survives intact, in order
    expect(rejected.indexOf("<!--amark: ")).toBeLessThan(rejected.indexOf("<!--amark-end-->"));
    expect(rejected.match(/<!--amark/g)).toHaveLength(2);
  });

  it("hides cosmetic Markdown-only differences", () => {
    const cur = base.replace("quick", "**quick**");
    expect(computeChanges({ baseline: base, current: cur }).changes).toHaveLength(0);
    expect(computeChanges({ baseline: "- a\n- b\n", current: "* a\n* b\n" }).changes).toHaveLength(0);
  });

  it("resolves origins through the lookup", () => {
    const cur = "Hello brave world";
    const { changes } = computeChanges({ baseline: "Hello world", current: cur, originOf: (f, t) => (cur.slice(f, t).includes("brave") ? "incoming" : "in-app") });
    expect(changes[0]!.origin).toBe("incoming");
  });
});

describe("lanes", () => {
  it("tracks inserted ranges per origin", () => {
    let l = lanesInit(11); // "hello world"
    l = applyTextChange(l, "hello world", "hello brave world", "app");
    l = applyTextChange(l, "hello brave world", "hello brave world!!", "incoming");
    expect(lanesIn(l, 6, 12)).toEqual(new Set(["app"]));
    expect(lanesIn(l, 17, 19)).toEqual(new Set(["incoming"]));
    expect(lanesIn(l, 0, 5)).toEqual(new Set(["base"]));
    expect(lanesIn(l, 10, 19).size).toBe(3);
  });

  it("remembers who deleted text and shifts tombstones", () => {
    let l = lanesInit(11);
    l = applyEdit(l, 5, 11, 0, "incoming"); // delete " world"
    expect(l.tombs).toEqual([{ pos: 5, lane: "incoming" }]);
    l = applyEdit(l, 0, 0, 3, "app"); // type before it
    expect(l.tombs).toEqual([{ pos: 8, lane: "incoming" }]);
    expect(lanesIn(l, 8, 8)).toEqual(new Set(["incoming"]));
  });

  it("a restore clears provenance", () => {
    let l = lanesInit(5);
    l = applyEdit(l, 1, 3, 4, "app");
    l = applyEdit(l, 1, 5, 2, "base");
    expect(lanesIn(l, 0, 7)).toEqual(new Set(["base"]));
  });

  it("serialises and rejects stale maps", () => {
    const l = applyEdit(lanesInit(4), 1, 2, 3, "agent");
    expect(parseLanes(serializeLanes(l), 6)).toEqual(l);
    expect(parseLanes(serializeLanes(l), 7)).toEqual(lanesInit(7));
    expect(parseLanes("garbage", 3)).toEqual(lanesInit(3));
  });
});

describe("merge3", () => {
  const base = "one\ntwo\nthree\nfour\nfive\n";
  it("takes the changed side when only one side moved", () => {
    expect(merge3(base, base, "one\n2\nthree\nfour\nfive\n")).toEqual({ ok: true, text: "one\n2\nthree\nfour\nfive\n" });
    expect(merge3(base, "ONE\ntwo\nthree\nfour\nfive\n", base)).toEqual({ ok: true, text: "ONE\ntwo\nthree\nfour\nfive\n" });
  });
  it("merges edits in different places", () => {
    const r = merge3(base, "ONE\ntwo\nthree\nfour\nfive\n", "one\ntwo\nthree\nfour\nFIVE\nsix\n");
    expect(r).toEqual({ ok: true, text: "ONE\ntwo\nthree\nfour\nFIVE\nsix\n" });
  });
  it("accepts identical edits on both sides", () => {
    expect(merge3(base, "one\nTWO\nthree\nfour\nfive\n", "one\nTWO\nthree\nfour\nfive\n").ok).toBe(true);
    const r = merge3(base, "one\nTWO\nthree\nfour\nfive\nsix\n", "one\nTWO\nthree\nfour\nfive\n");
    expect(r).toEqual({ ok: true, text: "one\nTWO\nthree\nfour\nfive\nsix\n" });
  });
  it("merges different words of the same line", () => {
    const b = "The quick brown fox jumps over the lazy dog.\n";
    const ours = "The quick red fox jumps over the lazy dog.\n";
    const theirs = "The quick brown fox leaps over the lazy dog.\n";
    expect(merge3(b, ours, theirs)).toEqual({ ok: true, text: "The quick red fox leaps over the lazy dog.\n" });
  });
  it("reports a conflict when both change the same words", () => {
    expect(merge3("a b c\n", "a X c\n", "a Y c\n")).toEqual({ ok: false });
    expect(merge3("a\n", "a\nours\n", "a\ntheirs\n")).toEqual({ ok: false });
  });
  it("keeps a typed-in-flight edit and an outside append", () => {
    const b = "# Title\n\nPara one.\n";
    const ours = "# Title\n\nPara one is being typed\n";
    const theirs = "# Title\n\nPara one.\n\nAppended by agent.\n";
    const r = merge3(b, ours, theirs);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain("Appended by agent.");
      expect(r.text).toContain("being typed");
    }
  });
  it("never splits comment markers", () => {
    const m = openMarker({ ...A, body: "some note here" });
    const b = `Hello ${m}world<!--amark-end--> end\n`;
    const ours = `Hello ${m}world<!--amark-end--> end!\n`;
    const theirs = `Hello there ${m}world<!--amark-end--> end\n`;
    const r = merge3Words(b, ours, theirs);
    expect(r).toBe(`Hello there ${m}world<!--amark-end--> end!\n`);
  });
  it("randomised: independent single-line edits always merge", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i} content`);
    const b = lines.join("\n") + "\n";
    for (let i = 0; i < 12; i++) {
      for (let j = i + 2; j < 12; j += 3) {
        const o = [...lines];
        o[i] = "OURS " + o[i];
        const t = [...lines];
        t[j] = "THEIRS " + t[j];
        const r = merge3(b, o.join("\n") + "\n", t.join("\n") + "\n");
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.text).toBe(lines.map((l, k) => (k === i ? "OURS " + l : k === j ? "THEIRS " + l : l)).join("\n") + "\n");
      }
    }
  });
});

describe("accept and reject keep comment markers paired", () => {
  const OPEN = '<!--amark: {"author":"A","time":"t"}@@why-->';
  const END = "<!--amark-end-->";
  const count = (s: string, needle: string) => s.split(needle).length - 1;

  it("reviewer's case: `red` commented inside `red fox` -> `blue bear`", () => {
    const baseline = `${OPEN}red${END} fox\n`;
    const current = `${OPEN}blue${END} bear\n`;
    const { changes } = computeChanges({ baseline, current, granularity: "sentence" });
    expect(changes).toHaveLength(1);
    // reject: text back, the comment is still one open/end pair around (a superset of) its anchor
    const rejected = rejectInCurrent(current, changes[0]!);
    expect(stripMarkers(rejected)).toBe("red fox\n");
    expect(count(rejected, OPEN)).toBe(1);
    expect(count(rejected, END)).toBe(1);
    expect(parseComments(rejected)).toHaveLength(1);
    expect(rejected).toBe(`${OPEN}red fox${END}\n`);
    // accept: baseline takes the new text, markers survive paired
    const accepted = acceptInBaseline(baseline, changes[0]!);
    expect(stripMarkers(accepted)).toBe("blue bear\n");
    expect(count(accepted, OPEN)).toBe(1);
    expect(count(accepted, END)).toBe(1);
    expect(parseComments(accepted)).toHaveLength(1);
  });

  it("comment opening inside the replaced span and closing after it stays paired", () => {
    const baseline = `one two ${OPEN}three four${END} five\n`;
    const current = `one 2 ${OPEN}3 four${END} five\n`;
    const { changes } = computeChanges({ baseline, current, granularity: "word" });
    const out = changes.reduce((t, c) => rejectInCurrent(t, c), current);
    expect(stripMarkers(out)).toBe("one two three four five\n");
    expect(parseComments(out)).toHaveLength(1);
    expect(count(out, OPEN)).toBe(1);
    expect(count(out, END)).toBe(1);
  });

  it("two comments wrapping the replaced text are both kept, nested", () => {
    const o2 = '<!--amark: second-->';
    const baseline = `a ${OPEN}${o2}old${END}${END} z\n`;
    const current = `a ${OPEN}${o2}new${END}${END} z\n`;
    const { changes } = computeChanges({ baseline, current, granularity: "word" });
    const rejected = rejectInCurrent(current, changes[0]!);
    expect(parseComments(rejected)).toHaveLength(2);
    expect(count(rejected, END)).toBe(2);
    expect(stripMarkers(rejected)).toBe("a old z\n");
  });

  it("never drops or duplicates a marker, whatever the edit", () => {
    const docs = [
      `${OPEN}alpha${END} beta ${OPEN}gamma delta${END} eps\n`,
      `x ${OPEN}alpha beta${END} y\n\n${OPEN}para two${END}\n`,
    ];
    for (const d of docs) {
      const markers = (s: string) => count(s, "<!--amark:") + count(s, END);
      const v = stripMarkers(d);
      for (let from = 0; from < v.length; from += 3) {
        for (let len = 0; len < 8; len += 3) {
          const edited = v.slice(0, from) + "ZZ" + v.slice(from + len);
          const cur = d; // current has markers; baseline = edited text
          const { changes } = computeChanges({ baseline: edited, current: cur, granularity: "word" });
          const out = rejectMany(cur, changes);
          expect(markers(out)).toBe(markers(cur));
          expect(parseComments(out)).toHaveLength(parseComments(cur).length);
          expect(stripMarkers(out)).toBe(edited);
        }
      }
    }
  });
});

describe("merge3 shared edits", () => {
  it("does not duplicate an insertion both sides made next to a replacement", () => {
    const r = merge3("alpha beta", "ALPHA shared beta", "alpha shared beta");
    expect(r).toEqual({ ok: true, text: "ALPHA shared beta" });
    expect(merge3("alpha beta", "alpha shared beta", "ALPHA shared beta")).toEqual({ ok: true, text: "ALPHA shared beta" });
  });

  function rng(seed: number) {
    let s = seed >>> 0;
    return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  }
  const WORDS = ["alpha", "beta", "gamma", "delta", "eps", "zeta", "eta", "theta"];
  function doc(r: () => number): string {
    const lines: string[] = [];
    for (let i = 0; i < 1 + Math.floor(r() * 4); i++) {
      const w: string[] = [];
      for (let j = 0; j < 2 + Math.floor(r() * 6); j++) w.push(WORDS[Math.floor(r() * WORDS.length)]!);
      lines.push(w.join(" "));
    }
    return lines.join("\n") + "\n";
  }
  function mutate(t: string, r: () => number): string {
    const toks = t.split(/(\s+)/);
    const n = 1 + Math.floor(r() * 3);
    for (let k = 0; k < n; k++) {
      const i = Math.floor(r() * toks.length);
      const op = r();
      if (op < 0.4) toks[i] = WORDS[Math.floor(r() * WORDS.length)]!.toUpperCase();
      else if (op < 0.7) toks.splice(i, 0, "ins" + Math.floor(r() * 9), " ");
      else toks.splice(i, 1);
    }
    return toks.join("");
  }

  it("merge(base,x,x)==x, merge(base,base,y)==y, merge(base,x,base)==x", () => {
    const r = rng(7);
    for (let n = 0; n < 400; n++) {
      const base = doc(r);
      const x = mutate(base, r);
      const y = mutate(x, r);
      expect(merge3(base, x, x)).toEqual({ ok: true, text: x });
      expect(merge3(base, base, y)).toEqual({ ok: true, text: y });
      expect(merge3(base, x, base)).toEqual({ ok: true, text: x });
    }
  });
});

describe("comment markers in review", () => {
  const commented = 'The <!--amark: {"author":"A","time":"t"}@@why-->quick brown<!--amark-end--> fox.\n';

  it("keeps markers whole in the tokeniser and out of the compared text", () => {
    const m = '<!--amark: {"author":"A","time":"t"}@@a b-->';
    expect(tokenize(`x${m}y<!--amark-end-->`)).toEqual(["x", m, "y", "<!--amark-end-->"]);
    expect(computeChanges({ baseline: "The quick brown fox.\n", current: commented }).changes).toEqual([]);
  });

  it("shows no change for a reply", () => {
    const replied = addReplyRaw(commented, "c1", { body: "because" });
    expect(computeChanges({ baseline: commented, current: replied }).changes).toEqual([]);
  });

  it("accept and reject move markers as written", () => {
    const edited = commented.replace("quick", "slow");
    const { changes } = computeChanges({ baseline: commented, current: edited, granularity: "word" });
    expect(rejectInCurrent(edited, changes[0]!)).toBe(commented);
    expect(acceptInBaseline(commented, changes[0]!)).toBe(edited);
  });

  it("exports with change markers and leaves comments as written", async () => {
    const { markupChanges } = await import("./exportMarkup");
    const edited = commented.replace("fox", "dog");
    const out = markupChanges(edited, computeChanges({ baseline: commented, current: edited, granularity: "word" }).changes)!;
    expect(out).toBe(edited.replace("dog", "<!--amark-del-->fox<!--amark-end-del--><!--amark-ins-->dog<!--amark-end-ins-->"));
  });
});

describe("export markup", () => {
  it("wraps pending insertions and deletions for the exporter", async () => {
    const { markupChanges } = await import("./exportMarkup");
    const baseline = "The quick brown fox.\n\nSecond.\n";
    const current = "The quick red fox.\n\nSecond.\n\nThird.\n";
    const { changes } = computeChanges({ baseline, current, granularity: "word" });
    const out = markupChanges(current, changes)!;
    expect(out).toContain("<!--amark-del-->brown<!--amark-end-del--><!--amark-ins-->red<!--amark-end-ins-->");
    expect(out).toContain("<!--amark-ins-->");
    expect(out.replace(/<!--amark-(end-)?(ins|del)-->/g, "").replace("brown", "")).toBe(current.replace("red", "red"));
    expect(markupChanges(current, [])).toBeNull();
  });

  it("puts the author and time into the markers when they are known", async () => {
    const { markupChanges, changeAuthor } = await import("./exportMarkup");
    const { changes } = computeChanges({ baseline: "The brown fox.\n", current: "The red fox.\n", granularity: "word" });
    const out = markupChanges("The red fox.\n", changes, () => ({ author: "Ann <a@b>-->", time: "2026-01-02T03:04:05+01:00" }))!;
    const json = String.raw`{"author":"Ann \u003ca\u0040b\u003e--\u003e","time":"2026-01-02T03:04:05+01:00"}`;
    expect(out).toContain(`<!--amark-del: ${json}-->brown<!--amark-end-del-->`);
    expect(out).toContain(`<!--amark-ins: ${json}-->red<!--amark-end-ins-->`);
    expect(JSON.parse(json).author).toBe("Ann <a@b>-->");
    const commit = (hash: string, author: string, date: string) => ({ hash, short: hash, author, coauthors: [] as string[], date, subject: "s" });
    const audit = { commits: [commit("c1", "Ann", "2026-01-01T00:00:00Z"), { ...commit("c2", "Bob", "2026-01-02T00:00:00Z"), coauthors: ["Claude"] }] };
    expect(changeAuthor({ origin: "incoming", attribution: { commits: ["c1", "c2"], uncommitted: false } }, audit)).toEqual({ author: "Bob, with Claude", time: "2026-01-02T00:00:00Z" });
    expect(changeAuthor({ origin: "incoming", attribution: { commits: ["c1"], uncommitted: true } }, audit)).toBeNull();
    expect(changeAuthor({ origin: "agent" }, null)).toEqual({ author: "AMark agent" });
    expect(changeAuthor({ origin: "in-app" }, null)).toBeNull();
  });
});

describe("origin of a deletion next to repeated text", () => {
  // "jul. X." -> "jul.": the cut can sit before or after the first "." and the two diffs
  // (provenance prev->next, review baseline->current) need not pick the same place.
  const BASE = "# T\n\nOne. Two.\n\nVi lanserer foer jul. Teamet bestaar av tre personer.\n";
  const CUR = "# T\n\nOne. Two.\n\nVi lanserer foer jul.\n";
  const origins = (lane: "app" | "incoming" | "agent", prev = BASE) => {
    const lanes = applyTextChange(lanesInit(prev.length), prev, CUR, lane);
    return computeChanges({ baseline: BASE, current: CUR, originOf: (f, t, s) => originFromLanes(lanesIn(lanes, f, t, s)) }).changes.map((c) => [c.kind, c.origin]);
  };
  it("is labelled by who deleted it", () => {
    expect(origins("incoming")).toEqual([["delete", "incoming"]]);
    expect(origins("agent")).toEqual([["delete", "agent"]]);
    expect(origins("app")).toEqual([["delete", "in-app"]]);
  });
  it("still matches when the provenance diff placed the cut differently", () => {
    // a tombstone one character before the review diff's cut ("jul" | ".") is the same deletion
    const lanes = { runs: [{ len: CUR.length, lane: "base" as const }], tombs: [{ pos: CUR.length - 2, lane: "incoming" as const }] };
    const c = computeChanges({ baseline: BASE, current: CUR, originOf: (f, t, s) => originFromLanes(lanesIn(lanes, f, t, s)) }).changes;
    expect(c.map((x) => x.origin)).toEqual(["incoming"]);
  });
});
