/**
 * Reading settings (Settings > Editor): body size, line height and column width of the text. Applied
 * live as CSS variables on `:root` (index.css holds the same defaults). Line heights are whole pixels
 * so that CodeMirror's gutter rows and lines cannot drift apart. Zoom is separate: it scales the
 * whole window.
 */
import type { Prefs } from "../lib/ipc";

export const READING = {
  body_font_size: { min: 15, max: 20, step: 1, fallback: 17 },
  line_height: { min: 1.5, max: 1.8, step: 0.05, fallback: 1.6 },
  column_width: { min: 60, max: 90, step: 5, fallback: 70 },
} as const;

export type ReadingKey = keyof typeof READING;
export type ReadingPrefs = Pick<Prefs, ReadingKey>;

/** The stored value, inside its range; the default for anything that is not a number. */
export function readingValue(key: ReadingKey, stored: unknown): number {
  const { min, max, fallback } = READING[key];
  if (typeof stored !== "number" || !Number.isFinite(stored)) return fallback;
  return Math.round(Math.min(max, Math.max(min, stored)) * 100) / 100;
}

/**
 * Width of the reading column in CSS px: 640 with the default settings (70 characters of 17 px text),
 * and in proportion to both. The window's fit rules never squeeze it (stores/layoutFit.ts), so it is
 * a number here and not a `ch` that only the page could resolve.
 */
export function readingWidth(prefs: ReadingPrefs): number {
  const columns = readingValue("column_width", prefs.column_width);
  const size = readingValue("body_font_size", prefs.body_font_size);
  return Math.round((640 * columns * size) / (READING.column_width.fallback * READING.body_font_size.fallback));
}

export function readingVars(prefs: ReadingPrefs): Record<string, string> {
  const size = readingValue("body_font_size", prefs.body_font_size);
  const height = readingValue("line_height", prefs.line_height);
  const mono = size - 3; // monospace looks larger than the text face at the same size
  const px = (n: number) => `${Math.round(n)}px`;
  return {
    "--measure": px(readingWidth(prefs)),
    "--text-body": px(size),
    "--lh-body": px(size * height),
    "--text-source": px(mono),
    "--lh-source": px(mono * height),
    "--text-code": px(mono),
    // Code blocks stay a little tighter than prose.
    "--lh-code": px(mono * (height - 0.1)),
  };
}

export function applyReading(prefs: ReadingPrefs, root: HTMLElement = document.documentElement): void {
  for (const [name, value] of Object.entries(readingVars(prefs))) root.style.setProperty(name, value);
}
