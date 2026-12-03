// The SPEC's floor for UI text (M9 accessibility): at least 12 px. Tags may be 10.5 px because they
// always stand next to text, or carry a name, that says the same; those rules are listed here.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function files(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, ext, out);
    else if (ext.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

/** CSS rules whose small size is a tag's (selector words). */
const TAG_RULES = /tag|chip/;

describe("UI text is at least 12 px", () => {
  it("in class names", () => {
    const small: string[] = [];
    for (const f of files("src", /\.tsx?$/)) {
      for (const m of readFileSync(f, "utf8").matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) if (Number(m[1]) < 12) small.push(`${f}: ${m[0]}`);
    }
    expect(small).toEqual([]);
  });

  it("in style sheets, tags aside", () => {
    const small: string[] = [];
    for (const f of files("src", /\.css$/)) {
      const css = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = rule[1]!.trim();
        for (const m of rule[2]!.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)) {
          const px = Number(m[1]);
          if (px > 0 && px < 12 && !TAG_RULES.test(selector)) small.push(`${f}: ${selector} ${px}px`);
        }
      }
    }
    expect(small).toEqual([]);
  });
});
