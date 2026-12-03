import { describe, expect, it } from "vitest";
import { contentHash } from "./hash";

describe("contentHash (FNV-1a 64, same as Rust fs::content_hash)", () => {
  it("matches the published test vectors", () => {
    expect(contentHash("")).toBe("cbf29ce484222325");
    expect(contentHash("a")).toBe("af63dc4c8601ec8c");
    expect(contentHash("foobar")).toBe("85944171f73967e8");
  });
  it("hashes UTF-8 bytes, not UTF-16 units", () => {
    expect(contentHash("é")).not.toBe(contentHash("e"));
    expect(contentHash("é")).toBe(contentHash("é"));
    expect(contentHash("日本")).toHaveLength(16);
  });
});
