import { describe, expect, it } from "vitest";
import { expandToWords, liveUrl, textDirective } from "./textFragment";

describe("text directive", () => {
  it("names a short quote whole", () => {
    expect(textDirective("Version 1.0 shipped in March 2019.")).toBe("text=Version%201.0%20shipped%20in%20March%202019.");
  });

  it("encodes what is syntax in a directive and in an address", () => {
    // `-`, `,` and `&` separate or mark terms; `#` and `%` belong to the address.
    expect(textDirective("a-b, c & d #1 100% done")).toBe("text=a%2Db%2C%20c%20%26%20d%20%231%20100%25%20done");
    expect(textDirective("prefix-, text=x,-suffix")).toBe("text=prefix%2D%2C%20text%3Dx%2C%2Dsuffix");
    expect(textDirective("“Quoted” – it’s ok")).toBe(`text=${encodeURIComponent("“Quoted” – it’s ok")}`);
  });

  it("collapses spacing and survives a broken character", () => {
    expect(textDirective("  spaced \u00a0  out words  ")).toBe("text=spaced%20out%20words");
    expect(textDirective("half \ud800 pair")).toBe("text=half%20%EF%BF%BD%20pair");
    expect(textDirective("emoji 😀 stays")).toBe("text=emoji%20%F0%9F%98%80%20stays");
    expect(textDirective(" \n\t ")).toBeNull();
  });

  it("names a long quote by its first and last words", () => {
    const quote = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
    expect(textDirective(quote)).toBe("text=one%20two%20three%20four%20five,ten%20eleven%20twelve%20thirteen%20fourteen");
  });

  it("never lets start and end overlap", () => {
    const quote = `${"a".repeat(40)} ${"b".repeat(40)} ${"c".repeat(40)} ${"d".repeat(40)}`;
    expect(textDirective(quote)).toBe(`text=${"a".repeat(40)}%20${"b".repeat(40)},${"c".repeat(40)}%20${"d".repeat(40)}`);
    // One endless word cannot be split.
    expect(textDirective("x".repeat(150))).toBe(`text=${"x".repeat(150)}`);
  });

  it("keeps each term inside one block", () => {
    expect(textDirective("The first heading\n\nand then a paragraph that goes on for a long while")).toBe("text=The%20first%20heading,on%20for%20a%20long%20while");
    expect(textDirective("cell one\tcell two")).toBe("text=cell%20one,cell%20two");
  });

  it("uses word boundaries in text without spaces", () => {
    const quote = "これは日本語の長い引用文です。".repeat(10);
    const d = textDirective(quote)!;
    const [start, end] = d.slice("text=".length).split(",").map(decodeURIComponent);
    expect(quote.startsWith(start!)).toBe(true);
    expect(quote).toContain(end!);
    expect(start!.length).toBeLessThan(30);
    expect(end!.length).toBeLessThan(30);
  });
});

describe("expanding to whole words", () => {
  const text = "The release notes say so.";
  const widen = (part: string) => {
    const at = text.indexOf(part);
    return text.slice(...expandToWords(text, at, at + part.length));
  };
  it("widens a range cut inside words", () => {
    expect(widen("lease note")).toBe("release notes");
  });
  it("leaves a range on boundaries alone", () => {
    expect(widen("release notes")).toBe("release notes");
    expect(widen("say so.")).toBe("say so.");
    expect(widen(" notes ")).toBe(" notes ");
  });
});

describe("live page address", () => {
  it("adds the directive", () => {
    expect(liveUrl("https://a.test/x?q=1", "hello world")).toBe("https://a.test/x?q=1#:~:text=hello%20world");
  });
  it("keeps an element id and replaces an old directive", () => {
    expect(liveUrl("https://a.test/x#part", "hello")).toBe("https://a.test/x#part:~:text=hello");
    expect(liveUrl("https://a.test/x#part:~:text=old", "new")).toBe("https://a.test/x#part:~:text=new");
    expect(liveUrl("https://a.test/x#:~:text=old", "new")).toBe("https://a.test/x#:~:text=new");
  });
  it("is the plain address without a quote", () => {
    expect(liveUrl("http://127.0.0.1:8000/p.html", null)).toBe("http://127.0.0.1:8000/p.html");
    expect(liveUrl("http://127.0.0.1:8000/p.html", "  ")).toBe("http://127.0.0.1:8000/p.html");
  });
  it("opens only addresses the browser panel can show", () => {
    expect(liveUrl("file:///tmp/a.html", "x")).toBe("file:///tmp/a.html#:~:text=x");
    for (const url of ["javascript:alert(1)", "data:text/html,x", "tauri://localhost/", "amark-source://localhost/x", "about:blank", "not a url", ""]) {
      expect(liveUrl(url, "x"), url).toBeNull();
    }
  });
});
