import { useState } from "react";
import { formatKey, shortcutGroups, type CommandDef } from "../../app/keymap";

type Group = ReturnType<typeof shortcutGroups>[number];

/** Groups holding only what matches `query`: a command's title, note, group or spelled key. */
export function filterShortcuts(groups: Group[], query: string): Group[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  const text = (g: Group, c: CommandDef) => [g.group, c.title, c.note ?? "", ...c.keys.map(formatKey)].join(" ").toLowerCase();
  return groups
    .map((g) => ({ group: g.group, commands: g.commands.filter((c) => words.every((w) => text(g, c).includes(w))) }))
    .filter((g) => g.commands.length);
}

/** Two columns of about the same height, keeping the order of the groups. */
export function splitColumns(groups: Group[]): [Group[], Group[]] {
  const height = (g: Group) => g.commands.length + 2;
  const total = groups.reduce((n, g) => n + height(g), 0);
  let left = 0;
  let at = 0;
  while (at < groups.length && left + height(groups[at]!) / 2 <= total / 2) left += height(groups[at++]!);
  return [groups.slice(0, at), groups.slice(at)];
}

function Section({ group }: { group: Group }) {
  return (
    <section className="mb-4">
      <h3 className="mb-1 text-[11px] uppercase tracking-wide text-faint">{group.group}</h3>
      <ul className="text-[12.5px]">
        {group.commands.map((c) => (
          <li key={c.id} data-command={c.id} className="flex items-baseline justify-between gap-4 border-b border-line py-1 last:border-0">
            <span>
              {c.title}
              {c.note && <span className="ml-1.5 text-[11px] text-faint">{c.note}</span>}
            </span>
            <span className="flex shrink-0 gap-2">
              {c.keys.map((k) => (
                <kbd key={k} className="font-sans text-muted">
                  {formatKey(k)}
                </kbd>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The filter field of the list. Escape empties it first; an empty one lets Escape close the dialog. */
export function ShortcutFilter({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <input
      type="search"
      aria-label="Filter shortcuts"
      placeholder="Filter by name or key"
      value={value}
      spellCheck={false}
      data-autofocus={autoFocus || undefined}
      data-handles-escape={value !== "" || undefined}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && value !== "") {
          e.preventDefault();
          e.stopPropagation();
          onChange("");
        }
      }}
      className="h-7 w-full rounded-md border border-control bg-bg px-2 text-[12.5px] outline-none focus:border-accent"
    />
  );
}

/** Every binding of the command registry, grouped. `columns`: two side by side where there is room. */
export function ShortcutRows({ query = "", columns = false }: { query?: string; columns?: boolean }) {
  const groups = filterShortcuts(shortcutGroups(), query);
  if (!groups.length) return <p className="py-2 text-[12.5px] text-faint">No shortcut matches “{query}”.</p>;
  if (!columns) return <>{groups.map((g) => <Section key={g.group} group={g} />)}</>;
  return (
    <div className="grid grid-cols-2 items-start gap-x-8 max-[620px]:grid-cols-1">
      {splitColumns(groups).map((column, i) => (
        <div key={i} className="min-w-0">
          {column.map((g) => (
            <Section key={g.group} group={g} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** The list with its own filter (Settings > Shortcuts). */
export function ShortcutList({ filter = false }: { filter?: boolean }) {
  const [query, setQuery] = useState("");
  return (
    <>
      {filter && (
        <div className="pt-1 pb-3">
          <ShortcutFilter value={query} onChange={setQuery} />
        </div>
      )}
      <ShortcutRows query={query} />
    </>
  );
}
