/**
 * M9 fixes from phase 6, bugs 1 and 3: edits of different writers that touch stay changes of their
 * own. The changes are computed the way AMark computes them (`reviewOfFile`: the stored lanes and
 * the file), and accept / reject are the pure operations the service applies.
 */
import { describe, expect, it } from "vitest";
import { reviewOfFile } from "./pending";
import { acceptInBaseline, rejectInCurrent, type Change } from "./changes";
import { applyTextChange, lanesInit, serializeLanes, type Lane, type Lanes } from "./lanes";
import { insertCitation } from "../sources/citations";
import { deletedPreview } from "./sourceExtension";
import { changeParts } from "./words";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}

function start(baseline: string): State {
  return { baseline, text: baseline, lanes: lanesInit(baseline.length) };
}

function write(s: State, next: string, lane: Lane): State {
  return { ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) };
}

function changesOf(s: State): Change[] {
  const row = { path: "/p/a.md", content: s.baseline, origin_kind: "file", origin_ref: null, lanes: serializeLanes(s.lanes), disk_text: s.text, ledger: null, current: s.text, conflict: null };
  return reviewOfFile("/p/a.md", row, [], "sentence", 0).changes;
}

const by = (cs: Change[], origin: Change["origin"]) => cs.filter((c) => c.origin === origin);

/** Reject as the service does: the old text goes back through the editor, attributed to the baseline. */
function reject(s: State, c: Change): State {
  return write(s, rejectInCurrent(s.text, c), "base");
}

function accept(s: State, c: Change): State {
  return { ...s, baseline: acceptInBaseline(s.baseline, c) };
}

const CITE = { source_id: "src_0123456789abcdef", quote: "foxes run", url: "https://example.com/fox", title: "Fox", accessed: "2026-12-01" };

function cite(s: State, afterText: string, lane: Lane = "a:e1"): { s: State; label: string } {
  const r = insertCitation(s.text, CITE, { afterText });
  if (!r.ok) throw new Error(r.error);
  return { s: write(s, r.text, lane), label: r.label };
}

const refs = (text: string, label: string) => text.split(`[^${label}]`).length - 1 - text.split(`[^${label}]:`).length + 1;
/** A definition without a reference (or the other way round) is an orphan. */
const orphan = (text: string, label: string) => (refs(text, label) === 0) !== !text.includes(`[^${label}]:`);

const DOC = "# Requirements\n\nThe fox is quick.\n\n## Next\n\nMore text.\n";

