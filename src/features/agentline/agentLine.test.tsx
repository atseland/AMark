// @vitest-environment jsdom
/** The agent line: one line when idle, the turn while the agent works, a pointer while the chat is in the pane. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { agentState, agentWords } from "../chat/agentState";
import { useComposer } from "../chat/composerStore";
import { useChat } from "../chat/store";
import type { ChatItem, SessionRow } from "../chat/types";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, isPanelShown, useLayout } from "../../stores/layout";
import { AgentLine, chipsOf, statusWords, stepsOf } from "./AgentLine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row: SessionRow = { id: "s", claudeSessionId: null, title: "Tighten Requirements", cwd: "/w", model: null, totalCostUsd: 0, lastUsage: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z" };
const user: ChatItem = { id: 1, kind: "user", text: "Tighten Requirements." };
const read: ChatItem = { id: 2, kind: "tool", name: "mcp__amark__read_document", input: { path: "/w/retrieval.md" }, toolUseId: "t1", status: "done" };
const open: ChatItem = { id: 3, kind: "tool", name: "mcp__amark__browser_open", input: { url: "https://github.com/acme" }, toolUseId: "t2", status: "running" };
const reply: ChatItem = { id: 4, kind: "text", text: "Replaced the vague rule." };
const card: ChatItem = { id: 5, kind: "approval", name: "mcp__amark__browser_open", input: { url: "https://github.com/acme" }, toolUseId: "t2", status: "pending", approvalId: "a1", card: { url: "https://github.com/acme" } };

describe("what the agent is doing, in words", () => {
  it("is idle, working, done or stopped with the reason", () => {
    expect(agentWords(agentState({ items: [], status: "idle", requests: 0 }))).toBe("idle");
    expect(agentWords(agentState({ items: [user], status: "running", requests: 1 }))).toBe("working · 1 request");
    expect(agentWords(agentState({ items: [user, reply], status: "idle", requests: 0 }))).toBe("done");
    expect(agentWords(agentState({ items: [user, { id: 9, kind: "notice", status: "stopped" }], status: "idle", requests: 0 }))).toBe("stopped, by you");
    expect(agentWords(agentState({ items: [user, { id: 9, kind: "error", text: "not logged in" }], status: "idle", requests: 0 }))).toBe("stopped, signed out");
    expect(agentWords(agentState({ items: [user, { id: 9, kind: "error", text: "boom" }], status: "idle", requests: 2 }))).toBe("stopped, error · 2 requests");
  });

  it("says in front of the box what the last turn came to", () => {
    expect(statusWords({ phase: "done", requests: 0 }, 7)).toBe("Done · 7 changes");
    expect(statusWords({ phase: "done", requests: 0 }, 0)).toBe("Done");
    expect(statusWords({ phase: "idle", requests: 0 }, 3)).toBe("");
  });

  it("turns the tool calls of the turn into short steps", () => {
    expect(stepsOf([read, open, card]).map((s) => `${s.state} ${s.verb} ${s.target}`)).toEqual(["done read retrieval.md", "waiting open github.com"]);
  });
});

describe("the line", () => {
  let root: Root;
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
  const id = (s: string) => document.querySelector<HTMLElement>(`[data-testid="${s}"]`)!;
  const all = (s: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${s}"]`)];

  beforeEach(async () => {
    tauri.invoke.mockClear();
    useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
    useLayout.getState().setViewport(1440);
    useComposer.setState({ draft: "", images: [], attachments: [] });
    useChat.setState({ sessions: [row], activeId: "s", items: { s: [] }, statuses: {}, pending: {}, queues: {}, cli: null });
    document.body.innerHTML = "<div id=app></div>";
    root = createRoot($("#app"));
    await act(async () => root.render(<AgentLine />));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
  });

  it("is one line while idle: the box, the agent and Send", async () => {
    expect($<HTMLTextAreaElement>("textarea").placeholder).toBe("Give the agent a task, or ask about this spec");
    expect(id("agent-line-agent").textContent).toBe("Claude");
    expect($<HTMLButtonElement>('[data-testid="chat-send"]').disabled).toBe(true);
    expect(all("agent-line-title")).toHaveLength(0);
    await act(async () => useComposer.getState().setDraft("Check Precedence"));
    expect($<HTMLButtonElement>('[data-testid="chat-send"]').disabled).toBe(false);
    await act(async () => void $("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(tauri.invoke).toHaveBeenCalledWith("agent_send", expect.objectContaining({ sessionId: "s", text: "Check Precedence" }));
  });

  it("grows while the agent works, queues follow-ups, stops and collapses", async () => {
    await act(async () => useChat.setState({ items: { s: [user, read, open, reply] }, statuses: { s: "running" } }));
    expect(id("agent-line-title").textContent).toBe("Tighten Requirements");
    expect(all("agent-step").map((e) => e.dataset.state)).toEqual(["done", "running"]);
    expect(id("agent-line-asked").textContent).toBe("Tighten Requirements.");
    expect(id("agent-line-reply").textContent).toBe("Replaced the vague rule.");
    expect(id("agent-line-working").getAttribute("aria-live")).toBe("polite");
    expect(id("agent-line-working").textContent).toBe("Working…");
    expect($<HTMLTextAreaElement>("textarea").placeholder).toBe("Follow-up (Enter queues it)");
    await act(async () => useComposer.getState().setDraft("Also check Precedence"));
    await act(async () => id("chat-queue-add").click());
    expect(id("chat-queued").textContent).toContain("Also check Precedence");
    await act(async () => id("chat-stop").click());
    expect(tauri.invoke).toHaveBeenCalledWith("agent_interrupt", { sessionId: "s" });
    await act(async () => id("agent-line-collapse").click());
    expect(all("agent-line-title")).toHaveLength(0);
    expect(all("agent-step")).toHaveLength(2);
    expect(id("agent-line-collapse").getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves a waiting request to its place, and says that an answer is waited for", async () => {
    await act(async () => useChat.setState({ items: { s: [user, open, card] }, statuses: { s: "running" }, pending: { s: ["a1"] } }));
    expect(all("chat-approval")).toHaveLength(0);
    expect(id("agent-line-working").textContent).toBe("Waiting for your answer");
    expect(all("agent-step").map((e) => e.dataset.state)).toEqual(["waiting"]);
    await act(async () => id("agent-line-collapse").click());
    expect(id("agent-line-status").textContent).toBe("Waiting for your answer");
  });

  it("makes one chip of steps of a kind in a row", () => {
    const step = (id: number, verb: string, target: string) => ({ id, state: "done" as const, verb, target });
    expect(chipsOf([step(1, "read", "retrieval.md"), step(2, "read", "evals.md"), step(3, "read", "evals.md"), step(4, "edit", "retrieval.md")]).map((s) => `${s.verb} ${s.target}`)).toEqual(["read retrieval.md, evals.md", "edit retrieval.md"]);
  });

  it("moves the conversation to the pane and back", async () => {
    await act(async () => useChat.setState({ items: { s: [user, reply] } }));
    await act(async () => id("agent-line-to-pane").click());
    expect(isPanelShown("chat")).toBe(true);
    expect($('[data-testid="agent-line"]').textContent).toBe("Chat is open in the side paneBack to one line");
    expect(all("chat-approval")).toHaveLength(0);
    await act(async () => id("agent-line-back").click());
    expect(isPanelShown("chat")).toBe(false);
    expect(id("agent-line-status").textContent).toBe("Done");
  });
});
