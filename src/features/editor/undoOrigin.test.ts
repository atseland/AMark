// @vitest-environment jsdom
/**
 * M9 fixes from phase 6, round 3, item 8: the editors' own Undo / Redo can put back anyone's text
 * (an agent's, from outside AMark). It is reported under the "unknown" lane, so the review never
 * labels it yours (R1); typing stays yours.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { openFormatted, typeAfter, type Harness } from "./formattedHarness";
import { getEditor } from "./formatCommands";
import { SourceEditor } from "./SourceEditor";
import { currentOrigin } from "../review/origin";

let open: Harness | null = null;
afterEach(async () => {
  await open?.unmount();
  open = null;
});

describe("Undo and Redo are not proven yours", () => {
  it("Source view", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const seen: Array<[string, string]> = [];
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(SourceEditor, { docId: "uo1", value: "Body.\n", visible: true, lineNumbers: false, onChange: (t: string) => void seen.push([t, currentOrigin()]) }));
    });
    const h = getEditor("uo1", "source")!;
    h.insertAtCursor("X");
    expect(seen.at(-1)).toEqual(["XBody.\n", "app"]);
    h.applyText("XBody.\n\nAgent.\n");
    h.undo();
    expect(seen.at(-1)).toEqual(["XBody.\n", "unknown"]);
    h.redo();
    expect(seen.at(-1)).toEqual(["XBody.\n\nAgent.\n", "unknown"]);
    h.insertAtCursor("Y");
    expect(seen.at(-1)![1]).toBe("app");
    await act(async () => root.unmount());
    host.remove();
  });

  it("Formatted view", async () => {
    open = await openFormatted("# Title\n\nbody text\n", { docId: "uo2", settle: 100 });
    typeAfter(open.view, "body", "X");
    open.flush();
    expect(open.origins.at(-1)).toBe("app");
    open.applyText("# Title\n\nbodyX text\n\nAgent paragraph.\n");
    const h = getEditor("uo2", "formatted")!;
    h.undo();
    h.flush();
    expect(open.text()).toBe("# Title\n\nbodyX text\n");
    expect(open.origins.at(-1)).toBe("unknown");
    h.redo();
    h.flush();
    expect(open.text()).toBe("# Title\n\nbodyX text\n\nAgent paragraph.\n");
    expect(open.origins.at(-1)).toBe("unknown");
    typeAfter(open.view, "Agent", "Z");
    open.flush();
    expect(open.origins.at(-1)).toBe("app");
  });
});
