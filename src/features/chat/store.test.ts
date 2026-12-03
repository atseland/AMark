// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentIpc = {
  send: vi.fn(),
  retry: vi.fn(),
  sessionCreate: vi.fn(),
  sessionDelete: vi.fn(),
  sessionRename: vi.fn(),
  items: vi.fn(),
  permissions: vi.fn(),
  readImageFile: vi.fn(),
};
const notify = vi.fn();
vi.mock("../../lib/ipc", () => ({ agentIpc, agentEvents: {}, browserIpc: {}, errorMessage: (e: { message?: string }) => e.message ?? String(e) }));
vi.mock("../../stores/ui", () => ({ useUi: { getState: () => ({ notify }) } }));
vi.mock("../../stores/folder", () => ({ useFolder: { getState: () => ({ folder: "/proj" }) } }));
vi.mock("../../stores/documents", () => ({ activeDoc: () => undefined, docTitle: () => "" }));
vi.mock("../../stores/settings", () => ({ useSettings: { getState: () => ({ prefs: { zoom: 1 } }) } }));
vi.mock("../editor/formatCommands", () => ({ getEditor: () => undefined }));

const { useChat } = await import("./store");
const { useComposer } = await import("./composerStore");

const waiting = {
  images: [{ key: "img1", mime: "image/png", data: "QUJD", bytes: 3, name: "shot" }],
  attachments: [{ key: "att1", label: "a.md, line 1", text: "x" }],
};

describe("sending with attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useChat.setState({ activeId: "s1", items: { s1: [] }, model: "haiku" });
    useComposer.setState(structuredClone(waiting));
  });

  it("sends what is waiting, without the composer's own keys, and empties it", async () => {
    agentIpc.send.mockResolvedValue(undefined);
    expect(await useChat.getState().send("hello")).toBe(true);
    expect(agentIpc.send).toHaveBeenCalledWith("s1", "hello", "haiku", [{ mime: "image/png", data: "QUJD", name: "shot" }], [{ label: "a.md, line 1", text: "x" }]);
    expect(useComposer.getState().images).toEqual([]);
    expect(useComposer.getState().attachments).toEqual([]);
  });

  it("puts it back when nothing was sent", async () => {
    agentIpc.send.mockRejectedValue({ message: "the agent is still working on the previous message" });
    expect(await useChat.getState().send("hello")).toBe(false);
    expect(useComposer.getState().images).toEqual(waiting.images);
    expect(useComposer.getState().attachments).toEqual(waiting.attachments);
    expect(notify).toHaveBeenCalledWith("the agent is still working on the previous message", "error");
  });

  it("retries the active chat with the picked model", async () => {
    agentIpc.retry.mockResolvedValue(undefined);
    await useChat.getState().retry();
    expect(agentIpc.retry).toHaveBeenCalledWith("s1", "haiku");
  });

  it("refuses a selection attachment with no document open", () => {
    useComposer.setState({ images: [], attachments: [] });
    useComposer.getState().attachSelection();
    expect(useComposer.getState().attachments).toEqual([]);
    expect(notify).toHaveBeenCalled();
  });
});

describe("while the agent works", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useChat.setState({ activeId: "s1", items: { s1: [{ id: 1, kind: "user" }] }, statuses: { s1: "running" }, queues: {}, model: "default" });
    useComposer.setState(structuredClone(waiting));
  });

  it("queues a follow-up with its attachments instead of refusing it", async () => {
    expect(await useChat.getState().send("and then this")).toBe(true);
    expect(agentIpc.send).not.toHaveBeenCalled();
    expect(useChat.getState().queues.s1!.list).toMatchObject([{ text: "and then this", images: waiting.images }]);
    expect(useComposer.getState().images).toEqual([]);
  });

  it("sends the first queued message once the agent is idle, one at a time", async () => {
    await useChat.getState().send("one");
    await useChat.getState().send("two");
    agentIpc.send.mockResolvedValue(undefined);
    await useChat.getState().sendQueued("s1");
    expect(agentIpc.send).not.toHaveBeenCalled();
    useChat.setState({ statuses: { s1: "idle" } });
    await useChat.getState().sendQueued("s1");
    expect(agentIpc.send).toHaveBeenCalledTimes(1);
    expect(agentIpc.send.mock.calls[0]![1]).toBe("one");
    expect(useChat.getState().queues.s1!.list.map((m) => m.text)).toEqual(["two"]);
  });

  it("keeps a message that could not go, held for the user", async () => {
    await useChat.getState().send("one");
    useChat.setState({ statuses: { s1: "idle" } });
    agentIpc.send.mockRejectedValue({ message: "no" });
    await useChat.getState().sendQueued("s1");
    expect(useChat.getState().queues.s1).toMatchObject({ held: true, list: [{ text: "one" }] });
  });
});

describe("new chat", () => {
  it("shows an empty chat of the folder instead of making another", async () => {
    vi.clearAllMocks();
    const row = { id: "e", claudeSessionId: null, title: "", cwd: "/proj", model: null, totalCostUsd: 0, lastUsage: null, createdAt: "", updatedAt: "" };
    useChat.setState({ activeId: "e", sessions: [row], items: { e: [] } });
    expect(await useChat.getState().newChat()).toBe("e");
    expect(agentIpc.sessionCreate).not.toHaveBeenCalled();
  });
});
