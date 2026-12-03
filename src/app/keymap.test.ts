// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Editor } from "@milkdown/kit/core";
import {
  blockquoteKeymap,
  bulletListKeymap,
  codeBlockKeymap,
  commonmark,
  emphasisKeymap,
  headingKeymap,
  inlineCodeKeymap,
  orderedListKeymap,
  paragraphKeymap,
  strongKeymap,
} from "@milkdown/kit/preset/commonmark";
import { gfm, strikethroughKeymap } from "@milkdown/kit/preset/gfm";
import { appCommandFor, COMMANDS, formatKey, keysOf, matches, matchesKey, parseCombo, shortcutGroups, type KeyLike } from "./keymap";

const ev = (init: Partial<KeyLike>): KeyLike => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init });

describe("key notation", () => {
  it("parses modifiers, including a key that is a dash", () => {
    expect(parseCombo("Mod--")).toMatchObject({ mod: true, key: "-" });
    expect(parseCombo("Ctrl-Mod-ArrowRight")).toMatchObject({ ctrl: true, mod: true, key: "ArrowRight" });
    expect(parseCombo("F8")).toMatchObject({ mod: false, key: "F8" });
  });
  it("spells it the macOS way", () => {
    expect(formatKey("Mod-Alt-s")).toBe("⌥⌘S");
    expect(formatKey("Mod-Shift-i")).toBe("⇧⌘I");
    expect(formatKey("Mod-/")).toBe("⌘/");
    expect(formatKey("Mod--")).toBe("⌘-");
    expect(formatKey("Ctrl-Mod-ArrowLeft")).toBe("⌃⌘←");
    expect(formatKey("Mod-Shift-PageUp")).toBe("⇧⌘Page Up");
    expect(formatKey("Mod-Alt-Backspace")).toBe("⌥⌘⌫");
  });
  it("matches events, also when Option or a keyboard layout rewrites the character", () => {
    expect(matchesKey(ev({ key: "i", code: "KeyI", metaKey: true, shiftKey: true }), "Mod-Shift-i")).toBe(true);
    expect(matchesKey(ev({ key: "I", code: "KeyI", metaKey: true, shiftKey: true }), "Mod-Shift-i")).toBe(true);
    expect(matchesKey(ev({ key: "i", code: "KeyI", metaKey: true }), "Mod-Shift-i")).toBe(false);
    expect(matchesKey(ev({ key: "ß", code: "KeyS", metaKey: true, altKey: true }), "Mod-Alt-s")).toBe(true);
    // Dvorak: the key that produces "c" sits where QWERTY has "i".
    expect(matchesKey(ev({ key: "c", code: "KeyI", metaKey: true, shiftKey: true }), "Mod-Shift-c")).toBe(true);
    expect(matchesKey(ev({ key: "‘", code: "BracketRight", metaKey: true, altKey: true }), "Mod-Alt-]")).toBe(true);
  });
  it("Mod-/ is the character, wherever the layout has it (Norwegian: Shift-7); the US '-' position there is zoom, not this", () => {
    expect(matches(ev({ key: "/", code: "Slash", metaKey: true }), "shortcuts")).toBe(true);
    expect(matches(ev({ key: "/", code: "Digit7", metaKey: true, shiftKey: true }), "shortcuts")).toBe(true);
    expect(matches(ev({ key: "?", code: "Slash", metaKey: true, shiftKey: true }), "shortcuts")).toBe(true);
    expect(matches(ev({ key: "-", code: "Slash", metaKey: true }), "shortcuts")).toBe(false);
    expect(matches(ev({ key: "/", code: "Slash" }), "shortcuts")).toBe(false);
  });
  it("the app listener runs only the bindings it owns", () => {
    expect(appCommandFor(ev({ key: "i", metaKey: true, shiftKey: true }))).toBe("insert_image");
    expect(appCommandFor(ev({ key: "k", metaKey: true }))).toBeNull(); // the menu's
    expect(appCommandFor(ev({ key: "F6" }))).toBe("next_panel");
    expect(appCommandFor(ev({ key: "F6", shiftKey: true }))).toBe("prev_panel");
    expect(appCommandFor(ev({ key: "PageUp", metaKey: true, shiftKey: true }))).toBe("tab_move_left");
    expect(appCommandFor(ev({ key: "PageDown", metaKey: true, shiftKey: true }))).toBe("tab_move_right");
    expect(appCommandFor(ev({ key: "/", metaKey: true }))).toBe("shortcuts");
  });
});

