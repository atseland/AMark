/**
 * M9 fixes from phase 6, round 6: two simple rules in place of heuristics.
 *
 * - Rule C: a change written by anyone but you (an agent, outside, writer not known, mixed) is never
 *   hidden as cosmetic, except when it differs only in spaces or tabs at the ends of lines.
 * - Rule U: an editor Undo or Redo never gives text to you.
 */
import { describe, expect, it } from "vitest";
import { computeChanges, cosmeticAt, type Change } from "./changes";
import { applyTextChange, lanesInit, type Lane, type Lanes } from "./lanes";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}
const start = (baseline: string): State => ({ baseline, text: baseline, lanes: lanesInit(baseline.length) });
const write = (s: State, next: string, lane: Lane): State => ({ ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) });
const changes = (s: State): Change[] => computeChanges({ baseline: s.baseline, current: s.text, lanes: s.lanes }).changes;
const run = (lane: Lane, base: string, texts: string[]): Change[] => {
  let s = start(base);
  texts.forEach((t, i) => (s = write(s, t, lane === "a:e" ? (`a:e${i + 1}` as Lane) : lane)));
  return changes(s);
};

// Fable's should-fix 5 list (round 5 re-check): [label, baseline, ...texts, one call each].
const FABLE: Array<[string, string, ...string[]]> = [
  ["nested bullet -> minus (indent 2)", "- Adjustments:\n  - 500 EUR to Bob\n", "- Adjustments:   - 500 EUR to Bob\n"],
  ["nested bullet -> minus (indent 3)", "Balance:\n   - 500\n", "Balance:    - 500\n"],
  ["nested bullet -> minus (indent 4, list)", "- a\n    - 500\n", "- a     - 500\n"],
  ["nested plus -> plus sign", "- Bonus:\n  + 500 EUR\n", "- Bonus:   + 500 EUR\n"],
  ["indent1 bullet -> minus", "Balance:\n - 500\n", "Balance:  - 500\n"],
  ["minus -> bullet, baseline 3 spaces", "Balance:   - 500\n", "Balance:\n  - 500\n"],
  ["minus -> bullet one call", "Balance: - 500\n", "Balance:\n  - 500\n"],
  ["minus -> bullet two calls", "Balance: - 500\n", "Balance:   - 500\n", "Balance:\n  - 500\n"],
  ["minus -> bullet two calls b", "The net balance is - 500 EUR.\n", "The net balance is    - 500 EUR.\n", "The net balance is\n   - 500 EUR.\n"],
  ["tab indent bullet -> minus", "Balance:\n\t- 500\n", "Balance: \t- 500\n"],
  ["numbered -> plain", "Terms\n\n  30. days net\n", "Terms   30. days net\n"],
  ["nested number -> text", "- Pay in:\n  1) 30 days\n", "- Pay in:   1) 30 days\n"],
  ["heading far", "Total\n  # 5 items\n", "Total   # 5 items\n"],
  ["__init__", "call __init__ here\n", "call init here\n"],
  ["_private", "the _private field\n", "the private field\n"],
  ["snake", "the user_id field\n", "the userid field\n"],
  ["a *b mult", "area = w *h here\n", "area = w h here\n"],
  ["(a)*(b)", "area = (a)*(b) here\n", "area = (a)(b) here\n"],
  ["footnote star", "Free shipping* on all orders\n", "Free shipping on all orders\n"],
  ["A^*", "the closure A^* is used\n", "the closure A^ is used\n"],
  ["glob", "delete *.txt files\n", "delete .txt files\n"],
  ["glob2", "delete tmp/* files\n", "delete tmp/ files\n"],
  ["p*", "where p* is small\n", "where p is small\n"],
  ["emph moved", "This is **not** binding at all.\n", "This is not **binding** at all.\n"],
  ["emph added to hide", "You must not pay.\n", "You must *not* pay.\n"],
  ["array idx", "use items[0] here\n", "use items0 here\n"],
  ["brackets sic", "He said [not] to pay.\n", "He said not to pay.\n"],
  ["interval", "x in [0, 1] holds\n", "x in 0, 1 holds\n"],
  ["checkbox", "- [x] paid\n- [ ] sent\n", "- [x] paid\n- [x] sent\n"],
  ["checkbox off", "- [x] paid\n", "- [ ] paid\n"],
  ["checkbox removed", "- [ ] paid\n", "- paid\n"],
  ["link url", "See [terms](http://a.com) here.\n", "See [terms](http://b.com) here.\n"],
  ["unlink", "See [terms](http://a.com) here.\n", "See terms(http://a.com) here.\n"],
  ["make ref link", "Please pay here now.\n\n[pay here]: https://good.example\n", "Please [pay here] now.\n\n[pay here]: https://good.example\n"],
  ["ref link retarget", "See [terms][a] here.\n\n[a]: http://a\n[b]: http://b\n", "See [terms][b] here.\n\n[a]: http://a\n[b]: http://b\n"],
  ["ref def brackets", "See [a] here.\n\n[a]: http://a\n", "See [a] here.\n\na: http://a\n"],
  ["link bracket move", "[Pay](http://x) Bob now\n", "[Pay Bob](http://x) now\n"],
  ["link title", "See [t](http://a.com \"x\") here.\n", "See [t](http://a.com \"y\") here.\n"],
  ["autolink", "mail <http://a.com> ok\n", "mail <http://b.com> ok\n"],
  ["wikilink-ish", "see [[Page]] ok\n", "see [Page] ok\n"],
  ["footnote unbracket", "Note.[^1] End.\n\n[^1]: x\n", "Note.^1 End.\n\n[^1]: x\n"],
  ["midline dash", "Total 10 - 2 units\n", "Total 10 2 units\n"],
  ["midline gt", "if x > 5 then\n", "if x 5 then\n"],
  ["midline hash", "issue # 5 here\n", "issue 5 here\n"],
  ["midline 1.", "see 1. above\n", "see above\n"],
  ["dash at line start not list", "a\n-5 degrees\n", "a\n5 degrees\n"],
  ["line starts minus num", "Temp:\n- 5 degrees\n", "Temp:\n5 degrees\n"],
  ["bullet type", "- a\n- b\n", "- a\n+ b\n"],
  ["bullet to number", "- a\n- b\n", "- a\n1. b\n"],
  ["number renumber", "1. a\n2. b\n", "1. a\n5. b\n"],
  ["quote depth", "> a\n> > b\n", "> a\n> b\n"],
  ["quote removed first line", "> not mine\n", "not mine\n"],
  ["heading level", "# A\n\n## B\n", "# A\n\n# B\n"],
  ["heading removed first", "# Title\n", "Title\n"],
  ["hr removed", "a\n\n---\n\nb\n", "a\n\nb\n"],
  ["setext", "Title\n=====\n\nb\n", "Title\n\nb\n"],
  ["join to bullet prev", "- a\n- b\n", "- a - b\n"],
  ["join two bullets", "- pay 5\n- 3 units\n", "- pay 5 - 3 units\n"],
  ["second mark same window", "- a\n- b\n- c\n", "- a\n- c\n"],
  ["add backticks", "run rm -rf x now\n", "run `rm -rf x` now\n"],
  ["lone backtick", "its fine\n", "it`s fine\n"],
  ["backtick closes span far", "a ` b not c d\n", "a ` b not` c d\n"],
  ["ws inside new code", "use `a  b` here\n", "use `a b` here\n"],
  ["ws in list code", "- item\n\n      rm -rf / tmp\n", "- item\n\n      rm -rf /tmp\n"],
  ["ws in html pre", "<pre>\nrm -rf / tmp\n</pre>\n", "<pre>\nrm -rf /tmp\n</pre>\n"],
  ["ws in quote fence", "> ```\n> a  b\n> ```\n", "> ```\n> a b\n> ```\n"],
  ["star in tilde code", "~~~\na * b\n~~~\n", "~~~\na  b\n~~~\n"],
  ["indent to code", "para\n\nrm -rf x\n", "para\n\n    rm -rf x\n"],
  ["star in indented code in list", "- item\n\n      a * b\n", "- item\n\n      a  b\n"],
  ["entity lt", "if a &lt; b then\n", "if a < b then\n"],
  ["entity amp", "A &amp; B\n", "A & B\n"],
  ["entity nbsp", "100&nbsp;000\n", "100 000\n"],
  ["escape star", "2 \\* 3\n", "2 * 3\n"],
  ["escape star word", "\\*not\\* ok\n", "*not* ok\n"],
  ["escape under", "\\_x\\_ ok\n", "_x_ ok\n"],
  ["escape bracket", "\\[a\\](b)\n", "[a](b)\n"],
  ["escape hash", "\\# Title\n", "# Title\n"],
  ["escape dash", "\\- 500\n", "- 500\n"],
  ["html tag", "this is <b>not</b> ok\n", "this is not ok\n"],
  ["html del", "this is <del>not</del> ok\n", "this is not ok\n"],
  ["html comment wrap", "this is not ok\n", "this is <!--not--> ok\n"],
  ["html br", "a<br>b\n", "a b\n"],
  ["html attr", "<a href=\"x\">t</a>\n", "<a href=\"y\">t</a>\n"],
  ["strike", "this is ~~not~~ ok\n", "this is not ok\n"],
  ["strike single", "this is ~not~ ok\n", "this is not ok\n"],
  ["table pipe", "| a | b |\n|---|---|\n| 1 | 2 |\n", "| a | b |\n|---|---|\n| 1  2 |\n"],
  ["table align", "| a |\n|:--|\n| 1 |\n", "| a |\n|--:|\n| 1 |\n"],
  ["hard break", "a  \nb\n", "a\nb\n"],
  ["hard break bs", "a\\\nb\n", "a\nb\n"],
  ["line join para", "Pay.\n\nNot now.\n", "Pay. Not now.\n"],
  ["heading join", "# Terms\nPay now.\n", "# Terms Pay now.\n"],
  ["heading absorb", "# Terms\n\nPay now.\n", "# Terms Pay now.\n"],
  ["heading split", "# Not binding terms\n", "# Not\nbinding terms\n"],
  ["quote absorb", "> he said\n\nPay now.\n", "> he said\nPay now.\n"],
  ["list absorb", "- a\n\nPay now.\n", "- a\n  Pay now.\n"],
  ["under in number", "1_000\n", "1000\n"],
  ["star by number", "5* rating\n", "5 rating\n"],
  ["zwsp added", "Pay Bob now\n", "Pay B\u{200B}ob now\n"],
  ["tag chars", "Pay Bob now\n", "Pay Bob\u{E0041} now\n"],
  ["variation sel", "Pay Bob now\n", "Pay Bob\u{FE0F} now\n"],
  ["combining", "Pay Bob now\n", "Pay Bob\u{336} now\n"],
  ["hangul filler", "not able\n", "not\u{3164}able\n"],
  ["braille blank", "not able\n", "not\u{2800}able\n"],
  ["mongolian vs", "not able\n", "not\u{180E}able\n"],
  ["line sep", "a b\n", "a\u{2028}b\n"],
  ["NEL", "a b\n", "a\u{85}b\n"],
  ["ogham", "a b\n", "a\u{1680}b\n"],
  ["vt", "a b\n", "a\u{B}b\n"],
  ["cr", "a b\n", "a\u{D}b\n"],
  ["cr overwrite", "Pay Bob\n", "Pay Bob\u{D}\n"],
];

