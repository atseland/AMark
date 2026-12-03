import { describe, expect, it } from "vitest";
import { friendlyError } from "./errors";
import { modelName, whenUsed } from "./itemState";
import { holdsQueue, pendingCount, pendingIn, reusableChat, trackPending } from "./queue";
import type { ChatItem, SessionRow } from "./types";

const card = (status: string, approvalId = "a"): ChatItem => ({ id: 1, kind: "approval", status, approvalId });

describe("waiting cards", () => {
  it("are tracked from the items of every chat", () => {
    let p = trackPending({}, "s1", card("pending"));
    expect(trackPending(p, "s1", card("pending"))).toBe(p);
    p = trackPending(p, "s2", card("pending", "b"));
    expect(pendingCount(p)).toBe(2);
    p = trackPending(p, "s1", card("allowed"));
    expect(pendingCount(p)).toBe(1);
    expect(trackPending(p, "s1", { id: 2, kind: "text" })).toBe(p);
    expect(pendingIn([card("pending"), card("denied", "b"), { id: 3, kind: "approval", status: "blocked" }])).toEqual(["a"]);
  });
});

describe("queued messages", () => {
  const user: ChatItem = { id: 1, kind: "user" };
  it("wait for the user after a stop or an error of the last turn only", () => {
    expect(holdsQueue([user, { id: 2, kind: "text" }])).toBe(false);
    expect(holdsQueue([user, { id: 2, kind: "error" }])).toBe(true);
    expect(holdsQueue([user, { id: 2, kind: "notice", status: "stopped" }])).toBe(true);
    expect(holdsQueue([user, { id: 2, kind: "error" }, { id: 3, kind: "user" }])).toBe(false);
  });
});

describe("empty chats", () => {
  const row = (id: string, extra: Partial<SessionRow> = {}): SessionRow => ({ id, claudeSessionId: null, title: "", cwd: "/proj", model: null, totalCostUsd: 0, lastUsage: null, createdAt: "", updatedAt: "", ...extra });
  it("are reused instead of piling up, in the same folder only", () => {
    const rows = [row("used", { title: "Hello" }), row("empty"), row("other", { cwd: "/else" })];
    expect(reusableChat(rows, {}, "used", "/proj")).toBe("empty");
    expect(reusableChat(rows, {}, "empty", "/proj/")).toBe("empty");
    expect(reusableChat(rows, { empty: [{ id: 1, kind: "user" }] }, "empty", "/proj")).toBeNull();
    expect(reusableChat(rows, {}, null, "/third")).toBeNull();
    expect(reusableChat([row("home", { cwd: "/Users/kari" })], {}, null, null)).toBe("home");
  });
});

describe("words", () => {
  it("turns errors into sentences and keeps the raw text", () => {
    expect(friendlyError("API Error: 429 {…}").message).toContain("Too many requests");
    expect(friendlyError('API Error: 401 {"type":"error","error":{"type":"authentication_error"}}').message).toContain("claude auth login");
    expect(friendlyError("The agent process ended unexpectedly: panic at …")).toMatchObject({ message: "The agent stopped unexpectedly. Try again.", details: expect.stringContaining("panic") });
    expect(friendlyError("This chat's working folder no longer exists: /x. Start a new chat.")).toEqual({ message: "This chat's working folder no longer exists: /x. Start a new chat.", details: null });
    expect(friendlyError('weird {"a":1}')).toEqual({ message: "The agent ran into a problem.", details: 'weird {"a":1}' });
  });
  it("names models and days", () => {
    expect(modelName("claude-haiku-5-5-20251001")).toBe("Haiku 5.5");
    expect(modelName("claude-sonnet-4")).toBe("Sonnet 4");
    expect(modelName("something-else")).toBe("something-else");
    expect(modelName(null)).toBe("");
    const now = new Date(2026, 11, 2, 12, 0);
    expect(whenUsed(new Date(2026, 11, 2, 9, 5).toISOString(), now)).toBe("09:05");
    expect(whenUsed(new Date(2026, 11, 1, 23, 0).toISOString(), now)).toBe("Yesterday");
    expect(whenUsed(new Date(2026, 10, 12).toISOString(), now)).toBe("12 Nov");
    expect(whenUsed("nonsense", now)).toBe("");
  });
});
