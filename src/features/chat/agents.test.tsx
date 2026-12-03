// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, CliStatus, SessionRow } from "./types";

const found: CliStatus = { found: true, path: "/bin/x", version: "1", loggedIn: true, email: null, hint: null };
const agentIpc = {
  items: vi.fn(() => Promise.resolve([])),
  permissions: vi.fn(() => Promise.resolve([])),
  cliStatus: vi.fn((_agent?: string) => Promise.resolve(found)),
  sessionCreate: vi.fn(),
};
vi.mock("../../lib/ipc", () => ({ agentIpc, agentEvents: {}, browserIpc: {}, errorMessage: String }));
vi.mock("../../stores/folder", () => ({ useFolder: Object.assign((f: (s: { folder: string }) => unknown) => f({ folder: "/proj" }), { getState: () => ({ folder: "/proj" }) }) }));
vi.mock("../editor/formatCommands", () => ({ getEditor: () => undefined }));

const { useChat } = await import("./store");
const { activeAgent, agentChoices, CLAUDE, modelLabel, SHOW_PLANNED } = await import("./agents");
const { agentTrouble } = await import("./AgentPicker");
const { NewChatButton } = await import("./ChatPanel");
const { CliBanner } = await import("./CliBanner");
const { reusableChat } = await import("./queue");
const { friendlyError } = await import("./errors");

const OTHER: AgentInfo = { id: "codex", name: "Codex", product: "Codex CLI", installUrl: "https://example.test/codex", loginCommand: "codex login", models: [{ id: "default", label: "Default" }] };

const row = (id: string, extra: Partial<SessionRow> = {}): SessionRow => ({ id, provider: "claude", claudeSessionId: null, title: "", cwd: "/proj", model: null, totalCostUsd: 0, lastUsage: null, createdAt: "", updatedAt: "", ...extra });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  document.body.innerHTML = "";
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  useChat.setState({ providers: [CLAUDE], sessions: [], activeId: null, items: {}, model: "default", cli: null });
});
afterEach(() => act(() => root.unmount()));

const one = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const click = async (id: string) => {
  await act(async () => one(id)!.click());
};