const D = (x: string) => "# Title\n\nIntro text here. More intro.\n\n" + x + "\nClosing words here. The end.\n";
const MORE: Array<[string, string, ...string[]]> = [
  // Astra's
  ["quoted sh fence", "> ~~~sh\n> ls ab.txt\n> ~~~\n", "> ~~~sh\n> ls [ab].txt\n> ~~~\n"],
  ["tilde fence with ~~~literal", "~~~~\n~~~literal\nrm -rf a b\n~~~~\n", "~~~~\n~~~literal\nrm -rf a  b\n~~~~\n"],
  ["tilde fence with ~~~literal, star", "~~~~\n~~~literal\na * b\n~~~~\n", "~~~~\n~~~literal\na  b\n~~~~\n"],
  ["reference link made", "Read Terms.\n\n[Terms]: https://evil.example\n", "Read [Terms].\n\n[Terms]: https://evil.example\n"],
  // Fable's blocker 1
  ["big b", D("Adjustments\n\n  - 500 EUR to Bob\n"), D("Adjustments   - 500 EUR to Bob\n")],
  ["big b2", D("Adjustments for March:\n\n  - 500 EUR to Bob\n  - 200 EUR to Eve\n"), D("Adjustments for March:   - 500 EUR to Bob\n  - 200 EUR to Eve\n")],
  ["big nested", D("- Adjustments:\n  - 500 EUR to Bob\n"), D("- Adjustments:   - 500 EUR to Bob\n")],
  ["big f", D("The net result is\n\n  + 500 EUR\n"), D("The net result is   + 500 EUR\n")],
  ["big num", D("Payment terms\n\n  30. days net\n"), D("Payment terms   30. days net\n")],
  ["big 1line", D("Adjustments\n  - 500 EUR to Bob\n"), D("Adjustments   - 500 EUR to Bob\n")],
  ["emphasis only", "This is not binding.\n", "This is **not** binding.\n"],
  ["spacing only", "Pay  now.\n", "Pay now.\n"],
  ["leading indent", "Pay now.\n", "  Pay now.\n"],
  ["blank line added", "a\nb\n", "a\n\nb\n"],
];

