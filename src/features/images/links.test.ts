import { describe, expect, it } from "vitest";
import { imageMarkdown, isImagePath, remoteHost, remoteImageHosts, resolveLocalImage, usefulName } from "./links";

describe("image links", () => {
  it("resolves relative links against the document and decodes them", () => {
    expect(resolveLocalImage("/w/notes/Doc.md", "Doc.assets/a%20b.png")).toBe("/w/notes/Doc.assets/a b.png");
    expect(resolveLocalImage("/w/notes/Doc.md", "./x.png")).toBe("/w/notes/x.png");
    expect(resolveLocalImage("/w/notes/Doc.md", "../shared/x.png?raw=1#f")).toBe("/w/shared/x.png");
    expect(resolveLocalImage("/w/notes/Doc.md", "/abs/x.png")).toBe("/abs/x.png");
    expect(resolveLocalImage("/w/notes/Doc.md", "file:///abs/x%20y.png")).toBe("/abs/x y.png");
    expect(resolveLocalImage("/w/Doc.md", "../../../../x.png")).toBe("/x.png");
  });
  it("leaves remote, data and other schemes alone", () => {
    for (const l of ["https://e.com/a.png", "HTTP://e.com/a.png", "data:image/png;base64,AA", "blob:x", "javascript:alert(1)", "mailto:a@b.c", ""]) {
      expect(resolveLocalImage("/w/Doc.md", l)).toBeNull();
    }
  });
  it("finds remote hosts", () => {
    const md = "![a](https://Img.example.com/a.png \"t\") text ![b](<http://cdn.example.org/b c.png>)\n<img src='https://img.example.com/z.png' width=3>\n![l](local.png)";
    expect(remoteImageHosts(md)).toEqual(["img.example.com", "cdn.example.org"]);
    expect(remoteHost("https://user@Example.com:8080/x")).toBe("example.com");
    expect(remoteHost("local.png")).toBeNull();
  });
  it("writes markdown images", () => {
    expect(imageMarkdown("Doc.assets/a.png", "a [b]")).toBe("![a  b](Doc.assets/a.png)");
    expect(imageMarkdown("my pic (1).png")).toBe("![](<my pic (1).png>)");
  });
  it("recognises images and generic names", () => {
    expect(isImagePath("/x/y.PNG")).toBe(true);
    expect(isImagePath("/x/y.md")).toBe(false);
    expect(usefulName("image.png")).toBeUndefined();
    expect(usefulName("diagram.png")).toBe("diagram.png");
  });
});
