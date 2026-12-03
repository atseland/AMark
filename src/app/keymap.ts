/**
 * The command registry: every keyboard binding of AMark, in `keymap.json`. It is read by the native
 * menu (`src-tauri/src/window.rs` compiles the file in and uses the first key as the accelerator),
 * by the app's own key listeners and editor keymaps, and by the shortcut overlay and Settings.
 * (The Formatted view's formatting keys are Milkdown's own; `keymap.test.ts` checks they agree.)
 *
 * Key notation is CodeMirror's: `Mod-Shift-o`, `Mod-Alt-ArrowRight`, `F8`. `Mod` is Command.
 */
import entries from "./keymap.json";

export interface CommandDef {
  id: string;
  group: string;
  title: string;
  /** All bindings, the main one first. */
  keys: string[];
  /** A native menu item with this id exists; `keys[0]` is its accelerator. */
  menu?: boolean;
  /** Bindings the app-wide key listener runs (`runCommand(id)`); the others are bound elsewhere. */
  appKeys?: string[];
  /** Where the binding applies, when not everywhere. */
  note?: string;
}

export const COMMANDS: readonly CommandDef[] = entries;

const byId = new Map(COMMANDS.map((c) => [c.id, c]));

export function command(id: string): CommandDef {
  const c = byId.get(id);
  if (!c) throw new Error(`unknown command ${id}`);
  return c;
}

export function keysOf(id: string): string[] {
  return command(id).keys;
}

/** The main binding of a command (throws for a command without one). */
export function mainKey(id: string): string {
  const k = command(id).keys[0];
  if (!k) throw new Error(`command ${id} has no key`);
  return k;
}

export interface Combo {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

export function parseCombo(spec: string): Combo {
  const c: Combo = { mod: false, ctrl: false, alt: false, shift: false, key: "" };
  let rest = spec;
  for (;;) {
    const m = /^(Mod|Ctrl|Alt|Shift)-(?=.)/.exec(rest);
    if (!m) break;
    c[m[1]!.toLowerCase() as "mod" | "ctrl" | "alt" | "shift"] = true;
    rest = rest.slice(m[0].length);
  }
  c.key = rest;
  return c;
}

const SYMBOLS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  PageUp: "Page Up",
  PageDown: "Page Down",
  Enter: "↩",
  Backspace: "⌫",
};

/** macOS spelling, for example `⌥⌘S`. */
export function formatKey(spec: string): string {
  const c = parseCombo(spec);
  const key = SYMBOLS[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key);
  return `${c.ctrl ? "⌃" : ""}${c.alt ? "⌥" : ""}${c.shift ? "⇧" : ""}${c.mod ? "⌘" : ""}${key}`;
}

const ARIA_MODS: Array<[keyof Omit<Combo, "key">, string]> = [
  ["ctrl", "Control"],
  ["alt", "Alt"],
  ["shift", "Shift"],
  ["mod", "Meta"],
];

/** A binding in the grammar of `aria-keyshortcuts`, for example `Shift+Meta+Enter`. */
export function ariaKey(spec: string): string {
  const c = parseCombo(spec);
  const key = c.key.length === 1 ? c.key.toUpperCase() : c.key;
  return [...ARIA_MODS.filter(([m]) => c[m]).map(([, name]) => name), key].join("+");
}

export type KeyLike = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

const BRACKETS: Record<string, string> = { "[": "BracketLeft", "]": "BracketRight" };
/** Characters that sit on different (shifted) keys per layout: matched by character, Shift ignored. */
const BY_CHARACTER = new Set(["/", "?"]);

function sameKey(e: KeyLike, key: string): boolean {
  if (/^[a-z0-9]$/i.test(key)) {
    // A plain letter or digit the layout produced wins; Option rewrites it, then the physical key decides.
    if (/^[a-z0-9]$/i.test(e.key ?? "")) return e.key.toLowerCase() === key.toLowerCase();
    return e.code === (/\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`);
  }
  if (BRACKETS[key]) return e.code === BRACKETS[key];
  return e.key === key || e.code === key;
}

export function matchesKey(e: KeyLike, spec: string): boolean {
  const c = parseCombo(spec);
  if (!!e.metaKey !== c.mod || !!e.ctrlKey !== c.ctrl || !!e.altKey !== c.alt) return false;
  if (BY_CHARACTER.has(c.key)) return e.key === c.key;
  return !!e.shiftKey === c.shift && sameKey(e, c.key);
}

/** True when the event is any of the command's bindings. */
export function matches(e: KeyLike, id: string): boolean {
  return keysOf(id).some((k) => matchesKey(e, k));
}

/** The command the app-wide listener should run for this event, if any. */
export function appCommandFor(e: KeyLike): string | null {
  return COMMANDS.find((c) => c.appKeys?.some((k) => matchesKey(e, k)))?.id ?? null;
}

/**
 * The order the groups are listed in: as their menus stand in the menu bar (Find is in Edit, Tabs
 * under Window), then the areas that have no menu, and Help last. A group not named here goes
 * just before Help.
 */
const GROUP_ORDER = ["File", "Edit", "Find", "Format", "View", "Tabs", "Review and comments", "File tree", "Browser", "Agent chat", "Help"];

/** Registry entries with at least one binding, grouped (the overlay and Settings). */
export function shortcutGroups(): Array<{ group: string; commands: CommandDef[] }> {
  const out: Array<{ group: string; commands: CommandDef[] }> = [];
  for (const c of COMMANDS) {
    if (!c.keys.length) continue;
    let g = out.find((x) => x.group === c.group);
    if (!g) out.push((g = { group: c.group, commands: [] }));
    g.commands.push(c);
  }
  const rank = (name: string) => {
    const i = GROUP_ORDER.indexOf(name);
    return i < 0 ? GROUP_ORDER.length - 1.5 : i;
  };
  return out.sort((a, b) => rank(a.group) - rank(b.group));
}