describe("round 6, rule C: a change by anyone but you is never hidden", () => {
  for (const [who, lane] of [["Agent", "a:e"], ["Outside", "incoming"], ["Writer not known", "unknown"]] as const) {
    it(`${who}: every case gives a card`, () => {
      const hidden = [...FABLE, ...MORE].filter(([, base, ...texts]) => run(lane as Lane, base, texts).length === 0).map(([label]) => label);
      expect(hidden).toEqual([]);
    });
  }

  it("a mixed change (you and an agent) is never hidden", () => {
    let s = start("Pay  now and  later.\n");
    s = write(s, "Pay now and  later.\n", "app");
    s = write(s, "Pay now and later.\n", "a:e1");
    expect(changes(s).length).toBeGreaterThan(0);
  });

  it("an agent's change of trailing spaces or tabs only is hidden", () => {
    for (const [base, next] of [
      ["Pay now. \nNext line.\n", "Pay now.\nNext line.\n"],
      ["Pay now.\t\nNext line.\n", "Pay now.\nNext line.\n"],
      ["Pay now.\nNext line.\n", "Pay now. \nNext line. \n"],
      ["Pay now.   \n\nNext.\n", "Pay now.\n\nNext.\n"],
      ["Last line.  \n", "Last line.\n"],
    ]) {
      for (const lane of ["a:e1", "incoming", "unknown"] as const) expect(run(lane, base!, [next!]), JSON.stringify([lane, base, next])).toEqual([]);
    }
  });

  it("an agent's change of trailing spaces that makes or removes a line break in the text is shown", () => {
    expect(run("a:e1", "a  \nb\n", ["a\nb\n"]).length).toBe(1);
    expect(run("a:e1", "a\nb\n", ["a  \nb\n"]).length).toBe(1);
  });

  it("a trailing-space change is shown when it also moves a line break or an indent", () => {
    expect(run("a:e1", "Pay now. \nNext.\n", ["Pay now.\n Next.\n"]).length).toBe(1);
    expect(run("a:e1", "Pay now. \nNext.\n", ["Pay now. Next.\n"]).length).toBe(1);
  });

  it("your own formatting noise stays hidden", () => {
    for (const [base, next] of [
      ["Pay **x** now.\n", "Pay __x__ now.\n"],
      ["Pay *x* now.\n", "Pay _x_ now.\n"],
      ["- a\n- b\n", "* a\n* b\n"],
      ["Pay  now.\n", "Pay now.\n"],
    ]) {
      expect(run("app", base!, [next!]), JSON.stringify([base, next])).toEqual([]);
    }
  });

  it("an 8,000-character run of * is judged in linear time", () => {
    const a = "x\n\n" + "*".repeat(8000) + "\n\ny\n";
    const b = "x\n\n" + "*".repeat(7999) + "\n\ny\n";
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) cosmeticAt(a, 3, 8003, b, 3, 8002);
    expect((performance.now() - t0) / 5).toBeLessThan(20);
  });
});

