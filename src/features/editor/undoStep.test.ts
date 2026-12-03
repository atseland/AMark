// @vitest-environment jsdom
/**
 * Text applied through an editor handle (an accepted proposal, an agent edit, a watcher merge) is
 * one undo step of its own, in both views: Undo right after it restores exactly the text before it,
 * even when the user typed a moment earlier (inside the editors' grouping delay).
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { openFormatted, typeAfter, type Harness } from "./formattedHarness";
import { getEditor } from "./formatCommands";
import { SourceEditor } from "./SourceEditor";

let open: Harness | null = null;
afterEach(async () => {
  await open?.unmount();
  open = null;
});

describe("Formatted view", () => {
  it("accept right after typing: one Undo takes back the accept only, a second the typing", async () => {
    open = await openFormatted("# Title\n\nbody text\n", { docId: "u1", settle: 100 });
    typeAfter(open.view, "body", "X");
    open.flush();
    expect(open.text()).toBe("# Title\n\nbodyX text\n");
    open.applyText("# Title\n\nbodyX text\n\nAccepted paragraph.\n");
    expect(open.text()).toBe("# Title\n\nbodyX text\n\nAccepted paragraph.\n");
    const h = getEditor("u1", "formatted")!;
    h.undo();
    h.flush();
    expect(open.text()).toBe("# Title\n\nbodyX text\n");
    h.undo();
    h.flush();
    expect(open.text()).toBe("# Title\n\nbody text\n");
    h.redo();
    h.redo();
    h.flush();
    expect(open.text()).toBe("# Title\n\nbodyX text\n\nAccepted paragraph.\n");
  });
});

describe("Source view", () => {
  it("accept right after typing is its own undo step", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const reported: string[] = [];
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(SourceEditor, { docId: "s1", value: "# Title\n\nbody text\n", visible: true, lineNumbers: false, onChange: (t: string) => void reported.push(t) }));
    });
    const h = getEditor("s1", "source")!;
    expect(h).toBeTruthy();
    const last = () => reported[reported.length - 1];
    // typing (a user input event) followed at once by an applied text
    h.insertAtCursor("X");
    expect(last()).toBe("X# Title\n\nbody text\n");
    h.applyText("X# Title\n\nbody text\n\nAccepted.\n");
    expect(last()).toBe("X# Title\n\nbody text\n\nAccepted.\n");
    h.undo();
    expect(last()).toBe("X# Title\n\nbody text\n");
    h.undo();
    expect(last()).toBe("# Title\n\nbody text\n");
    await act(async () => root.unmount());
    host.remove();
  });
});
