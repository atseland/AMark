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

/** WCAG 2 contrast of the token pairs, light and dark (docs/design/m9/SPEC.md, "Colour"). */
type Rgba = [number, number, number, number];

function tokens(css: string, theme: "light" | "dark"): Record<string, string> {
  const head = theme === "light" ? /:root,\s*\[data-theme="light"\] \{/ : /\n\[data-theme="dark"\] \{/;
  const from = head.exec(css)!;
  const body = css.slice(from.index + from[0].length, css.indexOf("\n}", from.index));
  return Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

function parse(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)).concat(1) as Rgba;
  const fn = /^rgba?\(([^)]+)\)$/.exec(value);
  if (!fn) throw new Error(`not a colour this test reads: ${value}`);
  const [r, g, b, a = 1] = fn[1]!.split(",").map(Number);
  return [r!, g!, b!, a];
}

const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as Rgba;

function luminance(c: Rgba): number {
  const f = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}

export function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Surfaces text stands on. A "wash@surface" is the wash laid over that surface. */
const SURFACES = ["app", "bg", "surface", "titlebar", "sidebar", "panel", "card", "selected", "hover@bg", "hover@app", "hover@surface", "code-block-bg", "code-bg@bg", "code-bg@app"];
const TEXT = ["fg", "heading", "muted", "faint", "accent", "danger", "success", "warning", "rv-app-fg", "rv-agent-fg", "rv-incoming-fg", "rv-mixed-fg", "rv-del-fg"];
/** Pairs that only meet in one place. */
const PAIRS: Array<[string, string]> = [
  ["accent-fg", "accent-solid"],
  ["danger-fg", "danger-solid"],
  ["wait-fg", "wait-bg"],
  ["fg", "wait-bg"],
  ["bg", "fg"],
  ["fg", "ins-bg"],
  ["rv-app-fg", "rv-app-bg"],
  ["rv-agent-fg", "rv-agent-bg"],
  ["rv-incoming-fg", "rv-incoming-bg"],
  ["rv-mixed-fg", "rv-mixed-bg"],
  ["rv-del-fg", "rv-del-bg@bg"],
  ["rv-del-fg", "rv-del-bg@app"],
  ["fg", "comment-wash@bg"],
  ["fg", "comment-wash-focus@bg"],
  ["fg", "comment-chip@bg"],
  ["fg", "selection@bg"],
  ["fg", "find@bg"],
  ["fg", "find-current"],
  ...["syn-mark", "syn-heading", "syn-link", "syn-code", "syn-quote-text", "syn-keyword", "syn-string", "syn-number", "syn-name", "syn-type"].flatMap(
    (s): Array<[string, string]> => [
      [s, "bg"],
      [s, "code-block-bg"],
    ],
  ),
];
/** Boundaries and marks that must be told from what is behind them (WCAG 1.4.11). */
const BOUNDARIES: Array<[string, string]> = [
  ...["app", "bg", "surface", "card", "selected"].map((s): [string, string] => ["control-border", s]),
  ...["app", "bg", "surface", "selected"].map((s): [string, string] => ["focus", s]),
  ["wait-line", "wait-bg"],
  ["wait-line", "titlebar"],
  ["wait-line", "app"],
  ["accent", "selected"],
  ["rv-app", "rv-app-bg"],
  ["rv-agent", "rv-agent-bg"],
  ["rv-incoming", "rv-incoming-bg"],
  ["rv-mixed", "rv-mixed-bg"],
];

describe.each(["light", "dark"] as const)("contrast of the %s tokens", (theme) => {
  const t = tokens(readFileSync(join(SRC, "index.css"), "utf8"), theme);
  const colour = (name: string, base = "bg"): Rgba => {
    const [token, under] = name.split("@") as [string, string | undefined];
    expect(t[token], `--${token}`).toBeDefined();
    const c = parse(t[token]!);
    return c[3] < 1 ? over(c, colour(under ?? base)) : c;
  };
  const failing = (pairs: Array<[string, string]>, need: number) =>
    pairs.map(([a, b]) => ({ pair: `${a} on ${b}`, ratio: Math.round(ratio(colour(a, b), colour(b)) * 100) / 100 })).filter((x) => x.ratio < need);

  it("keeps text at 4.5:1 on every surface", () => {
    expect(failing([...TEXT.flatMap((f) => SURFACES.map((s): [string, string] => [f, s])), ...PAIRS], 4.5)).toEqual([]);
  });

  it("keeps control borders, focus rings and marks at 3:1", () => {
    expect(failing(BOUNDARIES, 3)).toEqual([]);
  });
});
