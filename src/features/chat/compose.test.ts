import { describe, expect, it } from "vitest";
import { canRetry, dropIsInside, fitSize, folderName, imageLimitError, MAX_IMAGES, MAX_TOTAL_IMAGE_BYTES, newChatOffer, pastedImages, selectionAttachment } from "./compose";
import { base64Bytes, base64ToBlob, parseDataUrl } from "./images";
import type { ChatItem } from "./types";

const item = (id: number, kind: ChatItem["kind"], extra: Partial<ChatItem> = {}): ChatItem => ({ id, kind, ...extra });

describe("images", () => {
  it("scales the longer edge down and never up", () => {
    expect(fitSize(4000, 1000, 2000)).toEqual({ width: 2000, height: 500 });
    expect(fitSize(1000, 3000, 1500)).toEqual({ width: 500, height: 1500 });
    expect(fitSize(300, 200, 2000)).toEqual({ width: 300, height: 200 });
    expect(fitSize(9000, 1, 100)).toEqual({ width: 100, height: 1 });
  });
  it("limits count and total size", () => {
    expect(imageLimitError([], 10)).toBeNull();
    expect(imageLimitError(Array.from({ length: MAX_IMAGES }, () => ({ bytes: 1 })), 1)).toMatch(/At most/);
    expect(imageLimitError([{ bytes: MAX_TOTAL_IMAGE_BYTES - 5 }], 10)).toMatch(/too large/);
  });
  it("reads data URLs and base64 sizes", () => {
    expect(parseDataUrl("data:image/png;base64,QUJD")).toEqual({ mime: "image/png", data: "QUJD" });
    expect(parseDataUrl("data:text/html;base64,QUJD")).toBeNull();
    expect(base64Bytes("QUJD")).toBe(3);
    expect(base64Bytes("QUI=")).toBe(2);
    expect(base64ToBlob("QUJD", "image/png").size).toBe(3);
  });
  it("takes pictures from a paste unless there is real text next to them", () => {
    const shot = new File(["x"], "image.png", { type: "image/png" });
    const other = new File(["x"], "a.txt", { type: "text/plain" });
    expect(pastedImages([shot, other], "")).toEqual([shot]);
    expect(pastedImages([shot], "image.png")).toEqual([shot]);
    expect(pastedImages([shot], "/Users/x/image.png\n")).toEqual([shot]);
    expect(pastedImages([shot], "Quarterly numbers")).toEqual([]);
    expect(pastedImages([other], "")).toEqual([]);
  });
});

describe("selection attachment", () => {
  it("names the lines when the view knows them", () => {
    expect(selectionAttachment("a.md", { text: "x", fromLine: 3, toLine: 7 })).toEqual({ label: "a.md, lines 3-7", text: "x" });
    expect(selectionAttachment("a.md", { text: "x", fromLine: 3, toLine: 3 })?.label).toBe("a.md, line 3");
    expect(selectionAttachment("a.md", { text: "x" })?.label).toBe("a.md, selection");
    expect(selectionAttachment("a.md", { text: "  \n " })).toBeNull();
  });
});

describe("retry", () => {
  const user = item(1, "user", { text: "do it" });
  it("is offered after an error, a stop, an interrupted tool or silence", () => {
    expect(canRetry([user, item(2, "error")], "idle")).toBe(true);
    expect(canRetry([user, item(2, "text"), item(3, "notice", { status: "stopped" })], "idle")).toBe(true);
    expect(canRetry([user, item(2, "tool", { status: "interrupted" })], "idle")).toBe(true);
    expect(canRetry([user], "idle")).toBe(true);
  });
  it("is not offered for a finished answer, a running turn or an old failure", () => {
    expect(canRetry([user, item(2, "text", { text: "done" })], "idle")).toBe(false);
    expect(canRetry([user, item(2, "error")], "running")).toBe(false);
    expect(canRetry([user, item(2, "error"), item(3, "user"), item(4, "text")], "idle")).toBe(false);
    expect(canRetry([], "idle")).toBe(false);
    expect(canRetry([item(1, "error")], "idle")).toBe(false);
  });
});

describe("chat folder", () => {
  it("names folders", () => {
    expect(folderName("/Users/ann/notes/project/")).toBe("project");
    expect(folderName("/Users/ann")).toBe("Home");
    expect(folderName("/")).toBe("/");
  });
  it("offers a new chat only when another folder is open", () => {
    expect(newChatOffer("/a/one", "/a/two")).toBe("/a/two");
    expect(newChatOffer("/a/one", "/a/one/")).toBeNull();
    expect(newChatOffer("/a/one", null)).toBeNull();
    expect(newChatOffer(undefined, "/a/two")).toBeNull();
  });
});

describe("drops", () => {
  const rect = { left: 800, top: 40, right: 1200, bottom: 700 };
  it("converts window points to CSS pixels through the zoom", () => {
    expect(dropIsInside({ x: 900, y: 600 }, 1, rect)).toBe(true);
    expect(dropIsInside({ x: 700, y: 600 }, 1, rect)).toBe(false);
    expect(dropIsInside({ x: 1500, y: 600 }, 1.5, rect)).toBe(true);
    expect(dropIsInside({ x: 900, y: 600 }, 1.5, rect)).toBe(false);
  });
});
