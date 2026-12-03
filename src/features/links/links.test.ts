import { describe, expect, it } from "vitest";
import { extractHeadings } from "../outline/headings";
import { findSlug, isFollowable, linkAt, resolveLink } from "./links";

const FROM = "/work/docs/guide/intro.md";

describe("resolveLink", () => {
  it("anchors", () => {
    expect(resolveLink("#setup", FROM, null)).toEqual({ kind: "anchor", slug: "setup" });
    expect(resolveLink("#bl%C3%A5b%C3%A6r", FROM, null)).toEqual({ kind: "anchor", slug: "blåbær" });
    expect(resolveLink("#setup", null, null)).toEqual({ kind: "anchor", slug: "setup" });
    expect(resolveLink("#", FROM, null)).toEqual({ kind: "anchor", slug: "" });
  });
  it("other documents, relative to the linking one", () => {
    expect(resolveLink("other.md", FROM, null)).toEqual({ kind: "document", path: "/work/docs/guide/other.md", slug: null });
    expect(resolveLink("../ref/API.md#get-user", FROM, null)).toEqual({ kind: "document", path: "/work/docs/ref/API.md", slug: "get-user" });
    expect(resolveLink("./My%20Notes.markdown#a", FROM, null)).toEqual({ kind: "document", path: "/work/docs/guide/My Notes.markdown", slug: "a" });
    expect(resolveLink("My Notes.md", FROM, null)).toMatchObject({ path: "/work/docs/guide/My Notes.md" });
    expect(resolveLink("100%.md", FROM, null)).toMatchObject({ path: "/work/docs/guide/100%.md" });
  });
  it("a leading slash is the open folder's root for a document inside it", () => {
    expect(resolveLink("/README.md", FROM, "/work")).toMatchObject({ path: "/work/README.md" });
    expect(resolveLink("/tmp/x.md", FROM, "/elsewhere")).toMatchObject({ path: "/tmp/x.md" });
    expect(resolveLink("/tmp/x.md", FROM, null)).toMatchObject({ path: "/tmp/x.md" });
  });
  it("leaves everything else alone", () => {
    for (const href of ["https://a.example/b.md", "mailto:a@b.c", "file:///etc/x.md", "javascript:alert(1)", "//host/x.md", "image.png", "dir/", "", "  "]) {
      expect(resolveLink(href, FROM, null).kind, href).toBe("other");
      expect(isFollowable(href), href).toBe(false);
    }
  });
  it("a draft cannot resolve a relative file", () => {
    expect(resolveLink("other.md#x", null, "/work")).toEqual({ kind: "unsaved" });
    expect(isFollowable("other.md")).toBe(true);
  });
});

describe("findSlug", () => {
  const hs = extractHeadings("# Intro\n## Set up\n## Set up\n");
  it("finds the exact anchor, then ignores case", () => {
    expect(findSlug(hs, "set-up")).toBe(1);
    expect(findSlug(hs, "set-up-1")).toBe(2);
    expect(findSlug(hs, "Set-Up")).toBe(1);
    expect(findSlug(hs, "nope")).toBe(-1);
  });
});

describe("linkAt", () => {
  const text = "---\ntitle: [not](#x)\n---\n\nSee [the *part*](#part) and [api](api.md#get \"t\") or [ref][r] and <https://a.example>.\n\n`[code](#no)`\n\n[r]: other.md#sec\n";
  const at = (needle: string, plus = 1) => linkAt(text, text.indexOf(needle) + plus);
  it("finds inline, reference-style and auto links", () => {
    expect(at("[the", 0)).toBe("#part");
    expect(at("*part*")).toBe("#part");
    expect(at("(#part)", 2)).toBe("#part");
    expect(at("[api]")).toBe("api.md#get");
    expect(at("[ref][r]")).toBe("other.md#sec");
    expect(at("<https")).toBe("https://a.example");
    expect(at("[r]: other")).toBe("other.md#sec");
  });
  it("is null outside a link, in code and in front matter", () => {
    expect(at("See ", 0)).toBeNull();
    expect(linkAt(text, text.indexOf("(#part)") + "(#part)".length)).toBeNull();
    expect(at("[code]", 2)).toBeNull();
    expect(at("[not]", 2)).toBeNull();
  });
});