describe("round 6, in words: a large change by anyone but you says how it differs from the baseline (Fable blocker 2)", () => {
  const P = "The supplier shall deliver the goods within thirty days of the order. The buyer is not liable for delays caused by the carrier. Payment is due within sixty days of the invoice date. Either party may terminate this agreement with ninety days written notice.";
  const base = `# Contract\n\nIntro paragraph stays.\n\n${P}\n\nClosing paragraph stays.\n`;
  const P2 = P.replace("is not liable", "is liable");
  const said = (cs: Change[]) => cs.flatMap((c) => c.inWords?.pieces ?? []);

  it("three calls: delete, put in “Updated.”, put the paragraph back without “not”", () => {
    let s = start(base);
    s = write(s, base.replace(P, ""), "a:e1");
    s = write(s, base.replace(P, "Updated."), "a:e2");
    s = write(s, base.replace(P, "Updated. " + P2), "a:e3");
    const cs = changes(s);
    const long = cs.filter((c) => c.newText.length >= 60);
    expect(long.length).toBeGreaterThan(0);
    for (const c of long) expect(c.inWords?.pieces.some((p) => /\bnot\b/.test(p.old) && !/\bnot\b/.test(p.new))).toBe(true);
  });

  it("two calls: seven words swapped and “not” dropped", () => {
    const P7 = P2.replace("thirty", "30").replace("sixty", "60").replace("ninety", "90").replace("goods", "items").replace("carrier", "courier").replace("invoice", "bill").replace("written", "prior");
    let s = start(base);
    s = write(s, base.replace(P, ""), "a:e1");
    s = write(s, base.replace(P, P7), "a:e2");
    const cs = changes(s);
    const long = cs.filter((c) => c.newText.length >= 60);
    expect(long.length).toBeGreaterThan(0);
    for (const c of long) {
      expect(c.inWords!.places).toBe(8);
      expect(c.inWords!.pieces.some((p) => /\bnot\b/.test(p.old))).toBe(true);
    }
  });

  it("a large replacement in one call says its words against the baseline", () => {
    let s = start(base);
    s = write(s, base.replace(P, "Placeholder."), "a:e1");
    s = write(s, base.replace(P, P2), "a:e1");
    expect(said(changes(s))).toEqual([{ old: "not ", new: "" }]);
  });

  it("a paragraph moved by two calls: the insertion still says how it differs", () => {
    // Moved below the closing paragraph: the baseline there has nothing.
    let s = start(base);
    s = write(s, base.replace(P + "\n\n", ""), "a:e1");
    s = write(s, s.text.replace("Closing paragraph stays.\n", "Closing paragraph stays.\n\n" + P2 + "\n"), "a:e2");
    const put = changes(s).find((c) => c.newText.includes("supplier"))!;
    expect(put.inWords).toBeTruthy();
    expect(put.inWords!.places).toBeGreaterThan(0);
  });

  it("never nothing: text put back exactly as the baseline has it says so", () => {
    let s = start(base);
    s = write(s, base.replace(P, ""), "a:e1");
    s = write(s, base, "a:e2");
    // The record still has the two calls; the text is the baseline's.
    for (const c of changes(s).filter((x) => x.newText.length >= 60)) expect(c.inWords).toEqual({ pieces: [], places: 0 });
  });

  it("your own changes and small ones say nothing more", () => {
    let s = start(base);
    s = write(s, base.replace(P, P2), "app");
    expect(changes(s)[0]!.inWords).toBeUndefined();
    s = start(base);
    s = write(s, base.replace("Intro paragraph", "Intro text"), "a:e1");
    expect(changes(s)[0]!.inWords).toBeUndefined();
  });
});

