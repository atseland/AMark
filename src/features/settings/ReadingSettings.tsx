/** Settings > Editor: how the text reads (see app/reading.ts). Changes show at once. */
import { READING, readingValue, type ReadingKey } from "../../app/reading";
import { useSettings } from "../../stores/settings";
import { Field } from "./controls";

const ROWS: Array<{ key: ReadingKey; label: string; hint: string; show: (v: number) => string }> = [
  { key: "body_font_size", label: "Text size", hint: "Body text of the document. Zoom (General) scales the whole window.", show: (v) => `${v} px` },
  { key: "line_height", label: "Line height", hint: "Formatted and Source view.", show: (v) => v.toFixed(2) },
  { key: "column_width", label: "Column width", hint: "Longest line of the Formatted view, in characters.", show: (v) => `${v} ch` },
];

export function ReadingSettings() {
  const prefs = useSettings((s) => s.prefs);
  const update = useSettings((s) => s.update);
  const changed = ROWS.some(({ key }) => readingValue(key, prefs[key]) !== READING[key].fallback);
  return (
    <div data-testid="reading-settings">
      {ROWS.map(({ key, label, hint, show }) => {
        const value = readingValue(key, prefs[key]);
        return (
          <Field key={key} label={label} hint={hint}>
            <div className="flex items-center gap-2 text-[12px]">
              <input
                type="range"
                aria-label={label}
                aria-valuetext={show(value)}
                min={READING[key].min}
                max={READING[key].max}
                step={READING[key].step}
                value={value}
                onChange={(e) => void update({ [key]: readingValue(key, Number(e.target.value)) })}
                className="amark-range w-32"
              />
              <span className="w-12 text-right tabular-nums">{show(value)}</span>
            </div>
          </Field>
        );
      })}
      {changed && (
        <div className="flex justify-end pt-1">
          <button
            type="button"
            className="rounded-md px-2 py-1 text-[12px] text-accent hover:bg-hover"
            onClick={() => void update({ body_font_size: READING.body_font_size.fallback, line_height: READING.line_height.fallback, column_width: READING.column_width.fallback })}
          >
            Reset reading settings
          </button>
        </div>
      )}
    </div>
  );
}
