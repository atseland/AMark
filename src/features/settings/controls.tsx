/**
 * Rows and controls shared by the Settings sections.
 *
 * A `Field` names its control (label and hint). One save model: switches, choices and sliders apply
 * at once; text fields save when you leave them or press Return (Escape puts the old text back).
 */
import { createContext, useContext, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { rovingTarget } from "../../components/strip";

interface FieldIds {
  control: string;
  label: string;
  hint: string | undefined;
}
const FieldContext = createContext<FieldIds | null>(null);

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const id = useId();
  const ids = { control: `${id}-control`, label: `${id}-label`, hint: hint ? `${id}-hint` : undefined };
  return (
    <FieldContext.Provider value={ids}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line py-3 last:border-0">
        <div className="min-w-[min(11rem,100%)] flex-1">
          <label id={ids.label} htmlFor={ids.control} className="text-[13px]">
            {label}
          </label>
          {hint && (
            <div id={ids.hint} className="mt-0.5 text-[11.5px] text-faint">
              {hint}
            </div>
          )}
        </div>
        <div className="max-w-full shrink-0">{children}</div>
      </div>
    </FieldContext.Provider>
  );
}

/** One of a few: a radio group. One tab stop; the arrow keys move and choose. */
export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void }) {
  const field = useContext(FieldContext);
  const group = useRef<HTMLDivElement>(null);
  const checked = Math.max(0, options.findIndex((o) => o.value === value));
  const onKey = (e: KeyboardEvent, at: number) => {
    const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
    const to = rovingTarget(key, at, options.length);
    if (to === null) return;
    e.preventDefault();
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
    onChange(options[to]!.value);
  };
  return (
    <div ref={group} id={field?.control} className="amark-segments flex flex-wrap rounded bg-hover p-0.5 text-[12px] font-semibold" role="radiogroup" aria-labelledby={field?.label} aria-describedby={field?.hint}>
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={i === checked ? 0 : -1}
          onKeyDown={(e) => onKey(e, i)}
          onClick={() => onChange(o.value)}
          className={`h-6 rounded-[3px] px-3 ${value === o.value ? "" : "text-muted hover:text-fg"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const field = useContext(FieldContext);
  return (
    <button
      type="button"
      id={field?.control}
      role="switch"
      aria-checked={checked}
      aria-labelledby={field?.label}
      aria-describedby={field?.hint}
      onClick={() => onChange(!checked)}
      className={`relative block h-5 w-9 rounded-full transition-colors ${checked ? "bg-primary" : "bg-control"}`}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full shadow transition-all ${checked ? "left-[18px] bg-primary-fg" : "left-0.5 bg-card"}`} />
    </button>
  );
}

/**
 * A text preference. Saved when the field is left, on Return, and when it goes away with the focus
 * still in it (React reports no blur for that).
 */
export function TextSetting({
  label,
  value,
  placeholder,
  maxLength,
  onSave,
  className = "w-44 text-[12.5px]",
}: {
  /** Accessible name (also when there is no `Field` around it). */
  label: string;
  value: string;
  placeholder?: string;
  maxLength?: number;
  onSave: (trimmed: string) => void;
  className?: string;
}) {
  const field = useContext(FieldContext);
  /** What has been typed and not saved yet. */
  const [draft, setDraft] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const latest = useRef({ value, onSave });
  latest.current = { value, onSave };
  const edit = (v: string | null) => {
    pending.current = v;
    setDraft(v);
  };
  const store = () => {
    const v = pending.current?.trim();
    if (v === undefined) return;
    pending.current = null;
    if (v !== latest.current.value) latest.current.onSave(v);
  };
  const storeRef = useRef(store);
  storeRef.current = store;
  useEffect(() => () => storeRef.current(), []);
  const changed = draft !== null && draft !== value;
  return (
    <input
      id={field?.control}
      aria-label={label}
      aria-describedby={field?.hint}
      value={draft ?? value}
      placeholder={placeholder}
      maxLength={maxLength}
      spellCheck={false}
      data-handles-escape={changed || undefined}
      onChange={(e) => edit(e.target.value)}
      onBlur={() => {
        store();
        setDraft(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          store();
          setDraft(null);
        } else if (e.key === "Escape" && changed) {
          e.preventDefault();
          e.stopPropagation();
          edit(null);
        }
      }}
      className={`rounded-md border border-control bg-bg px-2 py-1 outline-none focus:border-accent ${className}`}
    />
  );
}

/** A heading inside a section. */
export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mt-4 border-b border-line pb-1 text-[11px] tracking-wide text-faint uppercase">{title}</h3>
      {children}
    </section>
  );
}
