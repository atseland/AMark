import { describe, expect, it } from "vitest";
import {
  addCommentRaw,
  addReplyRaw,
  applyOps,
  decodePayload,
  deleteCommentRaw,
  encodePayload,
  escapeBody,
  findAnchor,
  openMarker,
  parseComments,
  planAdd,
  replyMarker,
  scanMarkers,
  stripMarkers,
  unescapeBody,
  visibleText,
} from "./markers";

const A = { author: "Ann", time: "2026-01-01T10:00:00Z" };
const open = (body: string, e = A) => openMarker({ ...e, body });
const END = "<!--amark-end-->";

describe("payload encoding", () => {
  it("escapes newlines and backslashes and round-trips", () => {
    const body = "line one\nline two \\ back\\nslash";
    const esc = escapeBody(body);
    expect(esc).not.toContain("\n");
    expect(esc).toBe("line one\\nline two \\\\ back\\\\nslash");
    expect(unescapeBody(esc)).toBe(body);
  });
  it("keeps unknown escapes", () => {
    expect(unescapeBody("a\\tb")).toBe("a\\tb");
    expect(unescapeBody("trailing\\")).toBe("trailing\\");
  });
  it("never lets a body end the HTML comment", () => {
    expect(escapeBody("a --> b")).toBe("a -- > b");
    const c = parseComments(`${open("x --> y")}text${END}`);
    expect(c).toHaveLength(1);
    expect(c[0]!.body).toBe("x -- > y");
  });
  it("decodes authored and anonymous payloads", () => {
    expect(decodePayload('{"author":"Ann","time":"t"}@@hi\\nthere')).toEqual({ author: "Ann", time: "t", body: "hi\nthere" });
    expect(decodePayload("just a note")).toEqual({ body: "just a note" });
    expect(decodePayload("{not json}@@x")).toEqual({ body: "{not json}@@x" });
    expect(decodePayload('{"author":"A"}@@a@@b').body).toBe("a@@b");
  });
  it("writes authors with <, > and @ JSON-escaped", () => {
    const p = encodePayload({ author: "a@@b-->", time: "t", body: "x" });
    expect(p).not.toContain("-->");
    expect(p.indexOf("@@")).toBe(p.lastIndexOf("@@"));
    expect(decodePayload(p).author).toBe("a@@b-->");
  });
});

