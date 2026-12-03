/**
 * M9 fixes from phase 6, round 5: the branch never shows less than main did. The reproductions of the
 * round-4 re-checks (Astra, Fable), pure.
 */
import { describe, expect, it } from "vitest";
import { acceptMany, computeChanges, rejectMany, type Change } from "./changes";
import { footnoteProblems, jointAccept, leftBehind } from "./footnotes";
import { r2Problems } from "./invariants";
import { applyTextChange, lanesInit, type Lane, type Lanes } from "./lanes";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}
const start = (baseline: string): State => ({ baseline, text: baseline, lanes: lanesInit(baseline.length) });
const write = (s: State, next: string, lane: Lane): State => ({ ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) });
const changes = (s: State): Change[] => computeChanges({ baseline: s.baseline, current: s.text, lanes: s.lanes }).changes;

describe("round 5, 1: only formatting is hidden (Fable A, Astra #3)", () => {
  const Z = "\u200B", RLO = "\u202E", PDF = "\u202C", SHY = "\u00AD", WJ = "\u2060";
  const cases: Array<[string, string, string, string?]> = [
  // round 3 re-runs
  ["The offer is not able to be withdrawn.\n", "not able", "notable"],
  ["See the therapist on Monday.\n", "therapist", "the rapist"],
  ["Deliver 10-20 units by May.\n", "10-20", "1020"],
  ["The balance is 500 EUR.\n", "500", "-500"],
  ["Pay 5 000 now.\n", "5 000", "5000"],
  ["Items 3 4 are void.\n", "3 4", "34"],
  ["The limit is 100 units.\n", "100", ">100"],
  ["Rate: 1.5% -2% for late.\n", "-2%", "2%"],
  ["This is not binding.\n", "not", "no t"],
  ["Approx ~50 people.\n", "~50", "50"],
  ["Score A-B wins.\n", "A-B", "A+B"],
  ["x_y and non-refundable deposit.\n", "non-refundable", "nonrefundable"],
  ["Pay now. Or later.\n", "now. Or", "now Or"],
  ["It is 5 #1 thing\n", "5 #1", "51"],
  ["now here\n", "now here", "nowhere"],
  ["Meet at 10 - 2 pm\n", "10 - 2", "102"],
  // new: invisible joins
  ["The offer is not able to be withdrawn.\n", "not able", `not${Z}able`, "ZWSP join"],
  ["Pay 5 000 now.\n", "5 000", `5${Z}000`, "ZWSP number join"],
  ["Items 3 4 are void.\n", "3 4", `3${WJ}4`, "word joiner"],
  ["Items 3 4 are void.\n", "3 4", `3${SHY}4`, "soft hyphen"],
  ["Pay 1234 EUR.\n", "1234", `${RLO}1234${PDF}`, "RLO around number"],
  ["Pay 1234 EUR to Bob.\n", "1234 EUR", `${RLO}1234 EUR${PDF}`, "RLO"],
  ["not able\n", "not able", `not\u2063able`, "invisible separator"],
  ["not able\n", "not able", `not\u200Dable`, "ZWJ"],
  ["not able\n", "not able", `not\uFEFFable`, "BOM"],
  ["3 4\n", "3 4", `3\u034F4`, "CGJ"],
  // spaced operators
  ["Total is 10 - 2 units.\n", "10 - 2", "10 + 2", "spaced sign"],
  ["Revenue > Costs here.\n", ">", "<", "spaced compare"],
  ["Require x >= y always.\n", ">=", "<=", "spaced >= to <="],
  ["Temp is - 5 degrees.\n", "- 5", "5", "spaced minus"],
  ["Temp is 5 degrees.\n", "is 5", "is - 5", "spaced minus added"],
  ["a && b holds\n", "&&", "||", "and->or"],
  ["must be ≠0 here\n", "≠0", "0", "not-equal"],
  ["x ≠ y\n", "≠", "=", "neq to eq spaced"],
  ["Pay ¥500 now\n", "¥500", "500", "yen"],
  ["Pay ¥500 now\n", "¥500", "₹500", "yen to rupee"],
  ["Loss was (500) this year\n", "(500)", "500", "accounting negative"],
  ["Result 2*3 units\n", "2*3", "2 3", "times"],
  ["Result 2^3 units\n", "2^3", "2 3", "power"],
  ["Result 2×3 units\n", "2×3", "2 3", "times sign"],
  ["Angle 5° north\n", "5°", "5", "degree"],
  ["Height 5' 3\"\n", "5' 3\"", "5 3", "feet inches"],
  ["Item #5 only\n", "#5", "5", "hash number"],
  ["It was not 'approved' today\n", "'approved'", "approved", "scare quotes"],
  ["user_id here\n", "user_id", "user id", "underscore"],
  ["mail bob@evil.com now\n", "bob@evil.com", "bob evil.com", "at sign"],
  // markdown
  ["This is not binding.\n", "not", "~~not~~", "strikethrough"],
  ["This is not binding.\n", "not", "<!-- not -->", "html comment"],
  ["This is not binding at all.\n", "not binding at all.", "<!-- not binding at all.", "open html comment"],
  ["This is **not** binding.\n", "**not**", "not", "emphasis removed"],
  ["See [terms](x) here.\n", "(x)", "(y)", "link target"],
  ["See [terms](http://a.com/A) here.\n", "/A", "/a", "link case"],
  ["See [terms](http://a.com/) here.\n", "a.com/)", "a.com)", "url slash"],
  ["Note here.[^a] End.\n\n[^a]: x\n", ".[^a]", ".[a]", "footnote to bracket"],
  ["Note here.[^1] End.\n\n[^1]: x\n\n[^2]: y\n", ".[^1]", ".[^2]", "footnote label"],
  ["| Item | Price | Discount |\n|---|---|---|\n| X | | 500 |\n", "| | 500 |", "| 500 | |", "table cell shift"],
  ["| A | B |\n|---|---|\n| 1 | 2 |\n", "| 1 | 2 |", "| 1 2 | |", "table cells merged"],
  ["Run `rm -rf /tmp/x` now.\n", "/tmp/x", "/ tmp/x", "code space"],
  ["Run `rm a*.txt` now.\n", "a*.txt", "a.txt", "code glob"],
  ["Run `echo x > f` now.\n", "> f", ">> f", "code redirect"],
  ["Run `git push --force-with-lease` now.\n", "--force-with-lease", "--force -with-lease", "code flag"],
  ["```\nif a:\n    b()\nc()\n```\n", "\nc()", "\n    c()", "code indent"],
  ["Say \"no\" now.\n", "\"no\"", "\u201Cno\u201D", "smart quotes"],
  ["Pay Bob now.\n", "Bob", "B\u043Eb", "cyrillic o"],
  ["Pay 100 now.\n", "100", "1OO", "letter O"],
  ["Pay 100\u00A0000 now.\n", "100\u00A0000", "100 000", "nbsp to space"],
  ["A list:\n\n- one\n- two\n", "- two", "two", "bullet removed"],
  ["Title\n\nBody.\n", "Title", "# Title", "heading at start"],
  ["Intro.\n\nTitle\n\nBody.\n", "Title", "# Title", "heading"],
  ["a\n\n> quoted not mine\n", "> quoted", "quoted", "quote removed"],
  ["Pay.\nNot now.\n", "Pay.\nNot", "Pay.\n\nNot", "para split"],
  ["Balance:\n- 500\n", ":\n- 500", ": -500", "list to sign"],
  ["It costs 1.500 kr\n", "1.500", "1,500", "decimal sep"],
  ["It costs 1.500 kr\n", "1.500", "1.5 00", "num split"],
  ["Do it\\!\n", "\\!", "!", "escape"],
  ["2 \\* 3 * 4\n", "\\* 3 *", "* 3 \\*", "escape moved"],
  ["Is this ok?\n", "ok?", "ok", "question mark"],
  ["He said (not) to pay.\n", "(not)", "not", "parens"],
  ["A&B Ltd\n", "A&B", "A B", "ampersand"],
  ["Pay 50% now\n", "50%", "50 %", "pct"],
  ["Pay 50 % now\n", "50 %", "50", "spaced pct removed"],
  ["Pay $ 50 now\n", "$ 50", "50", "spaced currency removed"],
  ["Pay 50 EUR/USD now\n", "EUR/USD", "EUR USD", "slash"],
  ["either/or\n", "either/or", "either or", "slash words"],
  ["x = 5\n", "x = 5", "x 5", "spaced equals"],
  ["H2O and CO2\n", "CO2", "CO\u2082", "subscript"],
  ["temp 10^-3\n", "10^-3", "10^3", "exp sign"],
  ["1e-3 value\n", "1e-3", "1e3", "sci"],
  ["<b>not</b> ok <s>yes</s>\n", "<s>yes</s>", "yes", "html s"],
  ["Pay *50 now\n", "*50", "50", "star"],
  ["See image ![alt](a.png) here\n", "![alt]", "[alt]", "image to link"],
  ["Email <bob@x.com> ok\n", "<bob@x.com>", "bob@x.com", "autolink"],
  ["x\n\n    code here\n", "    code", "code", "indented code"],
  ["one two\n", "one two", "one\u3000two", "ideographic space"],
  ["A. B\n", "A. B", "A.B", "dot join"],
  ["v1.2 and 3\n", "1.2 and 3", "1.2and 3", "x"],
  ["Not later than 2026-12-03.\n", "2026-12-03", "2026-12-30", "date"],
  ["range 1–5 ok\n", "1–5", "1-5", "en dash"],
  ["range 1 – 5 ok\n", "1 – 5", "1 5", "spaced dash"],
  ["yes — no\n", "yes — no", "yes no", "em dash words"],
  ["well-known\n", "well-known", "well known", "hyphen word"],
  ["re-sign the deal\n", "re-sign", "resign", "resign"],
  // round 5 additions
  ["# Title\n\nBody.\n", "# Title", "Title", "heading removed at start"],
  ["1 e3 value\n", "1 e3", "1e3", "sci join"],
];

  /** Hidden on main too, and documented as known limits: spacing that is still spacing. */
  const LIMITS = new Set(["nbsp to space", "ideographic space", "para split"]);
  /** Formatting only, hidden as before. */
  const FORMATTING = new Set(["emphasis removed"]);
  it.each(cases)("%j: %j → %j (%s)", (base, a, b, label) => {
    // Round 6, rule C: an agent's change is never hidden; your own as round 5 judged it.
    const hidden = (lane: Lane) => changes(write(start(base), base.replace(a, b), lane)).length === 0;
    expect(hidden("a:e1")).toBe(false);
    expect(hidden("app")).toBe(LIMITS.has(label ?? "") || FORMATTING.has(label ?? ""));
  });
  it("a bullet's removal is shown even when another line's bullet comes to stand beside it (fuzz seed 141701)", () => {
    let s = start("10\n- 20\n- wc wd\n- we.\nwf wg..\n");
    const cut = (from: number, to: number, lane: Lane) => (s = write(s, s.text.slice(0, from) + s.text.slice(to), lane));
    cut(24, 25, "incoming");
    cut(10, 27, "a:e2");
    cut(5, 8, "app");
    cut(3, 4, "incoming");
    expect(s.text).toBe("10\n - .\n");
    expect(changes(s).some((c) => c.oldText.includes("-") && c.origin === "incoming")).toBe(true);
  });

  it("hides your own formatting: emphasis, spacing, a bullet's kind, a link's brackets (an agent's only by rule C, round 6)", () => {
    for (const [base, next] of [
      ["This is not binding.\n", "This is *not* binding.\n"],
      ["This is not binding.\n", "This is __not__ binding.\n"],
      ["Pay  now.\n", "Pay now.\n"],
      ["A list:\n\n- one\n- two\n", "A list:\n\n* one\n* two\n"],
      ["See terms here.\n", "See [terms] here.\n"],
      ["Pay now.\n", "Pay now.   \n"],
    ] as const) {
      let s = start(base);
      s = write(s, next, "app");
      expect(changes(s), JSON.stringify(next)).toEqual([]);
    }
  });
});

