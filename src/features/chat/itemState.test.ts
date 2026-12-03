import { describe, expect, it } from "vitest";
import { appendDelta, formatCost, inputPreview, toolLabel, upsertItem, usageLine } from "./itemState";
import type { ChatItem, SessionRow } from "./types";

const item = (id: number, extra: Partial<ChatItem> = {}): ChatItem => ({ id, kind: "text", text: "", ...extra });

describe("items", () => {
  it("upserts by id and keeps order", () => {
    let items: ChatItem[] = [];
    items = upsertItem(items, item(1));
    items = upsertItem(items, item(3));
    items = upsertItem(items, item(2));
    expect(items.map((i) => i.id)).toEqual([1, 2, 3]);
    items = upsertItem(items, item(2, { text: "x" }));
    expect(items).toHaveLength(3);
    expect(items[1]!.text).toBe("x");
  });
  it("appends deltas to streaming items and ignores unknown ids", () => {
    let items = [item(1, { text: "He", streaming: true })];
    items = appendDelta(items, 1, "llo");
    expect(items[0]!.text).toBe("Hello");
    expect(appendDelta(items, 99, "x")).toBe(items);
  });
});

describe("labels", () => {
  it("splits mcp tool names", () => {
    expect(toolLabel("mcp__amark__read_document")).toEqual({ server: "amark", tool: "read_document" });
    expect(toolLabel("Bash")).toEqual({ server: null, tool: "Bash" });
  });
  it("previews inputs", () => {
    expect(inputPreview({ command: "ls -la" })).toBe("ls -la");
    expect(inputPreview({})).toBe("");
    expect(inputPreview({ a: 1 })).toBe('{"a":1}');
  });
  it("formats cost and usage", () => {
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(1.234)).toBe("$1.23");
    const row = {
      totalCostUsd: 0.5,
      lastUsage: JSON.stringify({ inputTokens: 2, cacheReadTokens: 24750, cacheCreationTokens: 12194, outputTokens: 14 }),
    } as SessionRow;
    expect(usageLine(row)).toBe("Last turn: 37k in, 14 out · chat $0.50");
    expect(usageLine(undefined)).toBe("");
  });
});