describe("parseComments", () => {
  it("parses a basic comment with offsets", () => {
    const text = `Hello ${open("Check this\nnow")}brave${END} world.`;
    const [c] = parseComments(text);
    expect(c).toMatchObject({ id: "c1", author: "Ann", body: "Check this\nnow" });
    expect(text.slice(c!.anchorFrom, c!.anchorTo)).toBe("brave");
    expect(text.slice(c!.open.from, c!.open.to)).toBe(open("Check this\nnow"));
    expect(stripMarkers(text)).toBe("Hello brave world.");
  });

  it("writes the documented payload shape byte for byte", () => {
    const raw = '<!--amark: {"author":"Ann","time":"2026-01-01T00:00:00Z"}@@Check this\\nline two-->brave<!--amark-end-->';
    const [c] = parseComments(raw);
    expect(c!.body).toBe("Check this\nline two");
    expect(open("Check this\nline two", { author: "Ann", time: "2026-01-01T00:00:00Z" })).toBe(raw.replace(END, "").replace("brave", ""));
  });

  it("parses replies placed right after the open marker", () => {
    const r1 = replyMarker({ author: "Bob", time: "t2", body: "Agreed" });
    const r2 = replyMarker({ body: "anon reply" });
    const text = `${open("Q?")}${r1}${r2}anchored${END}`;
    const [c] = parseComments(text);
    expect(c!.replies.map((r) => r.body)).toEqual(["Agreed", "anon reply"]);
    expect(c!.replies[0]!.author).toBe("Bob");
    expect(c!.anchorFrom).toBe(text.indexOf("anchored"));
  });

  it("reads the anonymous short form", () => {
    const [c] = parseComments("a <!--amark: quick note-->b<!--amark-end--> c");
    expect(c).toMatchObject({ body: "quick note", author: undefined });
  });

  it("handles adjacent and nested comments", () => {
    const text = `${open("1")}a${END}${open("2")}b${END} ${open("outer")}x ${open("inner")}y${END} z${END}`;
    const cs = parseComments(text);
    expect(cs.map((c) => c.body)).toEqual(["1", "2", "outer", "inner"]);
    const [, , outer, inner] = cs;
    expect(text.slice(outer!.anchorFrom, outer!.anchorTo)).toContain("y");
    expect(text.slice(inner!.anchorFrom, inner!.anchorTo)).toBe("y");
    expect(outer!.anchorFrom).toBeLessThan(inner!.anchorFrom);
    expect(outer!.anchorTo).toBeGreaterThan(inner!.anchorTo);
  });

  it("supports anchors spanning several lines", () => {
    const text = `Intro\n\n${open("multi")}first line\nsecond line\n\nthird${END}\n`;
    const [c] = parseComments(text);
    expect(text.slice(c!.anchorFrom, c!.anchorTo)).toBe("first line\nsecond line\n\nthird");
  });

  it("leaves malformed markers as plain HTML", () => {
    const cases = [
      "<!--amark: never closed on this line\n-->anchored<!--amark-end-->",
      `${open("unclosed")}no end marker`,
      `stray ${END} end`,
      `${replyMarker({ body: "orphan" })}text`,
      "<!--amarkx: not ours-->t<!--amark-end-->",
      "<!-- amark: spaced-->t<!--amark-end-->",
    ];
    for (const c of cases) expect(parseComments(c), c).toHaveLength(0);
    expect(visibleText(cases[1]!).text).toBe(cases[1]);
  });

  it("does not treat a reply separated from its open marker by text as a reply", () => {
    const text = `${open("q")}some ${replyMarker({ body: "late" })}text${END}`;
    const [c] = parseComments(text);
    expect(c!.replies).toHaveLength(0);
  });

  it("ignores markers inside code", () => {
    const text = "```\n" + `${open("x")}a${END}\n` + "```\n\n`" + open("y") + "`\n";
    expect(parseComments(text)).toHaveLength(0);
  });

  it("scanMarkers keeps order and kinds", () => {
    const ms = scanMarkers(`${open("1")}a${END}`);
    expect(ms.map((m) => m.kind)).toEqual(["open", "end"]);
  });
});

