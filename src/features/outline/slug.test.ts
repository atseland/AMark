import { describe, expect, it } from "vitest";
import { Slugger, slugify } from "./slug";

describe("slugify (GitHub style)", () => {
  it.each([
    ["Hello World", "hello-world"],
    ["  Padded  ", "padded"],
    ["What's new? (2.0)", "whats-new-20"],
    ["API: `get_user` & more!", "api-get_user--more"],
    ["Two  spaces", "two--spaces"],
    ["a - b", "a---b"],
    ["Blåbærsyltetøy på brød", "blåbærsyltetøy-på-brød"],
    ["Заголовок 一二", "заголовок-一二"],
    ["Ship it 🚀", "ship-it-"],
    ["foo.bar/baz", "foobarbaz"],
    ["étude", "étude"],
    ["!!!", ""],
  ])("%s -> %s", (text, slug) => {
    expect(slugify(text)).toBe(slug);
  });
});

describe("Slugger", () => {
  it("numbers repeats -1, -2", () => {
    const s = new Slugger();
    expect([s.slug("Setup"), s.slug("Setup"), s.slug("setup!")]).toEqual(["setup", "setup-1", "setup-2"]);
  });
  it("never hands out the same anchor twice, even when a heading is literally called like a repeat", () => {
    const s = new Slugger();
    expect([s.slug("a-1"), s.slug("a"), s.slug("a"), s.slug("a-1")]).toEqual(["a-1", "a", "a-2", "a-1-1"]);
  });
  it("starts over for each document", () => {
    expect(new Slugger().slug("x")).toBe("x");
    expect(new Slugger().slug("x")).toBe("x");
  });
});
