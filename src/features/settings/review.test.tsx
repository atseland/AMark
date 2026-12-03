// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const saved: Array<Record<string, unknown>> = [];
vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: { prefsSet: async (p: Record<string, unknown>) => (saved.push(p), p) }, reviewIpc: {}, commentIpc: {} }));

const { ReviewSettings } = await import("./ReviewSettings");
const { useSettings } = await import("../../stores/settings");
const { agentName, reviewerName } = await import("../comments/store");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Settings > Review", () => {
  it("stores the grouping and both names, also when the dialog closes with a field focused", async () => {
    expect(agentName()).toBe("Claude");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<ReviewSettings />));
    const radio = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((b) => b.textContent === label)!;
    expect(radio("Sentence").getAttribute("aria-checked")).toBe("true");
    await act(async () => radio("Word").click());
    expect(useSettings.getState().prefs.diff_granularity).toBe("word");

    const field = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    await act(async () => {
      field("Your name").focus();
      type(field("Your name"), "  Kari Nordmann ");
    });
    await act(async () => field("Your name").blur());
    expect(reviewerName()).toBe("Kari Nordmann");

    await act(async () => type(field("Agent's name"), "Robot"));
    await act(async () => root.unmount());
    expect(agentName()).toBe("Robot");
    expect(saved).toEqual([{ diff_granularity: "word" }, { reviewer_name: "Kari Nordmann" }, { agent_comment_name: "Robot" }]);
  });
});
