// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor, defaultValueCtx, editorViewCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { getMarkdown } from "@milkdown/kit/utils";
import { protectMarkers, unprotectMarkers } from "./protect";

const M = '<!--amark: {"author":"A","time":"t"}@@c-->';
const E = "<!--amark-end-->";

async function make(md: string) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const ed = Editor.make()
    .config((ctx) => ctx.set(defaultValueCtx, protectMarkers(md)))
    .use(commonmark)
    .use(gfm);
  await ed.create();
  return ed;
}

describe("block-start comment markers in Milkdown", () => {
  it("become inline html nodes and round-trip byte for byte", async () => {
    const md = `${M}Start **bold**${E} tail\n\n- ${M}item${E}\n\n${M}multi\nline${E}\n`;
    const ed = await make(md);
    const types: string[] = [];
    ed.action((ctx) => {
      ctx.get(editorViewCtx).state.doc.descendants((n) => {
        if (n.type.name === "html") types.push(n.attrs.value as string);
      });
    });
    expect(types).toEqual([M, E, M, E, M, E]);
    const out = unprotectMarkers(ed.action(getMarkdown()));
    expect(out).toContain(`${M}Start **bold**${E} tail`);
    expect(out).toContain(`${M}item${E}`);
    expect(out).toContain(`${M}multi\nline${E}`);
  });
});
