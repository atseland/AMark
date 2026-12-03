// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const openExternal = vi.fn();
vi.mock("../../lib/ipc", () => ({ browserIpc: { openExternal } }));

const { Markdown, imageHost } = await import("./Markdown");

describe("chat Markdown", () => {
  it("never renders a remote image as an <img> (no request leaves the app)", () => {
    const html = renderToStaticMarkup(<Markdown text={"![x](https://evil.test/p.png?d=SECRET)"} />);
    expect(html).not.toContain("<img");
    expect(html).toContain("Open image (evil.test)");
    expect(html).toContain("chat-image-placeholder");
  });

  it("blocks non-http image sources", () => {
    const html = renderToStaticMarkup(<Markdown text={"![x](file:///etc/passwd)"} />);
    expect(html).not.toContain("<img");
    expect(html).toContain("blocked");
  });

  it("shows inline data:image pictures", () => {
    const html = renderToStaticMarkup(<Markdown text={"![x](data:image/png;base64,AAAA)"} />);
    expect(html).toContain("<img");
  });

  it("extracts the host", () => {
    expect(imageHost("https://a.b:8080/x")).toBe("a.b:8080");
    expect(imageHost("javascript:alert(1)")).toBeNull();
    expect(imageHost("not a url")).toBeNull();
  });
});
