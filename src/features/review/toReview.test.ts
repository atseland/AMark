/** Many files (M9): which files wait, their order, and the next undecided one. */
import { describe, expect, it } from "vitest";
import type { PendingRow } from "../../lib/ipc";
import type { Doc } from "../../stores/documents";
import { waitingNote } from "../workspace/Waiting";
import { fileNotes, nextFile, summaryOf, summaryWords, waitingFiles, type ReviewFile, type WaitingInput } from "./toReview";

const row = (path: string, content: string, current: string, over: Partial<PendingRow> = {}): PendingRow => ({ path, content, current, disk_text: current, origin_kind: "file", origin_ref: null, lanes: null, ledger: null, conflict: null, ...over });

const input = (over: Partial<WaitingInput> = {}): WaitingInput => ({ folder: "/w", docs: [], reviews: {}, sessions: {}, rows: [], proposals: [], unapproved: {}, status: {}, commits: {}, granularity: "sentence", ...over });

/** A change another program made while AMark was not looking. */
const outside = (path: string) => row(path, "One.\n", "Two.\n", { disk_text: "One.\n", lanes: null });

describe("to review", () => {
  it("lists files with something to decide, in the order of their paths", () => {
    const files = waitingFiles(
      input({
        rows: [outside("/w/specs/tools.md"), outside("/w/specs/retrieval.md"), outside("/elsewhere/x.md")],
        proposals: [{ id: "p1", path: "/w/specs/evals.md", status: "pending", base_text: "a\n", proposed_text: "b\n" } as never],
        commits: { "/w/AGENTS.md": 2 },
      }),
    );
    expect(files.map((f) => [f.rel, f.undecided])).toEqual([
      ["AGENTS.md", 2],
      ["specs/evals.md", 1],
      ["specs/retrieval.md", 1],
      ["specs/tools.md", 1],
    ]);
    expect(files[2]!.items.map((i) => i.tag)).toEqual(["O1"]);
    expect(summaryWords(summaryOf(files))).toBe("Review: 4 files · 5 undecided");
    expect(fileNotes(files[0]!)).toEqual(["Audit: 2 new commits since you last reviewed"]);
  });

  it("leaves out a file whose only changes are what the user typed", () => {
    const typed = row("/w/mine.md", "One.\n", "Two.\n", { lanes: JSON.stringify({ r: [[5, "app"]], t: [[0, "app", "One.\n"]] }) });
    expect(waitingFiles(input({ rows: [typed] }))).toEqual([]);
    const doc = { id: "d", kind: "file", path: "/w/mine.md", text: "Two.\n" } as Doc;
    const reviews = { d: { loaded: true, conflict: null, changes: [] } } as never;
    expect(waitingFiles(input({ docs: [doc], reviews, sessions: { d: { open: false, items: [], ledger: { entries: [], closed: false } } as never } }))).toEqual([]);
  });

  it("lists a file whose record does not prove the change is only the user's (R1)", () => {
    // A record stored without the removed text: who took "One." out is not known.
    const legacy = row("/w/old.md", "One.\n", "Two.\n", { lanes: JSON.stringify({ r: [[5, "app"]], t: [] }) });
    expect(waitingFiles(input({ rows: [legacy] })).map((f) => f.path)).toEqual(["/w/old.md"]);
  });

  it("says what waits on the welcome screen", () => {
    const [f] = waitingFiles(input({ rows: [outside("/w/a.md")], unapproved: { "/w/a.md": { path: "/w/a.md", mode: "propose", state: "unapproved" } } }));
    expect(waitingNote(f!)).toBe("1 change · 1 not approved");
  });

  it("goes to the next undecided file, round the list, and starts at the first from elsewhere", () => {
    const list = ["/w/a.md", "/w/c.md", "/w/e.md"].map((path) => ({ path, rel: path.slice(3) }) as ReviewFile);
    expect(nextFile(list, "/w/a.md", 1)!.rel).toBe("c.md");
    expect(nextFile(list, "/w/e.md", 1)!.rel).toBe("a.md");
    expect(nextFile(list, "/w/a.md", -1)!.rel).toBe("e.md");
    expect(nextFile(list, null, 1)!.rel).toBe("a.md");
    expect(nextFile(list, null, -1)!.rel).toBe("e.md");
    expect(nextFile(list.slice(0, 1), "/w/a.md", 1)).toBeNull();
    expect(nextFile([], null, 1)).toBeNull();
  });
});
