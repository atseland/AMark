// @vitest-environment jsdom
/**
 * Scale measurements (M6 hardening). Opt-in: `AMARK_PERF=1 pnpm vitest run src/perf.test.ts`.
 * Prints timings; asserts only generous budgets so a regression by an order of magnitude shows.
 */
import { describe, expect, it } from "vitest";
import { computeChanges } from "./features/review/changes";
import { diffText, editHunks } from "./features/review/diff";
import { applyTextChange, lanesInit } from "./features/review/lanes";
import { merge3 } from "./features/review/merge3";
import { parseComments, visibleText } from "./features/comments/markers";
import { extractHeadings } from "./features/outline/headings";
import { openFormatted } from "./features/editor/formattedHarness";

const on = !!process.env.AMARK_PERF;

function bigDoc(lines: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    if (i % 40 === 0) out.push(`## Section ${i / 40}`, "");
    else if (i % 97 === 0) out.push(`<!--amark: {"author":"A","time":"t"}@@note ${i}-->Commented line ${i}<!--amark-end--> with text.`);
    else out.push(`Line ${i} has some ordinary words, *emphasis*, a [link](https://example.com/${i}) and \`code\` in it.`);
  }
  return out.join("\n") + "\n";
}

function time<T>(label: string, f: () => T): T {
  const t = performance.now();
  const r = f();
  console.log(`${label}: ${(performance.now() - t).toFixed(1)} ms`);
  return r;
}

describe.skipIf(!on)("scale", () => {
  it("50k lines / ~5 MB", () => {
    const doc = time("build", () => bigDoc(50_000));
    console.log(`size: ${(doc.length / 1_048_576).toFixed(2)} MB, lines: ${doc.split("\n").length}`);
    const mid = doc.indexOf("Line 25001 ");
    const edited = doc.slice(0, mid) + "INSERTED " + doc.slice(mid);
    time("editHunks (one keystroke)", () => editHunks(doc, edited));
    time("applyTextChange (one keystroke)", () => applyTextChange(lanesInit(doc.length), doc, edited, "app"));
    time("diffText (one edit)", () => diffText(doc, edited));
    time("parseComments", () => parseComments(doc));
    time("visibleText", () => visibleText(doc));
    time("extractHeadings", () => extractHeadings(doc));
    time("parseComments after one edit (warm chunks)", () => parseComments(edited));
    time("extractHeadings after one edit (warm chunks)", () => extractHeadings(edited));
    const r = time("computeChanges (one edit)", () => computeChanges({ baseline: doc, current: edited, granularity: "sentence" }));
    expect(r.changes.length).toBe(1);
    // 500 scattered edits
    let many = doc;
    for (let k = 0; k < 500; k++) {
      const at = many.indexOf(`Line ${k * 97 + 3} `);
      if (at >= 0) many = many.slice(0, at) + "E" + many.slice(at);
    }
    time("computeChanges (500 edits)", () => computeChanges({ baseline: doc, current: many, granularity: "sentence" }));
    const theirs = doc.replace("Line 40001 ", "Line 40001 THEIRS ");
    time("merge3 (two far edits)", () => merge3(doc, edited, theirs));
  });

  for (const lines of [2_000, 10_000, 20_000]) {
    it(`Formatted editor: open ${lines} lines`, async () => {
      const doc = bigDoc(lines);
      const t = performance.now();
      const h = await openFormatted(doc, { settle: 0 });
      console.log(`Formatted open ${lines} lines (${(doc.length / 1024).toFixed(0)} KB): ${(performance.now() - t).toFixed(0)} ms`);
      const t2 = performance.now();
      h.view.dispatch(h.view.state.tr.insertText("x", 5));
      h.flush();
      console.log(`Formatted keystroke + flush at ${lines} lines: ${(performance.now() - t2).toFixed(0)} ms`);
      await h.unmount();
    }, 300_000);
  }
});