describe("the registry is the one source", () => {
  const menu = readFileSync("src-tauri/src/window.rs", "utf8");
  const bus = readFileSync("src/app/commands.ts", "utf8");

  it("has unique ids and lists every command with a key", () => {
    expect(new Set(COMMANDS.map((c) => c.id)).size).toBe(COMMANDS.length);
    const listed = shortcutGroups().flatMap((g) => g.commands.map((c) => c.id));
    expect(listed.sort()).toEqual(COMMANDS.filter((c) => c.keys.length).map((c) => c.id).sort());
    for (const c of COMMANDS) for (const k of c.appKeys ?? []) expect(c.keys).toContain(k);
  });

  it("every native menu item is in it, and the menu has no accelerators of its own", () => {
    // The menus are declared as data (`MENUS` in window.rs): `item("id", …)` and `check("id", …)`.
    const inMenu = [...menu.split("#[cfg(test)]")[0]!.matchAll(/\b(?:item|check)\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]!).sort();
    expect(inMenu).toEqual(COMMANDS.filter((c) => c.menu).map((c) => c.id).sort());
    expect(menu.split("#[cfg(test)]")[0]).not.toMatch(/Some\("(?:CmdOrCtrl|F\d)/);
  });

  it("every menu and app-wide command is run by the command bus", () => {
    for (const c of COMMANDS) if (c.menu || c.appKeys) expect(bus, c.id).toContain(`case "${c.id}"`);
  });

  it("one meaning per key: no two commands share a binding", () => {
    const seen = new Map<string, string[]>();
    for (const c of COMMANDS) for (const k of c.keys) seen.set(k, [...(seen.get(k) ?? []), c.id]);
    const shared = [...seen].filter(([, ids]) => ids.length > 1).map(([k, ids]) => [k, ids]);
    // ⌘W closes the browser tab when the browser has focus, the document tab otherwise.
    expect(shared).toEqual([
      ["Mod-w", ["close_tab", "browser_close_tab"]],
      // "Confirm what has the focus": a comment box posts, an approval card allows.
      ["Mod-Enter", ["comment_post", "approval_allow"]],
      // On a card Escape denies; elsewhere in the chat it stops the agent.
      ["Escape", ["approval_deny", "chat_stop"]],
    ]);
  });

  it("keeps the agreed bindings", () => {
    expect(keysOf("insert_link")).toEqual(["Mod-k"]);
    expect(keysOf("insert_image")).toEqual(["Mod-Shift-i"]);
    expect(keysOf("toggle_focus")).toEqual(["F8"]);
    expect(keysOf("select_next_occurrence")).toEqual(["Mod-d"]);
    expect(keysOf("change_reject")).toEqual(["Mod-Alt-Backspace"]);
    expect(keysOf("next_panel")).toEqual(["F6"]);
    // ⌘T belongs to the browser panel (a new tab), nothing else takes it.
    expect(COMMANDS.filter((c) => c.keys.includes("Mod-t")).map((c) => c.id)).toEqual(["browser_new_tab"]);
  });

  it("agrees with Milkdown's own formatting keys in the Formatted view", async () => {
    const editor = Editor.make().use(commonmark).use(gfm);
    await editor.create();
    const keys = (slice: { key: unknown }, name: string): string[] => {
      const map = editor.action((ctx) => ctx.get(slice.key as never)) as unknown as Record<string, { shortcuts: string | string[] }>;
      return [map[name]!.shortcuts].flat();
    };
    const expected: Array<[string, { key: unknown }, string]> = [
      ["bold", strongKeymap, "ToggleBold"],
      ["italic", emphasisKeymap, "ToggleEmphasis"],
      ["inline_code", inlineCodeKeymap, "ToggleInlineCode"],
      ["strikethrough", strikethroughKeymap, "ToggleStrikethrough"],
      ["paragraph", paragraphKeymap, "TurnIntoText"],
      ["heading_1", headingKeymap, "TurnIntoH1"],
      ["heading_6", headingKeymap, "TurnIntoH6"],
      ["ordered_list", orderedListKeymap, "WrapInOrderedList"],
      ["bullet_list", bulletListKeymap, "WrapInBulletList"],
      ["quote", blockquoteKeymap, "WrapInBlockquote"],
      ["code_block", codeBlockKeymap, "CreateCodeBlock"],
    ];
    for (const [id, slice, name] of expected) expect(keys(slice, name), id).toContain(keysOf(id)[0]);
    await editor.destroy();
  });
});