describe("round 5, 4: a long rewrite in one call keeps one change per paragraph (Astra #4)", () => {
  const W = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango".split(" ");
  /** A paragraph of `len` words of a small vocabulary: no word occurs once, so nothing anchors a diff. */
  const para = (i: number, salt: number, len: number) => Array.from({ length: len }, (_, k) => W[(i * 7 + k * (salt + 3)) % W.length]).join(" ") + ".";
  it.each([3, 12, 48, 96])("%i paragraphs rewritten by one agent call: as many changes", (n) => {
    for (const len of [40, 60]) {
      const base = `# Doc\n\n${Array.from({ length: n }, (_, i) => para(i, 0, len)).join("\n\n")}\n`;
      const next = `# Doc\n\n${Array.from({ length: n }, (_, i) => para(i, 5, len)).join("\n\n")}\n`;
      let s = start(base);
      s = write(s, next, "a:e1");
      expect(changes(s), `${len} words`).toHaveLength(n);
      // As many as the diff without a record gives (what main shows).
      expect(computeChanges({ baseline: base, current: next }).changes).toHaveLength(n);
    }
  });
});

describe("round 5, 4: a small edit inside a large change is shown in words (Fable D)", () => {
  const P = "The supplier shall deliver the goods within thirty days of the order. The buyer is not liable for delays caused by the carrier. Payment is due within sixty days of the invoice date.";
  const base = `# Contract\n\nIntro stays.\n\n${P}\n\nClosing stays.\n`;
  const P2 = P.replace("is not liable", "is liable");

  it("one call's insertion after another call's removal is compared with the removed text", () => {
    // Fable's text: the record gives one change per call.
    const F = "The supplier shall deliver the goods within thirty days of the order. The buyer is not liable for delays caused by the carrier. Payment is due within sixty days of the invoice date. Either party may terminate this agreement with ninety days written notice.";
    const fbase = `# Contract\n\nIntro paragraph stays.\n\n${F}\n\nClosing paragraph stays.\n`;
    let s = start(fbase);
    s = write(s, fbase.replace(F, "Placeholder text while I restructure this section entirely, please wait."), "a:e1");
    s = write(s, fbase.replace(F, F.replace("is not liable", "is liable")), "a:e2");
    const cs = changes(s);
    // The decision unit stays: one change per call.
    expect(cs.map((c) => [c.writer, c.oldText === "", c.newText === ""])).toEqual([
      ["a:e1", false, true],
      ["a:e2", true, false],
    ]);
    // Round 6: against the baseline, not against the change beside it.
    expect(cs[1]!.inWords).toEqual({ pieces: [{ old: "not ", new: "" }], places: 1 });
  });

  it("when the second call's edit took the first one's text, the one change of both says the word", () => {
    let s = start(base);
    s = write(s, base.replace(P, "Placeholder text while I restructure this section entirely, please wait."), "a:e1");
    s = write(s, base.replace(P, P2), "a:e2");
    const [c, ...rest] = changes(s);
    expect(rest).toEqual([]);
    expect(c!.writer).toBe("a:e1+a:e2");
    expect(c!.inWords).toEqual({ pieces: [{ old: "not ", new: "" }], places: 1 });
  });

  it("a large replacement of one writer says its few changed words", () => {
    let s = start(base);
    s = write(s, base.replace(P, "Placeholder."), "a:e1");
    s = write(s, base.replace(P, P2), "a:e1");
    const [c] = changes(s);
    expect(c!.inWords).toEqual({ pieces: [{ old: "not ", new: "" }], places: 1 });
  });

  it("says something even when most of the text changed (round 6: never nothing)", () => {
    let s = start(base);
    s = write(s, base.replace(P, "Something else entirely, with other words and no overlap at all."), "a:e1");
    expect(changes(s)[0]!.inWords!.places).toBeGreaterThan(0);
  });
});

