import { describe, expect, it } from "vitest";
import readme from "../../../README.md?raw";
import { readmeForApp } from "./readme";

describe("the README as shown in Settings > About", () => {
  it("replaces pictures the app cannot load with one note", () => {
    const out = readmeForApp("# T\n\n![one](docs/media/a.png)\n\ntext\n\n![two](docs/media/b.png)\n");
    expect(out).not.toContain("![");
    expect(out.match(/README on GitHub/g)).toHaveLength(1);
    expect(out).toContain("text");
  });

  it("drops comment blocks, which would otherwise show as text", () => {
    const out = readmeForApp("a\n\n<!--\n  to be recorded\n\n![demo](docs/media/demo.gif)\n-->\n\nb\n");
    expect(out).not.toMatch(/recorded|demo|-->|README on GitHub/);
    expect(out).toContain("a\n");
    expect(out).toContain("b\n");
  });

  it("keeps a comment marker quoted in the text", () => {
    const line = "Comments are kept in the file (`<!--amark: ...-->`).\n";
    expect(readmeForApp(line)).toBe(line);
  });

  it("leaves nothing in this README that the app cannot show", () => {
    const out = readmeForApp(readme);
    expect(out).not.toContain("![");
    expect(out).not.toMatch(/^<!--/m);
    expect(out).toContain("<!--amark: ...-->");
    expect(out).toContain("## Security model");
  });

  it("drops a line of status badges, keeps a linked badge-like image inside a sentence", () => {
    const md = "# T\n\n[![CI](https://x.test/b.svg)](https://x.test/ci) [![L](https://x.test/l.svg)](https://x.test/l)\n\nSee [![CI](https://x.test/b.svg)](https://x.test/ci) above.\n";
    expect(readmeForApp(md)).toBe("# T\n\nSee [![CI](https://x.test/b.svg)](https://x.test/ci) above.\n");
  });
});