describe("editing", () => {
  const base = "The quick brown fox jumps over the lazy dog.";

  it("adds a comment around a range and parses it back", () => {
    const from = base.indexOf("quick");
    const { text } = addCommentRaw(base, from, from + "quick brown".length, { ...A, body: "why?" });
    expect(text).toBe(`The ${open("why?")}quick brown${END} fox jumps over the lazy dog.`);
    expect(stripMarkers(text)).toBe(base);
    expect(parseComments(text)[0]!.body).toBe("why?");
  });

  it("nests inside an existing comment instead of crossing it", () => {
    const one = addCommentRaw(base, 4, 15, { ...A, body: "one" }).text; // "quick brown"
    const vis = (s: string) => visibleText(s);
    // second range overlaps the first one partially: "brown fox"
    const v = vis(one);
    const f = v.text.indexOf("brown");
    const t = v.text.indexOf("fox") + 3;
    const two = addCommentRaw(one, v.rawIndex[f]!, v.rawIndex[t - 1]! + 1, { ...A, body: "two" }).text;
    const cs = parseComments(two);
    expect(cs).toHaveLength(2);
    expect(stripMarkers(two)).toBe(base);
    // the new anchor was cut back to stay inside the first comment
    const second = cs.find((c) => c.body === "two")!;
    expect(two.slice(second.anchorFrom, second.anchorTo)).toBe("brown");
  });

  it("allows comments on the same range (nested, same text)", () => {
    const a = addCommentRaw(base, 4, 9, { ...A, body: "a" }).text;
    const v = visibleText(a);
    const b = addCommentRaw(a, v.rawIndex[4]!, v.rawIndex[8]! + 1, { ...A, body: "b" }).text;
    const cs = parseComments(b);
    expect(cs.map((c) => b.slice(c.anchorFrom, c.anchorTo).replace(/<!--.*?-->/g, ""))).toEqual(["quick", "quick"]);
  });

  it("snaps a boundary that falls inside a marker", () => {
    const withC = addCommentRaw(base, 4, 9, { ...A, body: "a" }).text;
    const mid = withC.indexOf("<!--amark:") + 5;
    const r = addCommentRaw(withC, mid, withC.indexOf("quick") + 5, { ...A, body: "b" }).text;
    expect(parseComments(r)).toHaveLength(2);
    expect(stripMarkers(r)).toBe(base);
  });

  it("adds replies in order and deletes threads without touching the text", () => {
    let t = addCommentRaw(base, 4, 9, { ...A, body: "q" }).text;
    t = addReplyRaw(t, "c1", { author: "Bob", time: "t", body: "r1\nmore" });
    t = addReplyRaw(t, "c1", { author: "Ann", time: "t", body: "r2" });
    const [c] = parseComments(t);
    expect(c!.replies.map((r) => r.body)).toEqual(["r1\nmore", "r2"]);
    expect(t.slice(c!.anchorFrom, c!.anchorTo)).toBe("quick");
    expect(deleteCommentRaw(t, "c1")).toBe(base);
  });

  it("deleting an inner comment leaves the outer one intact", () => {
    let t = addCommentRaw(base, 4, 15, { ...A, body: "outer" }).text;
    const v = visibleText(t);
    t = addCommentRaw(t, v.rawIndex[10]!, v.rawIndex[14]! + 1, { ...A, body: "inner" }).text;
    const inner = parseComments(t).find((c) => c.body === "inner")!;
    const after = deleteCommentRaw(t, inner.id);
    const cs = parseComments(after);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.body).toBe("outer");
    expect(stripMarkers(after)).toBe(base);
  });

  it("applyOps places an end marker before a start marker at the same offset", () => {
    const { ops } = planAdd([], 3, 3, { body: "x" });
    expect(applyOps("abcdef", ops)).toBe(`abc${open("x", {} as never).replace(/^/, "")}${END}`.replace(/^abc/, "abc") + "def");
  });

  it("unknown comment ids throw", () => {
    expect(() => addReplyRaw(base, "c9", { body: "x" })).toThrow();
    expect(() => deleteCommentRaw(base, "c9")).toThrow();
  });

  it("round-trips: parse after a series of edits equals the intended structure", () => {
    let t = base;
    for (const word of ["quick", "fox", "lazy"]) {
      const f = findAnchor(t, word)!;
      t = addCommentRaw(t, f.from, f.to, { ...A, body: `about ${word}` }).text;
    }
    expect(parseComments(t).map((c) => c.body)).toEqual(["about quick", "about fox", "about lazy"]);
    expect(stripMarkers(t)).toBe(base);
  });
});

describe("findAnchor", () => {
  it("matches in marker-free text and counts occurrences", () => {
    const t = `one ${open("c")}two${END} two three two`;
    expect(findAnchor(t, "two", 2)).toMatchObject({ count: 3 });
    const f = findAnchor(t, "e two", 1)!;
    expect(t.slice(f.from, f.to)).toContain("two");
    expect(findAnchor(t, "missing")).toBeNull();
    expect(findAnchor(t, "two", 4)).toBeNull();
  });
});

describe("markers inside code of every kind are not markers", () => {
  const M = "<!--amark: x-->a<!--amark-end-->";
  it("ignores indented code, tilde fences with longer closers, and multi-backtick spans", () => {
    expect(parseComments(`para\n\n    ${M}\n`)).toHaveLength(0);
    expect(parseComments(`~~~~\n${M}\n~~~~~\n`)).toHaveLength(0);
    expect(parseComments("``a " + M + " b``\n")).toHaveLength(0);
    expect(parseComments("```js\n" + M + "\n```\n\nreal " + M + "\n")).toHaveLength(1);
    expect(parseComments(`- item\n\n  ${M}\n`)).toHaveLength(1); // list continuation is not code
  });
});
