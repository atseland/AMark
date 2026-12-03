// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeSourcesMock, QUOTE, SRC, SRC2 } from "./testMock";

const h = vi.hoisted(() => ({ mock: null as unknown }));
vi.mock("./ipc", async () => {
  const { makeSourcesMock: make } = await import("./testMock");
  const mock = make();
  h.mock = mock;
  return mock.module;
});
vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: {} }));

const { ensureStatuses, invalidateSources, recheckSources, recheckText, resetSources, statusOf, useSources } = await import("./status");
const mock = h.mock as ReturnType<typeof makeSourcesMock>;
const status = (source_id: string, quote: string) => statusOf(useSources.getState(), { source_id, quote });

beforeEach(() => {
  mock.reset();
  resetSources();
  mock.add(SRC, `Intro. ${QUOTE} More text.`);
});

describe("the footnote's title against the captured page's own (review L3)", () => {
  it("takes only a differently punctuated or cased title as the same, anything else as different", async () => {
    const { titleDiffers, capturedName, citedAs } = await import("./status");
    // Round 2, 6: a shortened title is still the footnote's own wording.
    expect(titleDiffers("Tidal power", "Tidal power - Wikipedia")).toBe(true);
    expect(titleDiffers("Release notes — v1.0", "release notes: V1.0")).toBe(false);
    expect(titleDiffers("Reuters: markets today", "Totally Legit Mirror")).toBe(true);
    expect(titleDiffers("a", "Totally Legit Mirror")).toBe(true);
    // A footnote without a title claims nothing.
    expect(titleDiffers("", "Page")).toBe(false);
    // Beside the mark: the capture's title, else its address; the footnote's title only apart.
    expect(capturedName({ title: " ", final_url: "https://a.test/x", url: "https://a.test" })).toBe("https://a.test/x");
    expect(capturedName(null)).toBeNull();
    expect(citedAs("Page", "https://a.test/x")).toBe("Page");
    expect(citedAs("Page", null)).toBeNull();
    expect(citedAs("page!", "Page")).toBeNull();
  });
});

describe("citation status", () => {
  it("verified, missing (also too short) and unknown", async () => {
    expect(status(SRC, QUOTE).status).toBe("pending");
    await ensureStatuses([
      { source_id: SRC, quote: QUOTE },
      { source_id: SRC, quote: "This was never on the page." },
      { source_id: SRC, quote: "More" },
      { source_id: SRC2, quote: QUOTE },
    ]);
    expect(status(SRC, QUOTE).status).toBe("verified");
    expect(status(SRC, "This was never on the page.").status).toBe("missing");
    expect(status(SRC, "More").status).toBe("missing");
    expect(status(SRC2, QUOTE).status).toBe("unknown");
  });

  it("caches: asking again checks nothing, a changed quote checks once", async () => {
    await ensureStatuses([{ source_id: SRC, quote: QUOTE }]);
    await ensureStatuses([{ source_id: SRC, quote: QUOTE }, { source_id: SRC, quote: QUOTE }]);
    expect(mock.calls.check).toHaveLength(1);
  });

  it("a re-check makes it changed or gone, and asks the new capture about each quote", async () => {
    mock.add(SRC2, "Intro. More text, rewritten.");
    const quotes = [{ source_id: SRC, quote: QUOTE }, { source_id: SRC, quote: "More text" + " rewritten no" }];
    await ensureStatuses(quotes);
    mock.next.set(SRC, { source_id: SRC, status: "changed_quote_ok", new_source_id: SRC2, checked_at: "t", detail: null });
    await recheckSources([{ source_id: SRC, quote: QUOTE }]);
    await ensureStatuses([{ source_id: SRC, quote: QUOTE }]);
    // The source-wide result says "ok", but this quote is not on the new capture.
    expect(status(SRC, QUOTE)).toMatchObject({ status: "changed", pageChanged: true });
    mock.add(SRC2, `Rewritten. ${QUOTE}`);
    invalidateSources([SRC2]);
    await ensureStatuses([{ source_id: SRC, quote: QUOTE }]);
    expect(status(SRC, QUOTE)).toMatchObject({ status: "verified", pageChanged: true });
    // The line under a row speaks of its own quote, not of the source's other ones.
    expect(recheckText(status(SRC, QUOTE))).toBe("page changed, this quote is still there");
    mock.next.set(SRC, { source_id: SRC, status: "gone", new_source_id: null, checked_at: "t", detail: "HTTP 404" });
    await recheckSources([{ source_id: SRC, quote: QUOTE }]);
    expect(status(SRC, QUOTE).status).toBe("gone");
    expect(recheckText(status(SRC, QUOTE))).toBe("gone (HTTP 404)");
    mock.next.set(SRC, { source_id: SRC, status: "unreachable", new_source_id: null, checked_at: "t", detail: null });
    await recheckSources([{ source_id: SRC, quote: QUOTE }]);
    expect(status(SRC, QUOTE).status).toBe("verified");
  });

  it("a deleted or not yet read re-check capture turns nothing green", async () => {
    const other = "More text.";
    mock.add(SRC, `Intro. ${QUOTE} ${other}`);
    mock.add(SRC2, "Intro. Rewritten entirely, nothing of it left.");
    const cited = { source_id: SRC, quote: QUOTE };
    await ensureStatuses([cited]);
    mock.next.set(SRC, { source_id: SRC, status: "changed_quote_ok", new_source_id: SRC2, checked_at: "t", detail: null });
    await recheckSources([{ source_id: SRC, quote: "a different quote of this page" }]);
    // Not looked up in the new capture yet: the source-wide "ok" is not about this quote.
    expect(status(SRC, QUOTE).status).toBe("pending");
    // The new capture is deleted: nothing is known about this quote.
    mock.remove(SRC2);
    await ensureStatuses([cited]);
    expect(status(SRC, QUOTE).status).toBe("unknown");
    expect(recheckText(status(SRC, QUOTE))).toBe("page changed, not known whether this quote is still there");
  });

  it("what a re-check recorded about a quote holds after its capture is deleted", async () => {
    mock.add(SRC2, "Intro. Rewritten entirely, nothing of it left.");
    const cited = { source_id: SRC, quote: QUOTE };
    await ensureStatuses([cited]);
    mock.next.set(SRC, { source_id: SRC, status: "changed_quote_missing", new_source_id: SRC2, checked_at: "t", detail: null, quotes: [{ quote: QUOTE, found: false }] });
    await recheckSources([cited]);
    mock.remove(SRC2);
    await ensureStatuses([cited]);
    expect(status(SRC, QUOTE).status).toBe("changed");
  });

  it("an unknown source is asked again after sources changed", async () => {
    await ensureStatuses([{ source_id: SRC2, quote: QUOTE }]);
    expect(status(SRC2, QUOTE).status).toBe("unknown");
    mock.add(SRC2, QUOTE);
    invalidateSources(null);
    expect(status(SRC2, QUOTE).status).toBe("pending");
    await ensureStatuses([{ source_id: SRC2, quote: QUOTE }]);
    expect(status(SRC2, QUOTE).status).toBe("verified");
  });
});