describe("1. an agent's citation next to an outside change", () => {
  it("is a change of its own when it follows a sentence written outside AMark", () => {
    let s = write(start(DOC), DOC.replace("is quick.", "is quick. It runs fast."), "incoming");
    const c = cite(s, "It runs fast.");
    s = c.s;
    const cs = changesOf(s);
    const outside = by(cs, "incoming");
    expect(outside.map((x) => x.newText)).toEqual([" It runs fast."]);
    const agent = by(cs, "agent");
    expect(agent.map((x) => x.newText.trim().slice(0, 2 + c.label.length + 1))).toContain(`[^${c.label}]`);
    expect(agent.every((x) => x.agentEdits?.includes("e1"))).toBe(true);
    expect(cs.some((x) => x.origin === "mixed")).toBe(false);

    // Rejecting the outside sentence keeps the agent's reference and its definition together.
    const afterReject = reject(s, outside[0]!);
    expect(afterReject.text).not.toContain("It runs fast.");
    expect(refs(afterReject.text, c.label)).toBe(1);
    expect(orphan(afterReject.text, c.label)).toBe(false);
    const left = changesOf(afterReject);
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((x) => x.origin === "agent")).toBe(true);

    // Accepting the outside sentence accepts only it: the reference is still waiting.
    const afterAccept = accept(s, outside[0]!);
    expect(afterAccept.baseline).toContain("It runs fast.");
    expect(afterAccept.baseline).not.toContain(`[^${c.label}]`);
    expect(changesOf(afterAccept).every((x) => x.origin === "agent")).toBe(true);
  });

  it("is a change of its own next to an outside replacement, and rejecting either leaves the other", () => {
    let s = write(start(DOC), DOC.replace("is quick", "is very quick"), "incoming");
    const c = cite(s, "very quick");
    s = c.s;
    const cs = changesOf(s);
    const outside = by(cs, "incoming");
    expect(outside).toHaveLength(1);
    expect(outside[0]!.newText).not.toContain("[^");
    const ref = by(cs, "agent").find((x) => x.newText === `[^${c.label}]`);
    expect(ref?.kind).toBe("insert");

    const noOutside = reject(s, outside[0]!);
    expect(noOutside.text).toContain(`The fox is quick[^${c.label}].`);
    expect(orphan(noOutside.text, c.label)).toBe(false);

    const noRef = reject(s, ref!);
    expect(noRef.text).toContain("The fox is very quick.");
    // The reference's own change is gone; the outside one is still there and still outside AMark.
    expect(by(changesOf(noRef), "incoming").map((x) => x.newText)).toEqual(outside.map((x) => x.newText));
  });

  it("keeps an outside write next to a pending agent citation apart (the other order)", () => {
    let s = start(DOC);
    const c = cite(s, "The fox is quick.");
    s = c.s;
    s = write(s, s.text.replace(`[^${c.label}]`, `[^${c.label}] It runs fast.`), "incoming");
    const cs = changesOf(s);
    expect(by(cs, "incoming").map((x) => x.newText)).toEqual([" It runs fast."]);
    expect(by(cs, "agent").some((x) => x.newText === `[^${c.label}]`)).toBe(true);
    const noOutside = reject(s, by(cs, "incoming")[0]!);
    expect(refs(noOutside.text, c.label)).toBe(1);
    expect(orphan(noOutside.text, c.label)).toBe(false);
  });

  it("keeps an outside replacement right before a pending agent reference apart", () => {
    let s = start(DOC);
    const c = cite(s, "is quick");
    s = c.s;
    s = write(s, s.text.replace(`quick[^${c.label}]`, `swift[^${c.label}]`), "incoming");
    const cs = changesOf(s);
    expect(by(cs, "incoming").map((x) => [x.oldText, x.newText])).toEqual([["quick", "swift"]]);
    const ref = by(cs, "agent").find((x) => x.newText === `[^${c.label}]`);
    expect(ref?.oldText).toBe("");
    const noRef = reject(s, ref!);
    expect(noRef.text).toContain("The fox is swift.");
  });

  it("keeps your typing next to the agent's reference apart", () => {
    let s = start(DOC);
    const c = cite(s, "The fox is quick.");
    s = c.s;
    s = write(s, s.text.replace(`[^${c.label}]`, `[^${c.label}] Mine.`), "app");
    const cs = changesOf(s);
    expect(by(cs, "in-app").map((x) => x.newText)).toEqual([" Mine."]);
    expect(by(cs, "agent").some((x) => x.newText === `[^${c.label}]`)).toBe(true);
  });

  it("keeps an outside deletion where the agent inserts apart", () => {
    let s = write(start(DOC), DOC.replace(" is quick", ""), "incoming");
    s = write(s, s.text.replace("The fox.", "The fox[^n]."), "a:e1");
    const cs = changesOf(s);
    expect(by(cs, "incoming").map((x) => [x.kind, x.oldText])).toEqual([["delete", " is quick"]]);
    const ref = by(cs, "agent").find((x) => x.newText === "[^n]");
    expect(ref?.kind).toBe("insert");
    expect(reject(s, ref!).text).toContain("The fox.");
    expect(reject(s, by(cs, "incoming")[0]!).text).toContain("The fox is quick[^n].");
  });
});

describe("3. agent edits in neighbouring list items", () => {
  const LIST = "# Requirements\n\n- Alpha must load in time.\n- Beta keeps every draft.\n- Gamma.\n";

  it("stay two changes, each with its own reason, without raw list syntax", () => {
    let s = start(LIST);
    s = write(s, s.text.replace("Alpha must load in time.", "Pages open within two seconds."), "a:e1");
    s = write(s, s.text.replace("Beta keeps every draft.", "Nothing written is ever lost."), "a:e2");
    const cs = changesOf(s);
    expect(cs).toHaveLength(2);
    expect(cs.map((c) => c.agentEdits)).toEqual([["e1"], ["e2"]]);
    for (const c of cs) {
      expect(c.oldText).not.toMatch(/^- |\n/);
      expect(deletedPreview(c.oldText, true)).not.toContain("⏎");
      expect(deletedPreview(c.oldText, true)).not.toMatch(/(^|⏎ )- /);
    }
  });

  it("shows a removal across an item boundary without the bullet", () => {
    const removed = " must load in time.\n- Beta";
    expect(deletedPreview(removed)).not.toMatch(/- Beta/);
    expect(deletedPreview(removed)).toContain("Beta");
    expect(changeParts({ oldText: removed, newText: "" }).del).not.toMatch(/- Beta/);
    expect(deletedPreview("- Beta keeps every draft.\n")).toBe("Beta keeps every draft.");
    expect(deletedPreview("1. Beta.\n## Next\n")).toBe("Beta. ⏎ Next");
  });
});
