/** The marker grammar, against the fixture the Rust side reads too. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { indexMarkdown } from "../../lib/mdChunks";
import { isPlainHtmlComment } from "../editor/htmlComments";
import { parseMarkdown } from "../editor/fidelity";
import { tokenize } from "../review/diff";
import { replaceKeepingMarkers } from "../review/changes";
import { trimmedPreview } from "../review/words";
import { isCiteComment, parseCitations } from "../sources/citations";
import { readableCitations } from "../sources/readable";
import { hasMarker, PREFIX } from "./markerGrammar";
import { addCommentRaw, addReplyRaw, deleteCommentRaw, parseComments, scanMarkers, stripMarkers } from "./markers";
import { protectMarkers, unprotectMarkers } from "./protect";

interface Case {
  name: string;
  markdown: string;
  /** Every comment and change marker, in order. */
  markers: string[];
  comments: Array<{ body: string; author: string | null; anchor: string; replies: string[] }>;
  /** The text with the markers of paired comments removed. */
  stripped: string;
}

const CASES = JSON.parse(readFileSync("src-tauri/src/marker_grammar/fixtures/markers.json", "utf8")) as Case[];
const SRC = "src_0123456789abcdef";
const isCommentMarker = (m: string) => !/^<!--[a-z]+-(?:end-)?(?:ins|del)\b/.test(m);
const otherComments = (c: Case) => (c.markdown.match(/<!--[^\n]*?-->/g) ?? []).filter((x) => !c.markers.includes(x));

describe("marker grammar (shared fixtures)", () => {
  it("has its prefix and every shared case", () => {
    expect(PREFIX).toBe("amark");
    expect(CASES.length).toBeGreaterThanOrEqual(15);
  });

  it.each(CASES)("$name", (c) => {
    expect(
      parseComments(c.markdown).map((p) => ({ body: p.body, author: p.author ?? null, anchor: stripMarkers(c.markdown.slice(p.anchorFrom, p.anchorTo)), replies: p.replies.map((r) => r.body) })),
    ).toEqual(c.comments);
    expect(stripMarkers(c.markdown)).toBe(c.stripped);
    expect(hasMarker(c.markdown)).toBe(c.markers.length > 0);
    for (const m of c.markers) {
      expect(isPlainHtmlComment(m), m).toBe(false);
      expect(protectMarkers(m), m).toBe(`\u200b${m}`);
      expect(unprotectMarkers(protectMarkers(m)), m).toBe(m);
      expect(trimmedPreview(`a${m}b`), m).toBe("ab");
      expect(isCiteComment(m, SRC), m).toBe(false);
      expect(readableCitations(m), m).toBe(m);
      if (isCommentMarker(m)) expect(tokenize(m), m).toEqual([m]);
    }
    for (const o of otherComments(c)) {
      expect(isPlainHtmlComment(o), o).toBe(true);
      expect(protectMarkers(o), o).toBe(o);
      expect(scanMarkers(o), o).toEqual([]);
      expect(tokenize(o).length, o).toBeGreaterThan(1);
    }
  });
});

describe("markers and citation comments do not collide", () => {
  const cite = `<!-- amark-cite {"source":"${SRC}"} -->`;
  const def = `X.[^amark-00000004]\n\n[^amark-00000004]: [T](https://example.org) “a quoted sentence” ${cite}\n`;

  it("a citation survives commenting, replying and resolving around it", () => {
    const from = def.indexOf("“a quoted");
    const { text } = addCommentRaw(def, from, def.length - 1, { author: "A", time: "t", body: "check" });
    expect(parseCitations(text)).toHaveLength(1);
    const replied = addReplyRaw(text, "c1", { body: "ok" });
    expect(parseCitations(replied)).toHaveLength(1);
    expect(deleteCommentRaw(replied, "c1")).toBe(def);
    expect(replaceKeepingMarkers(def, from, from + 1, "”")).toBe(def.replace("“a", "”a"));
  });

  it("a marker is no citation, even with a citation in its body", () => {
    const m = `<!--${PREFIX}: amark-cite {"source":"${SRC}"}-->`;
    expect(isCiteComment(m, SRC)).toBe(false);
    expect(parseCitations(`[^amark-00000004]: “q” ${m}\n`)).toEqual([]);
  });

  it("only marker payloads are blanked before the Markdown parse", () => {
    // A backtick in a marker body must not open a code span; one in another comment is left to the parser.
    const t = `a <!--${PREFIX}: \`-->b<!--${PREFIX}-end--> \`c\`\n`;
    expect(indexMarkdown(t, parseMarkdown).code.map((r) => t.slice(r.from, r.to))).toEqual(["`c`"]);
  });
});
