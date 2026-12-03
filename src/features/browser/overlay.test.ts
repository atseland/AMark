import { beforeEach, describe, expect, it } from "vitest";
import { useOverlays } from "./overlay";

describe("overlay registry", () => {
  beforeEach(() => useOverlays.setState({ keys: new Set() }));

  it("is active while any key is registered", () => {
    const s = useOverlays.getState();
    s.add("a");
    s.add("b");
    expect(useOverlays.getState().keys.size).toBe(2);
    s.remove("a");
    expect(useOverlays.getState().keys.size).toBe(1);
    s.remove("b");
    expect(useOverlays.getState().keys.size).toBe(0);
  });

  it("add and remove are idempotent", () => {
    const s = useOverlays.getState();
    s.add("a");
    s.add("a");
    s.remove("x");
    expect(useOverlays.getState().keys.size).toBe(1);
  });
});
