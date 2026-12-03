// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { useSettings } from "../../stores/settings";
import { openFormatted, type Harness } from "../editor/formattedHarness";
import { answerPastePrompt, usePastePrompt } from "./paste";

const FM = "---\ntitle: Pasted note\n---\n\nPasted body.\n";
const paste = (h: Harness, text: string) => {
  const clipboardData = { files: [], types: ["text/plain"], getData: (t: string) => (t === "text/plain" ? text : "") };
  const C = (globalThis as unknown as { ClipboardEvent: new (t: string, i: object) => Event }).ClipboardEvent;
  h.view.dom.dispatchEvent(new C("paste", { bubbles: true, cancelable: true, clipboardData }));
};

let h: Harness | null = null;
afterEach(async () => {
  await h?.unmount();
  h = null;
  useSettings.setState((s) => ({ prefs: { ...s.prefs, paste_front_matter_mode: undefined } }));
});

describe("pasting front matter into the Formatted view", () => {
  it("asks first, and pastes the body without the block when told to strip", async () => {
    h = await openFormatted("# T\n\nbody\n", { settle: 100 });
    paste(h, FM);
    expect(usePastePrompt.getState().open).toBe(true);
    expect(h.text()).toBe("# T\n\nbody\n");
    answerPastePrompt("strip", false);
    await new Promise((r) => setTimeout(r, 50));
    h.flush();
    expect(h.text()).toContain("Pasted body.");
    expect(h.text()).not.toContain("title: Pasted note");
  });

  it("cancelling pastes nothing", async () => {
    h = await openFormatted("# T\n\nbody\n", { settle: 100 });
    paste(h, FM);
    answerPastePrompt(null, false);
    await new Promise((r) => setTimeout(r, 50));
    h.flush();
    expect(h.text()).toBe("# T\n\nbody\n");
  });

  it("mode strip pastes without asking", async () => {
    useSettings.setState((s) => ({ prefs: { ...s.prefs, paste_front_matter_mode: "strip" } }));
    h = await openFormatted("# T\n\nbody\n", { settle: 100 });
    paste(h, FM);
    expect(usePastePrompt.getState().open).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    h.flush();
    expect(h.text()).toContain("Pasted body.");
    expect(h.text()).not.toContain("title: Pasted note");
  });

  it("text without front matter is left to the normal paste", async () => {
    h = await openFormatted("# T\n\nbody\n", { settle: 100 });
    paste(h, "just some words");
    expect(usePastePrompt.getState().open).toBe(false);
  });
});
