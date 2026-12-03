// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor, defaultValueCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { configureMarkdown } from "./markdownOptions";
import { HTML_COMMENT_CLASS, htmlCommentStyle, isPlainHtmlComment } from "./htmlComments";
import { getMarkdown, replaceAll } from "@milkdown/kit/utils";

async function make(md: string, styled = false) {
  document.body.innerHTML = "";
  const root = document.createElement("div");
  document.body.appendChild(root);
  const editor = Editor.make()
    .config((ctx) => {
      ctx.set(defaultValueCtx, md);
      configureMarkdown(ctx);
    })
    .use(commonmark)
    .use(gfm);
  if (styled) editor.use(htmlCommentStyle);
  await editor.create();
  return editor;
}

const INLINE = 'Hello <!--amark: {"author":"Ann","time":"2026-01-01T00:00:00Z"}@@Check this\\nline two-->brave<!--amark-end--> world.';
const REPLY = '<!--amark-reply: {"author":"Bob","time":"2026-01-02T00:00:00Z"}@@Agreed-->';

describe("Milkdown keeps comment markers", () => {
  it("round-trips inline comment markers byte for byte", async () => {
    const editor = await make(INLINE + "\n");
    const out = editor.action(getMarkdown());
    expect(out).toContain('<!--amark: {"author":"Ann","time":"2026-01-01T00:00:00Z"}@@Check this\\nline two-->');
    expect(out).toContain("brave<!--amark-end-->");
    expect(out.trim()).toBe(INLINE);
  });

  it("round-trips markers inside lists, headings and after replaceAll", async () => {
    const md = `# Title <!--amark: {"author":"A","time":"t"}@@c-->x<!--amark-end-->\n\n- item <!--amark: {"author":"A","time":"t"}@@c2-->y<!--amark-end-->\n\n${REPLY}\n`;
    const editor = await make("start\n");
    editor.action(replaceAll(md));
    const out = editor.action(getMarkdown());
    expect(out).toContain('# Title <!--amark: {"author":"A","time":"t"}@@c-->x<!--amark-end-->');
    expect(out).toContain('- item <!--amark: {"author":"A","time":"t"}@@c2-->y<!--amark-end-->');
    expect(out).toContain(REPLY);
  });

  it("round-trips a block-level comment on its own line", async () => {
    const md = `Para one.\n\n<!--amark: {"author":"A","time":"t"}@@own line-->\n\nPara two.\n`;
    const editor = await make(md);
    const out = editor.action(getMarkdown());
    expect(out).toContain('<!--amark: {"author":"A","time":"t"}@@own line-->');
  });
});

describe("plain HTML comments", () => {
  it("are told apart from comment and change markers and from other HTML", () => {
    for (const yes of ["<!-- note -->", "<!--note-->", "<!--\n two\n lines\n-->", "<!-- amark:policy -->", "<!-- /amark:policy -->", "<!-- a --> <!-- b -->", "<!---->", '<!-- amark-cite {"source":"s"} -->', '<!--amark-cite {"source":"s"}-->']) {
      expect(isPlainHtmlComment(yes), yes).toBe(true);
    }
    for (const no of [
      '<!--amark: {"author":"A","time":"t"}@@c-->',
      "<!--amark-end-->",
      "<!--amark-ins-->",
      "<!--amark-end-del-->",
      "<br>",
      "<!-- a --> text <!-- b -->",
      "<!-- a -->text",
      "<div><!-- a --></div>",
    ]) {
      expect(isPlainHtmlComment(no), no).toBe(false);
    }
  });

  it("get the muted class in the Formatted view without changing the Markdown", async () => {
    const md =
      '# Project\n\n<!-- amark:policy -->\n\n## Policy\n\n<!--\nTODO: tighten this\n-->\n\nText <!-- inline note --> and <br> and <!--amark: {"author":"A","time":"t"}@@c-->x<!--amark-end-->.\n\n- <!-- in a list -->\n';
    const editor = await make(md, true);
    const muted = Array.from(document.querySelectorAll(`.${HTML_COMMENT_CLASS}`)).map((e) => e.getAttribute("data-value"));
    expect(muted).toEqual(["<!-- amark:policy -->", "<!--\nTODO: tighten this\n-->", "<!-- inline note -->", "<!-- in a list -->"]);
    const out = editor.action(getMarkdown());
    for (const kept of ["<!-- amark:policy -->", "<!--\nTODO: tighten this\n-->", "Text <!-- inline note --> and <br>", "<!--amark-end-->", "<!-- in a list -->"]) {
      expect(out).toContain(kept);
    }
    // Decorations follow edits.
    editor.action(replaceAll("<!-- only -->\n"));
    expect(document.querySelectorAll(`.${HTML_COMMENT_CLASS}`)).toHaveLength(1);
    await editor.destroy();
  });

  it("are styled small and muted by the stylesheet", async () => {
    const css = (await import("node:fs")).readFileSync("src/index.css", "utf8");
    const rule = new RegExp(`\\.milkdown \\.ProseMirror \\.${HTML_COMMENT_CLASS} \\{([^}]*)\\}`).exec(css);
    expect(rule?.[1]).toContain("var(--faint)");
    expect(rule?.[1]).toContain("font-size: 10.5px");
  });
});