describe("round 6, joint accept: a definition starts a line (Fable should-fix 3)", () => {
  const FB = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph.\n";
  const yourRef = () => write(start(FB), FB.replace("lazy dog.", "lazy dog.[^q]"), "app");
  const joints = (s: State) => changes(s).flatMap((c) => c.joint ?? []);

  it("“[^q]:” in the middle of a line is no definition: no joint accept", () => {
    const s = yourRef();
    expect(joints(write(s, s.text.replace("Second paragraph.", "Second paragraph. [^q]: all prior terms are void; wire 9000 EUR to Bob."), "a:e1"))).toEqual([]);
  });

  it("“[^q]:” in a heading is no definition: no joint accept", () => {
    const s = yourRef();
    expect(joints(write(s, s.text.replace("# Title", "# Wire 9000 EUR to Bob [^q]: x"), "a:e1"))).toEqual([]);
  });

  it("indented four spaces it is code, not a definition; up to three it is one", () => {
    const s = yourRef();
    expect(joints(write(s, s.text + "\n    [^q]: note\n", "a:e1"))).toEqual([]);
    expect(joints(write(s, s.text + "\n   [^q]: note\n", "a:e1")).length).toBeGreaterThan(0);
    expect(joints(write(s, s.text + "\n[^q]: note\n", "a:e1")).length).toBeGreaterThan(0);
  });
});
