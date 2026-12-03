/** Property tests (seeded, deterministic) for the comment marker format. */
import { describe, expect, it } from "vitest";
import { forSeeds, line, text, word } from "../../lib/testRandom";
import { hasMarker } from "./markerGrammar";
import { addCommentRaw, addReplyRaw, decodePayload, deleteCommentRaw, encodePayload, escapeBody, parseComments, scanMarkers, stripMarkers, unescapeBody } from "./markers";

const RUNS = 300;

/** What a body looks like after a round trip: line breaks normalised, `-->` defused. */
const normalisedBody = (b: string) => b.replace(/\r\n|\r/g, "\n").replace(/-->/g, "-- >");

function body(r: ReturnType<typeof import("../../lib/testRandom").rng>): string {
  const parts: string[] = [];
  const n = r.int(1, 6);
  for (let i = 0; i < n; i++) parts.push(r.bool(0.2) ? r.pick(["\n", "\r\n", "\\", "\\n", "-->", "--", "@@", "{", "}", '"', "<", ">"]) : word(r));
  return parts.join(r.bool() ? " " : "");
}

describe("marker payloads (property)", () => {
  it("escape / unescape round trip", () => {
    forSeeds(RUNS, (r) => {
      const b = body(r);
      expect(unescapeBody(escapeBody(b))).toBe(normalisedBody(b));
      expect(escapeBody(b)).not.toMatch(/\n|-->/);
    });
  });

  it("encode / decode round trip, with and without author and time", () => {
    forSeeds(RUNS, (r) => {
      const e = { body: body(r), ...(r.bool(0.7) ? { author: r.bool(0.2) ? "" : line(r, 2), time: "2026-12-02T10:00:00Z" } : {}) };
      const enc = encodePayload(e);
      expect(enc).not.toMatch(/\n|-->/);
      const d = decodePayload(enc);
      expect(d.body).toBe(normalisedBody(e.body));
      if ("author" in e) expect(d.author).toBe(e.author);
    });
  });
});

describe("comments in a document (property)", () => {
  it("adding a comment never changes the visible text; deleting it restores the document byte for byte", () => {
    forSeeds(RUNS, (r) => {
      const raw = text(r);
      const a = r.int(0, raw.length);
      const b = r.int(a, Math.min(raw.length, a + 30));
      const entry = { author: "A", time: "t", body: body(r) };
      const withComment = addCommentRaw(raw, a, b, entry).text;
      expect(stripMarkers(withComment)).toBe(raw);
      const cs = parseComments(withComment);
      expect(cs).toHaveLength(1);
      expect(cs[0]!.body).toBe(normalisedBody(entry.body));
      const withReply = addReplyRaw(withComment, cs[0]!.id, { author: "B", time: "t", body: body(r) });
      expect(stripMarkers(withReply)).toBe(raw);
      expect(parseComments(withReply)[0]!.replies).toHaveLength(1);
      expect(deleteCommentRaw(withReply, cs[0]!.id)).toBe(raw);
    });
  });

  it("several comments, nested or side by side, keep their pairing", () => {
    forSeeds(150, (r) => {
      let raw = text(r, 12);
      const plain = raw;
      const n = r.int(2, 5);
      for (let i = 0; i < n; i++) {
        const vis = stripMarkers(raw).length;
        const a = r.int(0, vis);
        const b = r.int(a, Math.min(vis, a + 40));
        // Visible offsets -> raw offsets: place relative to the visible text through a fresh parse.
        const map: number[] = [];
        let k = 0;
        const markers = scanMarkers(raw);
        for (let p = 0; p <= raw.length; p++) {
          const m = markers.find((x) => p >= x.from && p < x.to);
          if (m) continue;
          map[k++] = p;
        }
        raw = addCommentRaw(raw, map[a] ?? raw.length, map[b] ?? raw.length, { author: "A", time: "t", body: `c${i}` }).text;
      }
      expect(stripMarkers(raw)).toBe(plain);
      const cs = parseComments(raw);
      expect(cs).toHaveLength(n);
      for (const c of cs) expect(c.anchorFrom).toBeLessThanOrEqual(c.anchorTo);
      // delete them all, in random order (ids are positional, so parse again each time)
      for (let left = parseComments(raw); left.length; left = parseComments(raw)) raw = deleteCommentRaw(raw, r.pick(left).id);
      expect(raw).toBe(plain);
    });
  });

  it("scanning arbitrary text never throws and finds only whole markers", () => {
    forSeeds(RUNS, (r) => {
      const pieces = ["<!--amark: x-->", "<!--amark-end-->", "<!--amark-reply: y-->", "<!--amark", "-->", "<!--", "amark-end", '<!-- amark-cite {"source":"s"} -->', '<!--amark-cite {"source":"s"}-->', "\n", line(r, 3)];
      let s = "";
      for (let i = 0, n = r.int(1, 12); i < n; i++) s += r.pick(pieces);
      const ms = scanMarkers(s);
      for (const m of ms) {
        const t = s.slice(m.from, m.to);
        expect(hasMarker(t) && t.startsWith("<!--") && t.endsWith("-->")).toBe(true);
        expect(t.startsWith("<!--amark-cite")).toBe(false);
      }
      expect(() => parseComments(s)).not.toThrow();
      expect(() => stripMarkers(s)).not.toThrow();
    });
  });
});

describe("comments never land inside code", () => {
  it("an anchor that ends inside an inline code span covers the whole span", () => {
    const raw = "Use `npm run build` now.\n";
    const at = raw.indexOf("run");
    const { text } = addCommentRaw(raw, raw.indexOf("Use"), at, { body: "x" });
    expect(parseComments(text)).toHaveLength(1);
    expect(stripMarkers(text)).toBe(raw);
    expect(text).toContain("`npm run build`<!--amark-end-->");
  });

  it("an anchor inside a fenced block covers the block from outside its fence lines", () => {
    const raw = "Intro.\n\n```js\nlet x = 1;\n```\n\nAfter.\n";
    const at = raw.indexOf("x = 1");
    const { text } = addCommentRaw(raw, at, at + 5, { body: "why" });
    const cs = parseComments(text);
    expect(cs).toHaveLength(1);
    expect(stripMarkers(text)).toBe(raw);
    // the fences are still at the start of their lines and nothing was added to them
    expect(text).toMatch(/\n```js\nlet x = 1;\n```\n/);
    expect(text.slice(cs[0]!.anchorFrom, cs[0]!.anchorTo)).toContain("```js");
  });

  it("random anchors: markers never sit in code, the visible text never changes", () => {
    forSeeds(150, (r) => {
      const blocks = [line(r), "`" + line(r, 3) + "`", "```\n" + line(r) + "\n" + line(r) + "\n```", "    indented " + word(r), "~~~py\n" + line(r) + "\n~~~", line(r) + " `code " + word(r) + "` " + line(r, 2)];
      const parts: string[] = [];
      for (let i = 0, n = r.int(2, 6); i < n; i++) parts.push(r.pick(blocks));
      const raw = parts.join("\n\n") + "\n";
      const a = r.int(0, raw.length);
      const b = r.int(a, raw.length);
      const { text } = addCommentRaw(raw, a, b, { author: "A", time: "t", body: "note" });
      expect(stripMarkers(text)).toBe(raw);
      expect(parseComments(text)).toHaveLength(1);
    });
  });
});
