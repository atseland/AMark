import { beforeEach, describe, expect, it, vi } from "vitest";

const { message, flushAll, saveFileDialog, writeFile } = vi.hoisted(() => ({
  message: vi.fn(),
  flushAll: vi.fn(),
  saveFileDialog: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ message }));
vi.mock("../lib/ipc", () => ({
  errorMessage: (e: unknown) => String(e),
  ipc: { saveFileDialog, writeFile, quitAck: vi.fn(async () => undefined), quitApp: vi.fn(async () => undefined) },
}));
vi.mock("../stores/documents", () => ({
  useDocuments: { getState: () => ({ flushAll }) },
  docTitle: (d: { path: string }) => d.path.split("/").pop(),
}));
vi.mock("../stores/folder", () => ({ useFolder: { getState: () => ({ folder: "/open" }) } }));
vi.mock("../stores/ui", () => ({ useUi: { getState: () => ({ notify: vi.fn() }) } }));
vi.mock("./persist", () => ({ flushWorkspace: vi.fn(async () => undefined) }));

const bad = { id: "1", path: "/p/q.md", text: "unsaved", saveError: "Permission denied" };

beforeEach(() => {
  message.mockReset();
  flushAll.mockReset();
  saveFileDialog.mockReset();
  writeFile.mockReset();
  vi.resetModules();
});

describe("quit with a document that cannot be saved", () => {
  it("quits without a dialog when everything is saved", async () => {
    flushAll.mockResolvedValue([]);
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(true);
    expect(message).not.toHaveBeenCalled();
  });

  it("shows the three choices and 'Keep editing' stays", async () => {
    flushAll.mockResolvedValue([bad]);
    message.mockResolvedValue("Keep editing");
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(false);
    const [text, opts] = message.mock.calls[0]!;
    expect(text).toContain("q.md");
    expect(text).toContain("Permission denied");
    expect(opts.buttons).toEqual({ yes: "Keep editing", no: "Save a copy…", cancel: "Quit anyway" });
  });

  it("'Quit anyway' leaves, and is not asked a second time right away", async () => {
    flushAll.mockResolvedValue([bad]);
    message.mockResolvedValue("Quit anyway");
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(true);
    expect(await confirmFlushed()).toBe(true);
    expect(message).toHaveBeenCalledTimes(1);
  });

  it("'Save a copy…' writes the text where the person chose, and a cancelled picker asks again", async () => {
    flushAll.mockResolvedValue([bad]);
    saveFileDialog.mockResolvedValueOnce(null).mockResolvedValueOnce("/elsewhere/copy.md");
    message.mockResolvedValue("Save a copy…");
    writeFile.mockResolvedValue(1);
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(true);
    expect(message).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenCalledWith("/elsewhere/copy.md", "unsaved");
  });

  it("a failed copy keeps the app open", async () => {
    flushAll.mockResolvedValue([bad]);
    saveFileDialog.mockResolvedValue("/ro/copy.md");
    writeFile.mockRejectedValue(new Error("read-only"));
    message.mockResolvedValueOnce("Save a copy…").mockResolvedValueOnce("Keep editing");
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(false);
  });

  it("text typed after 'Save a copy…' is asked about again before quitting", async () => {
    flushAll
      .mockResolvedValueOnce([bad]) // first check
      .mockResolvedValueOnce([{ ...bad, text: "unsaved + newer" }]) // the person kept typing while the picker was open
      .mockResolvedValueOnce([{ ...bad, text: "unsaved + newer" }]); // after the second copy
    saveFileDialog.mockResolvedValueOnce("/elsewhere/a.md").mockResolvedValueOnce("/elsewhere/b.md");
    message.mockResolvedValue("Save a copy…");
    writeFile.mockResolvedValue(1);
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(true);
    expect(message).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenNthCalledWith(1, "/elsewhere/a.md", "unsaved");
    expect(writeFile).toHaveBeenNthCalledWith(2, "/elsewhere/b.md", "unsaved + newer");
  });

  it("a 'Quit anyway' decision does not cover text that changed afterwards (cached decision is bound to the text)", async () => {
    flushAll.mockResolvedValue([bad]);
    message.mockResolvedValueOnce("Quit anyway").mockResolvedValueOnce("Keep editing");
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(true);
    flushAll.mockResolvedValue([{ ...bad, text: "unsaved, then edited" }]);
    expect(await confirmFlushed()).toBe(false);
    expect(message).toHaveBeenCalledTimes(2);
  });

  it("'Quit anyway' re-flushes and asks again when the text moved during the dialog", async () => {
    flushAll.mockResolvedValueOnce([bad]).mockResolvedValueOnce([{ ...bad, text: "moved" }]).mockResolvedValue([{ ...bad, text: "moved" }]);
    message.mockResolvedValueOnce("Quit anyway").mockResolvedValueOnce("Keep editing");
    const { confirmFlushed } = await import("./quit");
    expect(await confirmFlushed()).toBe(false);
    expect(message).toHaveBeenCalledTimes(2);
  });
});

describe("quit requests that overlap (Cmd-Q, then the Dock or a logout)", () => {
  it("share one dialog and one answer", async () => {
    flushAll.mockResolvedValue([bad]);
    let answer: (v: string) => void = () => undefined;
    message.mockImplementation(() => new Promise<string>((r) => (answer = r)));
    const { requestQuit } = await import("./quit");
    const { ipc } = await import("../lib/ipc");
    vi.mocked(ipc.quitAck).mockClear();
    const first = requestQuit();
    const second = requestQuit();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(message).toHaveBeenCalled());
    answer("Keep editing");
    await second;
    expect(message).toHaveBeenCalledTimes(1);
    // Acknowledged for each request, then one "keep editing" (which also refuses a held logout).
    expect(vi.mocked(ipc.quitAck).mock.calls).toEqual([[true], [true], [false]]);
    expect(ipc.quitApp).not.toHaveBeenCalled();
  });

  it("saves the tab order before quitting, and a later request asks again", async () => {
    flushAll.mockResolvedValue([]);
    const { requestQuit } = await import("./quit");
    const { ipc } = await import("../lib/ipc");
    const { flushWorkspace } = await import("./persist");
    vi.mocked(ipc.quitApp).mockClear();
    await requestQuit();
    await requestQuit();
    expect(flushWorkspace).toHaveBeenCalled();
    expect(ipc.quitApp).toHaveBeenCalledTimes(2);
  });
});
