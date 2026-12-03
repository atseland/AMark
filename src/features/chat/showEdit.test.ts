import { describe, expect, it, vi } from "vitest";
import type { Change } from "../review/changes";
import { editSummary } from "./toolText";

vi.mock("../review/service", () => ({}));
vi.mock("../review/reveal", () => ({}));
vi.mock("../editor/formatCommands", () => ({}));
vi.mock("../../lib/ipc", () => ({}));
vi.mock("../../stores/documents", () => ({}));
vi.mock("../../stores/folder", () => ({}));
vi.mock("../../stores/ui", () => ({}));

const { changeFor } = await import("./showEdit");

const change = (id: string, curFrom: number, curTo: number, origin: Change["origin"] = "agent") => ({ id, curFrom, curTo, origin }) as Change;

describe("show in document", () => {
  const text = "note\nuser text\nnote\n";
  it("finds the agent's pending change that holds the edit, not an earlier twin of its words", () => {
    expect(changeFor([change("c1", 15, 19)], text, "note")?.id).toBe("c1");
    expect(changeFor([change("c1", 15, 19, "in-app")], text, "note")).toBeUndefined();
    expect(changeFor([change("c1", 15, 19)], text, "gone")).toBeUndefined();
    expect(changeFor([change("c1", 15, 19)], text, "  ")).toBeUndefined();
  });
  it("sums up only edits that ran", () => {
    const input = { path: "/a.md", old_string: "one", new_string: "two" };
    expect(editSummary({ id: 1, kind: "tool", name: "mcp__amark__edit_document", status: "done", input })?.line).toBe("“one” → “two”");
    expect(editSummary({ id: 1, kind: "tool", name: "mcp__amark__edit_document", status: "error", isError: true, input })).toBeNull();
    expect(editSummary({ id: 1, kind: "tool", name: "mcp__amark__edit_document", status: "done", input, result: "Proposed change p1" })).toBeNull();
  });
});
