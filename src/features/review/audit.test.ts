import { describe, expect, it } from "vitest";
import { attribute, commitByline, commitLane, commitRejectBlocker, replayLanes, type AuditInfo } from "./audit";
import { computeChanges, originFromLanes } from "./changes";
import { lanesIn, type Lane } from "./lanes";

const c = (hash: string, text: string) => ({ hash, text });

function review(reviewed: string, commits: Array<{ hash: string; text: string }>, disk: string, current = disk) {
  const lanes = replayLanes({ reviewed_text: reviewed, commits: commits as never }, disk);
  const order = commits.map((x) => x.hash);
  return computeChanges({
    baseline: reviewed,
    current,
    granularity: "word",
    originOf: (f, t, slide) => originFromLanes(lanesIn(lanes, f, t, slide)),
    attributeOf: (f, t, slide) => attribute(lanesIn(lanes, f, t, slide), order),
  }).changes;
}

const BASE = "Alpha one.\n\nBeta two.\n\nGamma three.\n";

describe("audit replay", () => {
  it("attributes each change to the commit that wrote it", () => {
    const a = BASE.replace("Alpha one.", "Alpha ONE.");
    const b = a.replace("Gamma three.", "Gamma THREE.");
    const changes = review(BASE, [c("aaa", a), c("bbb", b)], b);
    expect(changes).toHaveLength(2);
    expect(changes[0]!.attribution).toEqual({ commits: ["aaa"], uncommitted: false });
    expect(changes[1]!.attribution).toEqual({ commits: ["bbb"], uncommitted: false });
    expect(changes[0]!.origin).toBe("incoming");
  });

  it("names the last commit that touched text an earlier commit had changed", () => {
    const a = BASE.replace("Beta two.", "Beta TWO.");
    const b = a.replace("TWO", "2");
    const [ch] = review(BASE, [c("aaa", a), c("bbb", b)], b);
    expect(ch!.newText).toContain("2");
    expect(ch!.attribution!.commits).toEqual(["bbb"]);
  });

  it("a merge resolution is the merge commit's change, not an uncommitted one", () => {
    // main edited Alpha, the side branch edited it differently, the merge commit holds the hand-resolved text
    const main = BASE.replace("Alpha one.", "Alpha MAIN.");
    const merged = BASE.replace("Alpha one.", "Alpha resolved.");
    const changes = review(BASE, [c("mainc", main), c("merge", merged)], merged);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.attribution).toEqual({ commits: ["merge"], uncommitted: false });
  });

  it("marks working-tree edits as uncommitted and keeps committed ones separate", () => {
    const a = BASE.replace("Alpha one.", "Alpha ONE.");
    const disk = a.replace("Beta two.", "Beta TWO.");
    const changes = review(BASE, [c("aaa", a)], disk);
    expect(changes.map((x) => x.attribution)).toEqual([
      { commits: ["aaa"], uncommitted: false },
      { commits: [], uncommitted: true },
    ]);
  });

  it("attributes a deletion to the commit that removed the text", () => {
    const a = BASE.replace("Beta two.\n\n", "");
    const b = a.replace("Alpha one.", "Alpha 1.");
    const changes = review(BASE, [c("aaa", a), c("bbb", b)], b);
    const del = changes.find((x) => x.kind === "delete")!;
    expect(del.attribution!.commits).toEqual(["aaa"]);
    expect(changes.find((x) => x.kind !== "delete")!.attribution!.commits).toEqual(["bbb"]);
  });

  it("a change touched by two commits lists both, oldest first", () => {
    const a = BASE.replace("Alpha one.", "Alpha one and a half.");
    const b = a.replace("a half", "a third");
    const [ch] = review(BASE, [c("aaa", a), c("bbb", b)], b);
    expect(ch!.attribution!.commits).toEqual(["aaa", "bbb"]);
  });

  it("text typed in the editor on top of the disk text is in-app, not a commit", () => {
    const a = BASE.replace("Alpha one.", "Alpha ONE.");
    const typed = a.replace("Gamma three.", "Gamma typed.");
    // typing is added by the review service as the "app" lane; emulate with replay on the typed text as "uncommitted"
    const changes = review(BASE, [c("aaa", a)], a, typed);
    expect(changes.find((x) => x.newText.includes("typed"))?.attribution?.commits ?? []).toEqual([]);
  });

  it("no commits and a clean tree: nothing", () => {
    expect(review(BASE, [], BASE)).toEqual([]);
  });

  it("commit lanes count as incoming for the origin label", () => {
    expect(originFromLanes(new Set<Lane>([commitLane("x"), "base"]))).toBe("incoming");
    expect(originFromLanes(new Set<Lane>(["uncommitted"]))).toBe("incoming");
    expect(originFromLanes(new Set<Lane>([commitLane("x"), "app"]))).toBe("mixed");
  });
});

describe("audit helpers", () => {
  it("builds a byline with co-authors once", () => {
    expect(commitByline({ author: "Ann", coauthors: [] })).toBe("Ann");
    expect(commitByline({ author: "Ann", coauthors: ["Claude", "Ann"] })).toBe("Ann, with Claude");
  });

  const info = (over: Partial<AuditInfo> = {}): AuditInfo => ({ root: "/r", rel: "a.md", head: "h", reviewed: "r", reviewedText: "R", commits: [], totalCommits: 0, headText: "T", headMissing: false, lossy: false, ...over });

  it("a rejection is committed only for a saved file equal to HEAD", () => {
    expect(commitRejectBlocker(info(), "T", "T")).toBeNull();
    expect(commitRejectBlocker(info(), "T2", "T")).toMatch(/not saved/);
    expect(commitRejectBlocker(info(), "T2", "T2")).toMatch(/uncommitted/);
    expect(commitRejectBlocker(info({ lossy: true }), "T", "T")).toMatch(/UTF-8/);
    expect(commitRejectBlocker(info({ headMissing: true }), "T", "T")).toMatch(/not tracked/);
  });
});
