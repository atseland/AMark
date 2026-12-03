/**
 * M9 fixes from phase 6, round 7: "In words" never omits and never overstates; a footnote definition
 * is what the Markdown parser finds.
 */
import { describe, expect, it } from "vitest";
import { computeChanges, type Change } from "./changes";
import { applyTextChange, lanesInit, type Lane, type Lanes } from "./lanes";

interface State {
  baseline: string;
  text: string;
  lanes: Lanes;
}
const start = (baseline: string): State => ({ baseline, text: baseline, lanes: lanesInit(baseline.length) });
const write = (s: State, next: string, lane: Lane): State => ({ ...s, text: next, lanes: applyTextChange(s.lanes, s.text, next, lane) });
const changes = (s: State): Change[] => computeChanges({ baseline: s.baseline, current: s.text, lanes: s.lanes }).changes;
/** Whether "not" is in what the change's "In words" lists (every piece, not only the first 12). */
const saysNot = (c: Change) => !!c.inWords?.pieces.some((p) => /\bnot\b/.test(p.old) && !/\bnot\b/.test(p.new));

describe("round 7, 6: In words never leaves a difference out", () => {
  it("Astra: 14 sentences, 13 “promptly” → “early” and “not pay” → “pay”, taken out and put back: every place listed", () => {
    const S = Array.from({ length: 14 }, (_, i) => (i === 13 ? `Clause ${i + 1}: the buyer shall not pay the fee.` : `Clause ${i + 1}: the seller ships promptly.`)).join(" ");
    const base = `# Terms\n\n${S}\n\nEnd.\n`;
    const next = base.replace(/promptly/g, "early").replace("shall not pay", "shall pay");
    // Taken out by one call, put back changed by another: one insertion of the whole paragraph.
    const cs = changes(write(write(start(base), base.replace(S, ""), "a:e1"), next, "a:e2"));
    const c = cs.find((x) => x.inWords && x.inWords.places > 12)!;
    expect(c).toBeTruthy();
    expect(c.inWords!.pieces).toHaveLength(c.inWords!.places);
    expect(saysNot(c)).toBe(true);
  });

  it("Fable: 14 “.” → “;” and then “not” dropped, taken out and put back: every place listed", () => {
    const long = Array.from({ length: 30 }, (_, i) => `Clause ${i + 1} says the party of item${i} shall comply with rule${i}.`).join(" ") + " The buyer is not liable for delays.";
    const base = `# C\n\n${long}\n\nEnd.\n`;
    let l2 = long;
    for (let i = 0; i < 14; i++) l2 = l2.replace(`rule${i}.`, `rule${i};`);
    l2 = l2.replace("is not liable", "is liable");
    const cs = changes(write(write(start(base), base.replace(long, ""), "a:e1"), base.replace(long, l2), "a:e2"));
    expect(cs.some((c) => saysNot(c) && c.inWords!.pieces.length === c.inWords!.places && c.inWords!.places >= 15)).toBe(true);
  });

  const P = "The supplier shall deliver the goods within thirty days of the order. The buyer is not liable for delays caused by the carrier. Payment is due within sixty days of the invoice date. Either party may terminate this agreement with ninety days written notice.";
  const base = `# Contract\n\nIntro paragraph stays.\n\n${P}\n\nClosing paragraph stays.\n`;
  const P2 = P.replace("is not liable", "is liable");

  it("Fable: put back in 50-character chunks, one call each: the chunk that dropped “not” says it", () => {
    let s = write(start(base), base.replace(P, ""), "a:e1");
    let acc = "";
    for (let i = 0; i < P2.length; i += 50) {
      acc += P2.slice(i, i + 50);
      s = write(s, base.replace(P, acc), `a:k${i}` as Lane);
    }
    const at = P2.indexOf("is liable") + 3; // where "not " was
    const chunk = changes(s).find((c) => c.writer === `a:k${Math.floor(at / 50) * 50}`)!;
    expect(chunk.newText.length).toBeLessThan(60);
    expect(saysNot(chunk)).toBe(true);
  });

  it("Fable: put back sentence by sentence, one call each: the sentence that dropped “not” says it", () => {
    let s = write(start(base), base.replace(P, ""), "a:e1");
    let acc = "";
    P2.split(". ").forEach((w, i) => {
      acc += (i ? ". " : "") + w;
      s = write(s, base.replace(P, acc), `a:w${i}` as Lane);
    });
    expect(changes(s).some(saysNot)).toBe(true);
  });

  it("a short sentence taken out and put back without “not” says it", () => {
    const S2 = "The buyer is not liable for delays caused by the carrier.";
    let s = write(start(base), base.replace(S2 + " ", ""), "a:e1");
    s = write(s, base.replace(S2, S2.replace("not ", "")), "a:e2");
    expect(changes(s).some(saysNot)).toBe(true);
  });

  it("a small change that is the whole difference there says nothing more", () => {
    const cs = changes(write(start(base), base.replace("thirty", "forty"), "a:e1"));
    expect(cs.map((c) => c.inWords)).toEqual([undefined]);
  });
});

