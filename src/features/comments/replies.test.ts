/** Replies: a reply is one new marker in its thread, in the text and through the Source editor. */
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { forSeeds, line, text } from "../../lib/testRandom";
import { addCommentRaw, addReplyRaw, deleteCommentRaw, parseComments, stripMarkers, visibleText, type Comment } from "./markers";
import { makeSourceCommentBackend } from "./sourceExtension";

const TWO = 'Intro <!--amark: {"author":"Ann","time":"t"}@@Q-->one<!--amark-end--> and <!--amark: two--><!--amark-reply: r-->x<!--amark-end-->.\n';
const EMPTY = "a<!--amark: q--><!--amark-end-->b";
const SPACE = "<!--amark: q--><!--amark-reply: s--> <!--amark-end-->";
const REPLY = { author: "B", time: "t", body: "yes" };

describe("replies", () => {
  it("an empty anchor: the reply still goes before the end marker", () => {
    expect(addReplyRaw(EMPTY, "c1", { body: "r" })).toBe("a<!--amark: q--><!--amark-reply: r--><!--amark-end-->b");
    expect(addReplyRaw(SPACE, "c1", { body: "r" })).toBe("<!--amark: q--><!--amark-reply: s--><!--amark-reply: r--> <!--amark-end-->");
  });

  it("deleting a thread removes it and leaves the others as written", () => {
    expect(deleteCommentRaw(TWO, "c1")).toBe("Intro one and <!--amark: two--><!--amark-reply: r-->x<!--amark-end-->.\n");
  });

  it("a reply through the Source editor writes the same text, in one transaction", () => {
    for (const doc of [TWO, EMPTY, SPACE]) {
      for (const c of parseComments(doc)) {
        const view = new EditorView({ state: EditorState.create({ doc }) });
        expect(makeSourceCommentBackend(view).reply(c, REPLY)).toBe(true);
        expect(view.state.doc.toString()).toBe(addReplyRaw(doc, c.id, REPLY));
        view.destroy();
      }
    }
  });
});

const tokensOf = (s: string, c: Comment) => c.tokens.map((t) => s.slice(t.from, t.to));

describe("replies, token by token (property)", () => {
  it("a reply adds one marker to exactly its thread; deleting everything gives the text back", () => {
    forSeeds(300, (r) => {
      // No backticks: a marker at a line start can break a stray code span, which is not what is tested here.
      const plain = text(r).replaceAll("`", "'");
      let doc = plain;
      for (let i = 0, n = r.int(1, 3); i < n; i++) {
        // Anchors between visible characters, so no new comment lands inside a thread's markers.
        const v = visibleText(doc);
        const a = r.int(0, v.text.length);
        const b = Math.min(v.text.length, a + r.int(0, 25));
        const from = v.rawIndex[a]!;
        doc = addCommentRaw(doc, from, b > a ? v.rawIndex[b - 1]! + 1 : from, { author: "A", time: "t", body: line(r, 3) }).text;
        if (r.bool()) doc = addReplyRaw(doc, r.pick(parseComments(doc)).id, { body: line(r, 2) });
      }

      const target = r.pick(parseComments(doc));
      const replied = addReplyRaw(doc, target.id, { body: "added" });
      expect(stripMarkers(replied)).toBe(stripMarkers(doc));
      const after = parseComments(replied);
      expect(after).toHaveLength(parseComments(doc).length);
      for (const c of parseComments(doc)) {
        const now = after.find((x) => x.id === c.id)!;
        if (c.id === target.id) {
          expect(now.replies).toHaveLength(c.replies.length + 1);
          const kept = tokensOf(replied, now);
          kept.splice(c.replies.length + 1, 1);
          expect(kept).toEqual(tokensOf(doc, c));
        } else expect(tokensOf(replied, now)).toEqual(tokensOf(doc, c));
      }
      let rest = replied;
      for (let left = parseComments(rest); left.length; left = parseComments(rest)) rest = deleteCommentRaw(rest, r.pick(left).id);
      expect(rest).toBe(plain);
    });
  });
});