describe("what a new chat offers", () => {
  it("is Claude alone in a release: nothing to choose", () => {
    expect(agentChoices([CLAUDE], false).map((c) => c.id)).toEqual(["claude"]);
    expect(SHOW_PLANNED).toBe(false);
  });

  it("lists the agents to come in a development build, not usable", () => {
    expect(agentChoices([CLAUDE], true).map((c) => [c.name, c.info !== null])).toEqual([
      ["Claude", true],
      ["Codex", false],
      ["Gemini", false],
    ]);
    expect(agentChoices([CLAUDE, OTHER], false).map((c) => c.name)).toEqual(["Claude", "Codex"]);
  });

  it("starts a Claude chat at once from + when there is nothing to choose", async () => {
    agentIpc.sessionCreate.mockResolvedValue(row("n"));
    act(() => root.render(<NewChatButton planned={false} onOpen={() => undefined} />));
    await click("chat-new");
    expect(one("chat-agent-picker")).toBeNull();
    expect(agentIpc.sessionCreate).toHaveBeenCalledWith("/proj", null, "claude");
  });

  it("asks which agent, and shows what is missing", async () => {
    useChat.setState({ providers: [CLAUDE, OTHER] });
    agentIpc.cliStatus.mockImplementation((agent) => Promise.resolve(agent === "codex" ? { ...found, found: false } : found));
    agentIpc.sessionCreate.mockResolvedValue(row("n", { provider: "claude" }));
    act(() => root.render(<NewChatButton planned onOpen={() => undefined} />));
    await click("chat-new");
    expect(agentIpc.sessionCreate).not.toHaveBeenCalled();
    expect(one("chat-agent-codex")!.disabled).toBe(true);
    expect(one("chat-agent-codex")!.textContent).toContain("codex login");
    expect(one("chat-agent-gemini")!.disabled).toBe(true);
    expect(one("chat-agent-gemini")!.textContent).toContain("coming");
    await click("chat-agent-claude");
    expect(one("chat-agent-picker")).toBeNull();
    expect(agentIpc.sessionCreate).toHaveBeenCalledWith("/proj", null, "claude");
  });

  it("closes on Escape without a chat", async () => {
    act(() => root.render(<NewChatButton planned onOpen={() => undefined} />));
    await click("chat-new");
    act(() => void one("chat-agent-picker")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(one("chat-agent-picker")).toBeNull();
    expect(agentIpc.sessionCreate).not.toHaveBeenCalled();
  });
});

describe("Gemini", () => {
  const GEMINI: AgentInfo = { id: "gemini", name: "Gemini", product: "Gemini CLI", installUrl: "https://example.test/gemini", loginCommand: "gemini", models: [{ id: "default", label: "Default" }] };

  it("is offered as experimental, with both ways to sign in", async () => {
    useChat.setState({ providers: [CLAUDE, GEMINI] });
    agentIpc.cliStatus.mockImplementation((agent) => Promise.resolve(agent === "gemini" ? { ...found, loggedIn: false } : found));
    act(() => root.render(<NewChatButton planned={false} onOpen={() => undefined} />));
    await click("chat-new");
    expect(one("chat-agent-gemini")!.textContent).toContain("experimental");
    expect(one("chat-agent-gemini")!.textContent).toContain("Run `gemini` in a terminal, or set GEMINI_API_KEY.");
    expect(one("chat-agent-claude")!.textContent).toBe("Claude");
  });

  it("says the same where a chat of it cannot start", () => {
    useChat.setState({ providers: [CLAUDE, GEMINI], sessions: [row("g", { provider: "gemini" })], activeId: "g", cli: { ...found, loggedIn: false } });
    act(() => root.render(<CliBanner />));
    expect(host.textContent).toContain("Gemini CLI is not signed in");
    expect(host.textContent).toContain("Or set GEMINI_API_KEY.");
    expect(host.textContent).toContain("Gemini support is experimental.");
  });
});

describe("a chat keeps its agent", () => {
  it("reuses only an empty chat of the same agent", () => {
    const rows = [row("c"), row("x", { provider: "codex" }), row("u", { provider: null })];
    expect(reusableChat(rows, {}, "c", "/proj")).toBe("c");
    expect(reusableChat(rows, {}, "c", "/proj", "codex")).toBe("x");
    expect(reusableChat(rows, {}, "c", "/proj", "gemini")).toBeNull();
    expect(reusableChat([rows[2]!], {}, "u", "/proj")).toBeNull();
  });

  it("makes the next chat with the shown chat's agent, and drops a model picked for another", async () => {
    useChat.setState({ providers: [CLAUDE, OTHER], sessions: [row("x", { provider: "codex", title: "Used" })], activeId: "x", model: "big" });
    agentIpc.sessionCreate.mockResolvedValue(row("n", { provider: "codex" }));
    await useChat.getState().newChat();
    expect(agentIpc.sessionCreate).toHaveBeenLastCalledWith("/proj", "big", "codex");
    useChat.setState({ activeId: "x", items: { n: [{ id: 1, kind: "user" }] }, model: "big" });
    agentIpc.sessionCreate.mockResolvedValue(row("m"));
    await useChat.getState().newChat("claude");
    expect(agentIpc.sessionCreate).toHaveBeenLastCalledWith("/proj", null, "claude");
  });

  it("asks about the program of the chat that is shown", async () => {
    useChat.setState({ providers: [CLAUDE, OTHER], sessions: [row("c"), row("x", { provider: "codex" })], activeId: "c", cli: found });
    agentIpc.cliStatus.mockResolvedValue({ ...found, loggedIn: false });
    await act(async () => useChat.getState().select("x"));
    expect(agentIpc.cliStatus).toHaveBeenCalledWith("codex");
    expect(activeAgent(useChat.getState()).name).toBe("Codex");
    act(() => root.render(<CliBanner />));
    expect(host.textContent).toContain("Codex CLI is not signed in");
    expect(host.textContent).toContain("codex login");
  });
});

describe("Codex", () => {
  it("says how to log in as its picker entry", () => {
    expect(agentTrouble(OTHER, { ...found, loggedIn: false })).toBe("Not signed in. Run `codex login` in a terminal.");
  });

  it("learns its models when its program is asked", async () => {
    const asked: AgentInfo = { ...OTHER, models: [...OTHER.models, { id: "gpt-x", label: "GPT-X" }] };
    const providers = vi.fn(() => Promise.resolve([CLAUDE, asked]));
    Object.assign(agentIpc, { providers });
    useChat.setState({ providers: [CLAUDE, OTHER], sessions: [row("x", { provider: "codex" })], activeId: "x" });
    await act(async () => useChat.getState().checkCli());
    expect(activeAgent(useChat.getState()).models.map((m) => m.id)).toEqual(["default", "gpt-x"]);
    providers.mockClear();
    useChat.setState({ sessions: [row("c")], activeId: "c" });
    await act(async () => useChat.getState().checkCli());
    expect(providers).not.toHaveBeenCalled();
  });

  it("words what its turns fail with", () => {
    expect(friendlyError("Codex is not logged in. 401 Unauthorized", OTHER).message).toContain("`codex login`");
    expect(friendlyError("Codex usage limit reached. try later", OTHER).message).toContain("usage limit");
    expect(friendlyError("Codex's service is overloaded.", OTHER).message).toContain("Codex is overloaded");
  });
});

describe("the agent's name", () => {
  it("leaves Claude's wording as it was", () => {
    expect(modelLabel(CLAUDE, "Default (Opus 5.5)")).toBe("Default (Opus 5.5)");
    expect(friendlyError("API Error: 529 overloaded").message).toBe("Claude is overloaded right now. Try again in a moment.");
    expect(friendlyError("authentication_error").message).toBe("Claude Code could not sign in. Run `claude auth login` in a terminal, then try again.");
  });

  it("names another agent where Claude was named", () => {
    expect(modelLabel(OTHER, "Default")).toBe("Codex: Default");
    expect(friendlyError("API Error: 529 overloaded", OTHER).message).toContain("Codex is overloaded");
    expect(friendlyError("not logged in", OTHER).message).toContain("`codex login`");
    expect(agentTrouble(OTHER, { ...found, loggedIn: false })).toContain("codex login");
    expect(agentTrouble(OTHER, found)).toBeNull();
  });
});

describe("a version AMark was not tested with (M8 hardening)", () => {
  const GEMINI_INFO: AgentInfo = { ...OTHER, id: "gemini", name: "Gemini", product: "Gemini CLI", loginCommand: "gemini" };
  const note = (product: string, v: string, t: string) => `${product} ${v} has not been tested with AMark (tested with ${t}). It passed AMark's check of the protocol, so chats run; if something does not work, install ${product} ${t} or update AMark.`;

  it("is said the same way for every agent: refused blocks, untested informs", () => {
    for (const [info, v, t] of [[OTHER, "0.180.0", "0.172.0"], [GEMINI_INFO, "0.80.0", "0.72.0"]] as const) {
      const refused = `${info.product} 0.1.0 is older than the version AMark was tested with (${t}). Update ${info.product}.`;
      expect(agentTrouble(info, { ...found, tested: t, refused })).toBe(refused);
      expect(agentTrouble(info, { ...found, tested: t, note: note(info.product, v, t) })).toBeNull();
      useChat.setState({ providers: [CLAUDE, info], sessions: [row("a", { provider: info.id })], activeId: "a", cli: { ...found, tested: t, note: note(info.product, v, t) } });
      act(() => root.render(<CliBanner />));
      const banner = host.querySelector('[data-testid="chat-cli-version"]')!;
      expect(banner.getAttribute("data-refused")).toBe("false");
      expect(banner.textContent).toBe(`${info.product}: untested version${note(info.product, v, t)}`);
      useChat.setState({ cli: { ...found, tested: t, refused } });
      act(() => root.render(<CliBanner />));
      expect(host.querySelector('[data-testid="chat-cli-version"]')!.textContent).toContain(`This version of ${info.product} cannot be used${refused}`);
    }
  });

  it("shows the note in the picker and keeps a refused version from being chosen", async () => {
    useChat.setState({ providers: [CLAUDE, OTHER, GEMINI_INFO] });
    agentIpc.cliStatus.mockImplementation((agent) =>
      Promise.resolve(agent === "codex" ? { ...found, note: note("Codex", "0.180.0", "0.172.0") } : agent === "gemini" ? { ...found, refused: "Gemini CLI 0.1.0 is older than the version AMark was tested with (0.72.0). Update Gemini CLI." } : found),
    );
    act(() => root.render(<NewChatButton planned={false} onOpen={() => undefined} />));
    await act(async () => (host.querySelector('[data-testid="chat-new"]') as HTMLButtonElement).click());
    await act(async () => undefined);
    expect(host.querySelector('[data-testid="chat-agent-codex-untested"]')!.textContent).toContain("Codex 0.180.0 has not been tested");
    expect((host.querySelector('[data-testid="chat-agent-codex"]') as HTMLButtonElement).disabled).toBe(false);
    expect((host.querySelector('[data-testid="chat-agent-gemini"]') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the sign-in running out (M8 hardening)", () => {
  it("reads the same for every agent, from what each one says", () => {
    const GEMINI_INFO: AgentInfo = { ...OTHER, id: "gemini", name: "Gemini", product: "Gemini CLI", loginCommand: "gemini" };
    // As the parity stubs report it (`parity/robust.rs`), shaped as the real programs do.
    const said: Array<[AgentInfo, string]> = [
      [CLAUDE, 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}'],
      [OTHER, "Codex is not logged in. unexpected status 401 Unauthorized"],
      [GEMINI_INFO, "Gemini CLI is not signed in. Run `gemini` once in Terminal to sign in, or set GEMINI_API_KEY."],
    ];
    for (const [agent, raw] of said) {
      const also = agent.id === "gemini" ? ", or set GEMINI_API_KEY" : "";
      expect(friendlyError(raw, agent).message).toBe(`${agent.product} could not sign in. Run \`${agent.loginCommand}\` in a terminal${also}, then try again.`);
    }
  });
});
