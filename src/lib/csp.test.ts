import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const conf = JSON.parse(readFileSync(resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")) as {
  app: { security: { csp: string | null; devCsp?: string | null } };
};

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((d) => d[0])
      .map((d) => [d[0]!, d.slice(1)] as const),
  );
}

describe("main webview CSP", () => {
  const csp = conf.app.security.csp;

  it("is set", () => {
    expect(typeof csp).toBe("string");
  });

  it("never lets the app load remote images, scripts or connections", () => {
    const d = directives(csp!);
    expect(d.get("default-src")).toEqual(["'self'"]);
    const img = d.get("img-src")!;
    expect(img).toEqual(expect.arrayContaining(["'self'", "data:", "blob:", "amark-img:", "http://amark-img.localhost", "amark-source:"]));
    expect(img.filter((s) => s !== "http://amark-img.localhost").some((s) => s === "*" || s.startsWith("http:") || s.startsWith("https:"))).toBe(false);
    expect(img).not.toContain("asset:");
    expect(d.get("script-src")).toEqual(["'self'"]);
    expect(csp).not.toContain("unsafe-eval");
    const connect = d.get("connect-src")!;
    expect(connect).toEqual(expect.arrayContaining(["ipc:", "http://ipc.localhost", "'self'"]));
    expect(connect.some((s) => s === "*" || s.startsWith("https:"))).toBe(false);
    // Screenshots of captured pages are pictures only: nothing frames, fetches or runs them.
    expect([...d].filter(([, sources]) => sources.includes("amark-source:")).map(([name]) => name)).toEqual(["img-src"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
  });

  it("the dev CSP only adds the Vite dev server", () => {
    const dev = directives(conf.app.security.devCsp!);
    expect(dev.get("connect-src")).toEqual(expect.arrayContaining(["ws://localhost:1420"]));
    expect(dev.get("img-src")).toEqual(directives(csp!).get("img-src"));
  });
});
