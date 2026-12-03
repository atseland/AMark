/**
 * Colours come from the tokens in index.css (docs/PLAN.md M7): components use no raw Tailwind palette
 * classes and no hex or rgb literals, and no stylesheet but index.css holds a colour.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");

/** `path: reason`. Add one only for a colour that cannot be a token (pixels that leave the app). */
const ALLOW: Record<string, string> = {};

const HUES = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const UTILITIES = "bg|text|border(?:-[trblxy])?|ring|ring-offset|from|via|to|fill|stroke|outline|decoration|shadow|accent|caret|placeholder|divide";
const RULES: Array<[string, RegExp]> = [
  ["Tailwind palette class", new RegExp(`(?<![\\w-])(?:${UTILITIES})-(?:(?:${HUES})-\\d{2,3}|white|black)(?![\\w-])`, "g")],
  // `#0` in prose or an issue number is not a colour: 3, 4, 6 or 8 hex digits, and not an HTML entity.
  ["hex colour", /(?<!&)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z-])/g],
  ["colour function", /(?<![\w-])(?:rgba?|hsla?|oklch|oklab)\(\s*[\d.]/g],
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

export function rawColours(text: string): string[] {
  return RULES.flatMap(([name, re]) => [...text.matchAll(re)].map((m) => `${name} "${m[0]}" on line ${text.slice(0, m.index).split("\n").length}`));
}

describe("colour tokens", () => {
  it("finds raw colours", () => {
    for (const bad of ['"text-amber-500"', '"bg-emerald-500/15"', '"hover:border-l-sky-400"', '"bg-white"', '"bg-black/40"', 'color: "#f5c542"', "bg-[color-mix(in_srgb,#fff_45%,transparent)]", "rgba(0, 0, 0, 0.4)"]) {
      expect(rawColours(bad), bad).not.toEqual([]);
    }
    for (const fine of ['"text-warning bg-danger-solid text-primary-fg"', "var(--rv-app)", "&#39; and `#slug`", "whitespace-nowrap", "bg-[var(--find)]"]) {
      expect(rawColours(fine), fine).toEqual([]);
    }
  });

  it("components and stylesheets use the tokens only", () => {
    const found = files(SRC)
      .filter((f) => (f.endsWith(".tsx") && !f.endsWith(".test.tsx")) || (f.endsWith(".css") && f !== join(SRC, "index.css")))
      .flatMap((f) => {
        const name = relative(SRC, f);
        return name in ALLOW ? [] : rawColours(readFileSync(f, "utf8")).map((x) => `src/${name}: ${x}`);
      });
    expect(found).toEqual([]);
  });
});