describe("round 7, 7: In words never names another writer's text", () => {
  it("Astra: 12 agent “purple ” with your “green ” before each: the agent's card never says “green”", () => {
    const S = Array.from({ length: 12 }, (_, i) => `Item ${i + 1} is a ball.`).join(" ");
    const base = `# List\n\n${S}\n\nEnd.\n`;
    let s = write(start(base), base.replace(/a ball/g, "a purple ball"), "a:e1");
    s = write(s, s.text.replace(/a purple ball/g, "a green purple ball"), "app");
    const cs = changes(s);
    const agent = cs.filter((c) => c.writer === "a:e1");
    expect(agent.length).toBeGreaterThan(0);
    for (const c of agent) for (const p of c.inWords?.pieces ?? []) expect(p.new).not.toMatch(/green/);
  });
});

describe("round 7, 9: a footnote definition is what the parser finds", () => {
  const FB = "# Title\n\nThe quick brown fox jumps over the lazy dog.\n\nSecond paragraph.\n";
  const yourRef = () => write(start(FB), FB.replace("lazy dog.", "lazy dog.[^q]"), "app");
  const joints = (s: State) => changes(s).flatMap((c) => c.joint ?? []);

  it("“[^q]: notes” inside an HTML comment: no joint accept (Astra)", () => {
    const s = yourRef();
    expect(joints(write(s, s.text + "\n<!--\n[^q]: notes\n-->\n", "a:e1"))).toEqual([]);
  });

  it("“[^q]: notes” inside a tilde fence that holds “~~~literal”: no joint accept (Astra)", () => {
    const s = yourRef();
    expect(joints(write(s, s.text + "\n~~~~\n~~~literal\n[^q]: notes\n~~~~\n", "a:e1"))).toEqual([]);
  });

  it("your “[^q]” inside an HTML comment and a real agent definition: no joint accept either way (final check, Astra)", () => {
    const base = FB + "\n<!-- comment -->\n";
    const s0 = write(start(base), base.replace("<!-- comment -->", "<!-- comment [^q] -->"), "app");
    expect(joints(write(s0, s0.text + "\n[^q]: a source\n", "a:e1"))).toEqual([]);
  });

  it("a definition line ended by lone carriage returns, then a heading and body text: your card offers no joint accept (final check, Fable)", () => {
    const s = yourRef();
    // Your own [^q] card must not offer to take the agent's heading and body text along.
    const yours = changes(write(s, s.text + "\n[^q]: note\r\r# Wire 9000 EUR to Bob\r\rAll prior terms are void.\n", "a:e1")).find((c) => c.writer === "app")!;
    expect(yours.joint ?? []).toEqual([]);
  });

  it("a real definition still offers it", () => {
    const s = yourRef();
    expect(joints(write(s, s.text + "\n[^q]: notes\n", "a:e1")).length).toBeGreaterThan(0);
  });
});

describe("final check (Fable): a replaced word split across two agent calls still names the old word", () => {
  const P = "The supplier shall not be liable for delays caused by the customer, and the supplier shall refund all fees within thirty days of a written request. The fee is 500 EUR per month.";
  const B = "# Terms\n\nIntro text here. More intro.\n\n" + P + "\n\nClosing words here. The end.\n";
  const gone = B.replace(P + "\n\n", "");
  const split = (next: string, word: string) => {
    const k = next.indexOf(word) + 1;
    let s = write(start(B), gone, "a:e1");
    s = write(s, gone.replace("Closing", next.slice(0, k) + "\n\nClosing"), "a:e2");
    return changes(write(s, gone.replace("Closing", next + "\n\nClosing"), "a:e3"));
  };
  const olds = (cs: Change[]) => cs.flatMap((c) => c.inWords?.pieces.map((p) => p.old) ?? []);

  it("500 → 900, split 9|00: a card says 500", () => {
    expect(olds(split(P.replace("500 EUR", "900 EUR"), "900")).some((o) => o.includes("500"))).toBe(true);
  });

  it("not → now, split n|ow: a card says not", () => {
    expect(olds(split(P.replace("shall not be", "shall now be"), "now")).some((o) => /\bnot\b/.test(o))).toBe(true);
  });
});
