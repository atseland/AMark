// @vitest-environment jsdom
/** A remote image is resolved where it stands: "Allow host" at the image, nothing loaded before. */
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => ({ dataUrl: "data:image/png;base64,AA==" })) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

const { openFormatted } = await import("../editor/formattedHarness");
const { useImages } = await import("./store");

const fetched = () => tauri.invoke.mock.calls.filter(([cmd]) => cmd === "image_fetch_remote");

describe("an image from the web", () => {
  it("has its own Allow host button and is fetched only after it", async () => {
    const text = "Before ![chart](https://img.example.test/a.png) after.\n\n![local](pictures/b.png)\n";
    const h = await openFormatted(text, { docId: "remote" });
    const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="allow-host"]')];
    expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual(["Allow host img.example.test: load its images in this document"]);
    expect(buttons()[0]!.parentElement!.textContent).toBe("Image from img.example.test not loadedAllow host");
    expect(fetched()).toHaveLength(0);
    await act(async () => buttons()[0]!.click());
    expect(useImages.getState().allowed.remote).toEqual(["img.example.test"]);
    await act(() => new Promise<void>((r) => setTimeout(r, 400)));
    expect(buttons()).toHaveLength(0);
    // The document is untouched.
    expect(h.text()).toBe(text);
    await h.unmount();
  });
});
