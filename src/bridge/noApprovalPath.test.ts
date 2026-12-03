// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * "Approval only by a click in the UI": nothing an MCP tool handler runs may reach the commands that
 * approve (record approval, accept / reject / dismiss a proposal) or the UI service that calls them.
 * The handlers are the files under src/bridge and the git handlers; this guards the imports.
 */
const FORBIDDEN = [/features\/proposals\/service/, /\.recordDisk\b/, /\.accept\s*\(/, /\.decide\s*\(/, /approval_record_disk/, /proposal_accept\b/, /proposal_decide/, /acceptProposal|rejectProposal|approveOutside|revertToApproved/];

function sources(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => join(dir, f));
}

describe("approval is not reachable from MCP tool handlers", () => {
  const files = [...sources("src/bridge"), "src/features/git/handlers.ts"];
  for (const file of files) {
    it(file, () => {
      const text = readFileSync(file, "utf8");
      for (const re of FORBIDDEN) expect(text, `${file} must not match ${re}`).not.toMatch(re);
    });
  }

  it("the UI service is imported by UI code only", () => {
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith(".test.ts") && /from "[./]+\/(features\/)?proposals\/service"|from "\.\/service"/.test(readFileSync(p, "utf8")) && p.includes("proposals")) users.push(p);
        else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith(".test.ts") && /features\/proposals\/service"/.test(readFileSync(p, "utf8"))) users.push(p);
      }
    };
    walk("src");
    expect(users.length).toBeGreaterThan(0);
    expect(users.filter((p) => p.includes("bridge") || p.includes("features/git"))).toEqual([]);
  });
});