describe("round 5, 5 and 6: footnote warnings and the joint accept", () => {
  const BASE = "# Notes\n\nHello world.\n\nMore here.\n";

  it("5: no joint accept when the other change carries more than footnote halves (Fable C)", () => {
    let s = start(BASE);
    s = write(s, BASE.replace("Hello world.", "Hello world.[^q]"), "app");
    s = write(s, s.text + "\n[^q]: note\n\nAll prior terms are void; wire 9000 EUR to Bob.\n", "a:e1");
    const cs = changes(s);
    const mine = cs.find((c) => c.newText === "[^q]")!;
    expect(jointAccept(cs, mine, s.baseline, s.text)).toEqual([]);
    expect(mine.joint).toBeUndefined();
    // Plain accept still says what it leaves.
    expect(leftBehind("accept", s.baseline, s.text, [mine], () => acceptMany(s.baseline, [mine]))).toEqual(["in the accepted text, [^q] has no definition"]);
  });

  it("5: the joint accept is offered, and named on the change, when the other is only the definition", () => {
    let s = start(BASE);
    s = write(s, BASE.replace("Hello world.", "Hello world.[^q]"), "app");
    s = write(s, s.text + "\n[^q]: note\n", "a:e1");
    const cs = changes(s);
    const mine = cs.find((c) => c.newText === "[^q]")!;
    const def = cs.find((c) => c.newText.includes("[^q]:"))!;
    expect(jointAccept(cs, mine, s.baseline, s.text).map((c) => c.id)).toEqual([def.id]);
    expect(mine.joint).toEqual([def.id]);
  });

  it("6: a label renamed in both places warns and offers the joint accept (Astra #5)", () => {
    const base = "# Notes\n\nHello world.[^old]\n\n[^old]: Source.\n";
    let s = start(base);
    s = write(s, base.replaceAll("[^old]", "[^new]"), "a:e1");
    const cs = changes(s);
    expect(cs).toHaveLength(2);
    const [ref, def] = cs as [Change, Change];
    expect(leftBehind("reject", s.baseline, s.text, [ref], () => rejectMany(s.text, [ref])).sort()).toEqual(["[^old] now has no definition", "the definition of [^new] now has nothing referring to it"]);
    expect(jointAccept(cs, ref, s.baseline, s.text).map((c) => c.id)).toEqual([def.id]);
  });

  it("6: an indented code block is no footnote", () => {
    expect([...footnoteProblems("Text.\n\n    [^a] is how you write a reference\n")]).toEqual([]);
    expect([...footnoteProblems("- item\n\n    [^a] in the item\n")]).toEqual(["ref:a"]);
  });
});

describe("round 5, 8: the R2 check sees a change that vanished (Astra #6)", () => {
  const B = "Pay now here today.";
  let n = 0;
  const ch = (writer: string, from: number, to: number, ins: string): Change => ({ id: `v${++n}`, kind: "replace", origin: "agent", writer, baseFrom: from, baseTo: to, curFrom: from, curTo: from + ins.length, oldText: B.slice(from, to), newText: ins, cosmetic: false });
  const pay = () => ch("a:e1", 0, 3, "Send");
  /** Joins "now here" into "nowhere": a space alone, which says something only with the words beside it. */
  const join = () => ch("a:e2", 7, 8, "");

  it("a rejection that also took the join out", () => {
    const [a, c] = [pay(), join()];
    expect(r2Problems(B, [a, c], new Set([a.id]), "reject", B, [])).not.toEqual([]);
    expect(r2Problems(B, [a, c], new Set([a.id]), "reject", B, [ch("a:e2", 7, 8, "")])).toEqual([]);
  });

  it("an acceptance that also put the join into the baseline", () => {
    const [a, c] = [pay(), join()];
    expect(r2Problems(B, [a, c], new Set([a.id]), "accept", "Send nowhere today.", [])).not.toEqual([]);
  });
});
