import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MERMAID_TOKENS, mermaidVariables } from "./theme";

const css = readFileSync("src/index.css", "utf8");

/** The declarations of the block that starts with `head`. */
function tokens(head: string): Map<string, string> {
  const from = css.indexOf(`\n${head} {`);
  const body = css.slice(css.indexOf("{", from) + 1, css.indexOf("\n}", from));
  return new Map([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

describe("the diagrams' colours", () => {
  it("come from tokens that exist in both themes, as colours Mermaid can compute with", () => {
    for (const block of [tokens(':root,\n[data-theme="light"]'), tokens('[data-theme="dark"]')]) {
      for (const token of new Set(Object.values(MERMAID_TOKENS))) expect(block.get(token), token).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("follow the theme asked for, and leave Mermaid's own value where there is no stylesheet", () => {
    const dark = tokens('[data-theme="dark"]');
    const vars = mermaidVariables((t) => (t === "selection" ? "" : ` ${dark.get(t)}`), true);
    expect(vars).toMatchObject({ darkMode: true, primaryColor: dark.get("surface"), textColor: dark.get("fg") });
    expect(vars).not.toHaveProperty("noteBkgColor");
  });
});
