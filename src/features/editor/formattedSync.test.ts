import { describe, expect, it } from "vitest";
import { FormattedSync } from "./formattedSync";

describe("FormattedSync", () => {
  it("hides front matter from the editor and puts it back unchanged", () => {
    const s = new FormattedSync();
    const body = s.load("---\ntitle: T\n---\n# Head\n\ntext\n");
    expect(body).toBe("# Head\n\ntext\n");
    s.markLoaded("# Head\n\ntext\n");
    expect(s.emit("# Head\n\ntext!\n")).toBe("---\ntitle: T\n---\n# Head\n\ntext!\n");
    expect(s.text).toBe("---\ntitle: T\n---\n# Head\n\ntext!\n");
  });
  it("returns null when the editor output did not change", () => {
    const s = new FormattedSync();
    s.load("a\n");
    s.markLoaded("a\n");
    expect(s.emit("a\n")).toBeNull();
  });
  it("keeps the original text of untouched blocks across successive edits", () => {
    const s = new FormattedSync();
    s.load("* one\n* two\n\n*em* para\n");
    s.markLoaded("- one\n- two\n\n*em* para\n"); // the serialiser writes `-` bullets but keeps the detected `*`
    const a = s.emit("- one\n- two\n\n*em* para!\n");
    expect(a).toBe("* one\n* two\n\n*em* para!\n");
    const b = s.emit("- one\n- two\n\n*em* para!!\n");
    expect(b).toBe("* one\n* two\n\n*em* para!!\n");
  });
  it("undo of a replaced document brings back its front matter too", () => {
    const s = new FormattedSync();
    s.load("---\nv: 1\n---\nold body\n");
    s.markLoaded("old body\n");
    // a restore replaces front matter and body
    s.load("---\nv: 2\n---\nnew body\n");
    s.markLoaded("new body\n");
    // editor undo reports the old body state
    s.noteHistoryStep();
    expect(s.emit("old body\n")).toBe("---\nv: 1\n---\nold body\n");
    // and redo goes forward again
    s.noteHistoryStep();
    expect(s.emit("new body\n")).toBe("---\nv: 2\n---\nnew body\n");
  });
  it("a body edit that returns to an earlier body does not revert a newer front matter edit", () => {
    const s = new FormattedSync();
    s.load("---\nv: 1\n---\nA\n");
    s.markLoaded("A\n");
    expect(s.emit("AB\n")).toBe("---\nv: 1\n---\nAB\n");
    // the front matter panel changes v while the body is "AB"
    expect(s.adoptFront("---\nv: 2\n---\nAB\n")).toBe(true);
    // the user types the body back to an earlier text: v stays 2
    expect(s.emit("A\n")).toBe("---\nv: 2\n---\nA\n");
    expect(s.emit("AB\n")).toBe("---\nv: 2\n---\nAB\n");
  });
  it("a replacement then a front matter edit then undo keeps the hand-edited front matter", () => {
    const s = new FormattedSync();
    s.load("---\nv: 1\n---\nold\n");
    s.markLoaded("old\n");
    s.load("---\nv: 2\n---\nnew\n");
    s.markLoaded("new\n");
    s.adoptFront("---\nv: 3\n---\nnew\n");
    s.noteHistoryStep();
    expect(s.emit("old\n")).toBe("---\nv: 3\n---\nold\n");
  });
  it("undo that is not a history step never restores remembered front matter", () => {
    const s = new FormattedSync();
    s.load("---\nv: 1\n---\nold\n");
    s.markLoaded("old\n");
    s.load("---\nv: 2\n---\nnew\n");
    s.markLoaded("new\n");
    expect(s.emit("old\n")).toBe("---\nv: 2\n---\nold\n");
  });
  it("keeps a leading byte order mark", () => {
    const s = new FormattedSync();
    expect(s.load("\uFEFF# T\n")).toBe("# T\n");
    s.markLoaded("# T\n");
    expect(s.emit("# T!\n")).toBe("\uFEFF# T!\n");
  });
});
