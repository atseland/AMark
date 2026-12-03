import { describe, expect, it } from "vitest";
import { addressParts, isInsecure } from "./address";

describe("the address as shown", () => {
  it("puts the host apart and leaves the scheme out", () => {
    expect(addressParts("https://example.org/")).toEqual({ host: "example.org", rest: "" });
    expect(addressParts("http://127.0.0.1:49695/a/b?q=1#c")).toEqual({ host: "127.0.0.1:49695", rest: "/a/b?q=1#c" });
  });
  it("never shows a user name where the host belongs", () => {
    expect(addressParts("https://bank.example@evil.test/x")).toEqual({ host: "evil.test", rest: "/x" });
  });
  it("spells other alphabets in the host so that look-alikes show", () => {
    expect(addressParts("https://exаmple.org/")!.host).toMatch(/^xn--/);
  });
  it("leaves other addresses alone", () => {
    for (const u of ["file:///tmp/a.html", "data:text/html,x", "about:blank", "not a url"]) expect(addressParts(u)).toBeNull();
  });
  it("marks http, and only http", () => {
    expect(isInsecure("http://example.org")).toBe(true);
    expect(isInsecure("HTTP://example.org")).toBe(true);
    expect(isInsecure("https://example.org")).toBe(false);
    expect(isInsecure("file:///x")).toBe(false);
    expect(isInsecure("")).toBe(false);
  });
});
