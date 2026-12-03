import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { sourceCommandSpec } from "./sourceCommands";
import type { FormatCommand } from "./formatCommands";

function run(doc: string, from: number, to: number, cmd: FormatCommand): string {
  const state = EditorState.create({ doc, selection: EditorSelection.single(from, to) });
  return state.update(sourceCommandSpec(state, cmd)).state.doc.toString();
}

describe("source formatting commands", () => {
  it("wraps and unwraps bold", () => {
    expect(run("hello world", 0, 5, { type: "bold" })).toBe("**hello** world");
    expect(run("**hello** world", 2, 7, { type: "bold" })).toBe("hello world");
    expect(run("**hello** world", 0, 9, { type: "bold" })).toBe("hello world");
  });
  it("inserts an empty pair for a cursor", () => {
    expect(run("ab", 1, 1, { type: "code" })).toBe("a``b");
  });
  it("sets, switches and clears headings", () => {
    expect(run("Title", 0, 0, { type: "heading", level: 2 })).toBe("## Title");
    expect(run("## Title", 3, 3, { type: "heading", level: 3 })).toBe("### Title");
    expect(run("## Title", 3, 3, { type: "heading", level: 2 })).toBe("Title");
    expect(run("## Title", 3, 3, { type: "heading", level: 0 })).toBe("Title");
  });
  it("toggles list and quote prefixes across lines", () => {
    expect(run("a\nb", 0, 3, { type: "bullet" })).toBe("- a\n- b");
    expect(run("- a\n- b", 0, 7, { type: "bullet" })).toBe("a\nb");
    expect(run("a\nb", 0, 3, { type: "ordered" })).toBe("1. a\n2. b");
    expect(run("- a", 0, 0, { type: "ordered" })).toBe("1. a");
    expect(run("a", 0, 0, { type: "quote" })).toBe("> a");
    expect(run("> a", 0, 0, { type: "quote" })).toBe("a");
  });
  it("wraps and unwraps a code block", () => {
    expect(run("x", 0, 1, { type: "codeblock" })).toBe("```\nx\n```");
    expect(run("```\nx\n```", 4, 5, { type: "codeblock" })).toBe("x");
  });
});
