// @vitest-environment jsdom
/** The margin lane's card slot: cards stand at their text, in its order, and never over one another. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import { AlignedCards, type LaneCard } from "./AlignedCards";
import { openItems, fromOthers } from "./items";
import { CARD_GAP, placeCards } from "./place";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const items = (...ys: number[]) => ys.map((y, i) => ({ id: `c${i}`, y, height: 50 }));

describe("placing cards", () => {
  it("puts each at its text where there is room, and pushes the others down", () => {
    expect([...placeCards(items(100, 300))]).toEqual([["c0", 100], ["c1", 300]]);
    expect([...placeCards(items(100, 110, 120))]).toEqual([["c0", 100], ["c1", 150 + CARD_GAP], ["c2", 200 + 2 * CARD_GAP]]);
    // The order is the texts', whatever order they come in.
    expect(placeCards(items(300, 100)).get("c1")).toBe(100);
  });

  it("keeps the selected card at its text and moves those above it up", () => {
    const tops = placeCards(items(100, 110, 120), "c2");
    expect(tops.get("c2")).toBe(120);
    expect(tops.get("c1")).toBe(120 - CARD_GAP - 50);
    expect(tops.get("c0")).toBe(120 - 2 * (CARD_GAP + 50));
    expect(placeCards(items(100, 400), "c1").get("c0")).toBe(100);
    expect(placeCards(items(100, 110), "gone").get("c0")).toBe(100);
  });

  it("moves the selected card up when it would hang below the lane's foot, while its text is on screen", () => {
    expect(placeCards(items(100, 380), "c1", CARD_GAP, 400).get("c1")).toBe(350);
    expect(placeCards(items(100, 200), "c1", CARD_GAP, 400).get("c1")).toBe(200);
    // Scrolled away, it goes with its text.
    expect(placeCards(items(-90, 900), "c1", CARD_GAP, 400).get("c1")).toBe(900);
  });
});

describe("the lane's card slot", () => {
  it("draws the cards in the order of their texts, measured against its own top", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const el = document.body.appendChild(document.createElement("div"));
    const root = createRoot(el);
    const card = (id: string, y: number | null): LaneCard => ({ id, anchor: () => y, node: <button type="button">{id}</button> });
    await act(async () => root.render(<AlignedCards host={host} cards={[card("late", 500), card("early", 40), card("unknown", null)]} testId="slot" />));
    const drawn = [...el.querySelectorAll<HTMLElement>("[data-lane-card]")];
    expect(drawn.map((d) => d.dataset.laneCard)).toEqual(["unknown", "early", "late"]);
    // (jsdom gives a card no height: each stands exactly at its text.)
    expect(drawn.map((d) => d.style.top)).toEqual(["0px", "40px", "500px"]);
    await act(async () => root.unmount());
  });
});

describe("what the margin counts", () => {
  it("adds changes, comments and proposals; only others' changes open it by themselves", () => {
    const review = { changes: [{ origin: "in-app" }, { origin: "in-app" }] } as never;
    expect(openItems(review, 3, 1)).toEqual({ changes: 2, comments: 3, proposals: 1, total: 6 });
    expect(fromOthers((review as { changes: never[] }).changes)).toBe(false);
    expect(fromOthers([{ origin: "agent" } as never])).toBe(true);
  });
});

describe("the slot below a waiting request", () => {
  const real = Element.prototype.getBoundingClientRect;

  it("keeps the card of text that is beside the request in sight, and not that of text scrolled away", async () => {
    // The page starts at 80; the request above the slot pushes the slot down to 500.
    const host = document.body.appendChild(document.createElement("div"));
    const at = (top: number) => ({ top, left: 0, right: 0, bottom: 900, width: 0, height: 900 - top, x: 0, y: top, toJSON: () => "" }) as DOMRect;
    Element.prototype.getBoundingClientRect = function () {
      return this === host ? at(80) : this.getAttribute("data-testid") === "slot" ? at(500) : at(0);
    };
    const card = (id: string, y: number): LaneCard => ({ id, anchor: () => y, node: id });
    const el = document.body.appendChild(document.createElement("div"));
    const root = createRoot(el);
    try {
      await act(async () => root.render(<AlignedCards host={host} testId="slot" cards={[card("away", 20), card("beside", 360), card("below", 700)]} />));
      const top = (id: string) => parseFloat(el.querySelector<HTMLElement>(`[data-lane-card="${id}"]`)!.style.top);
      expect(top("away")).toBeLessThan(0);
      expect(top("beside")).toBe(0);
      expect(top("below")).toBe(200);
    } finally {
      await act(async () => root.unmount());
      Element.prototype.getBoundingClientRect = real;
    }
  });
});
