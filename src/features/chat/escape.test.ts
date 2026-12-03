/** Escape in the chat while cards wait (re-audit N3-05). */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({ agentIpc: {}, agentEvents: {}, browserIpc: {}, errorMessage: String }));
vi.mock("../editor/formatCommands", () => ({ getEditor: () => undefined }));

const { escapeIn } = await import("./ChatPanel");

describe("Escape in the chat", () => {
  it("is a no to the card that has waited longest, and stops the agent only when none waits", () => {
    expect(escapeIn({ activeId: "a", pending: { a: ["first", "second"] } })).toEqual({ deny: "first" });
    expect(escapeIn({ activeId: "a", pending: { a: ["second"] } })).toEqual({ deny: "second" });
    expect(escapeIn({ activeId: "a", pending: { a: [] } })).toBe("stop");
    // A card of another chat is not what this chat's Escape is about.
    expect(escapeIn({ activeId: "a", pending: { b: ["other"] } })).toBe("stop");
    expect(escapeIn({ activeId: null, pending: {} })).toBe("stop");
  });
});
