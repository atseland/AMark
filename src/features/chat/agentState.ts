/** What the agent is doing, for the agent line and the status bar. Pure. */
import { friendlyError } from "./errors";
import type { ChatItem, CliStatus, SessionStatus } from "./types";

export type AgentPhase = "idle" | "working" | "done" | "stopped";

export interface AgentState {
  phase: AgentPhase;
  /** Requests that wait for an answer, in every chat. */
  requests: number;
  /** With `stopped`: why, in a few words. */
  reason?: string;
}

/** What came after the last message of the user: the turn that runs or ran last. */
export function currentTurn(items: readonly ChatItem[]): ChatItem[] {
  let last = -1;
  items.forEach((i, n) => {
    if (i.kind === "user") last = n;
  });
  return items.slice(last + 1);
}

function shortReason(text: string): string {
  const { message } = friendlyError(text);
  if (/sign(ed)? ?(in|out)|log(ged)? ?(in|out)|authenticat|credential/i.test(message)) return "signed out";
  if (/not found|not installed/i.test(message)) return "not found";
  return "error";
}

export function agentState(o: { items: readonly ChatItem[] | undefined; status: SessionStatus; requests: number; cli?: CliStatus | null }): AgentState {
  const { items = [], status, requests } = o;
  if (status !== "idle") return { phase: "working", requests };
  if (!items.some((i) => i.kind === "user")) return { phase: "idle", requests };
  const turn = currentTurn(items);
  const error = [...turn].reverse().find((i) => i.kind === "error");
  if (error) return { phase: "stopped", requests, reason: o.cli && o.cli.found && !o.cli.loggedIn ? "signed out" : shortReason(error.text ?? "") };
  if (turn.some((i) => (i.kind === "notice" && i.status === "stopped") || (i.kind === "tool" && i.status === "interrupted"))) return { phase: "stopped", requests, reason: "by you" };
  return { phase: turn.length ? "done" : "idle", requests };
}

/** "idle", "working · 1 request", "done", "stopped, signed out" */
export function agentWords(s: AgentState): string {
  const requests = s.requests ? ` · ${s.requests} request${s.requests === 1 ? "" : "s"}` : "";
  const word = s.phase === "stopped" ? `stopped${s.reason ? `, ${s.reason}` : ""}` : s.phase;
  return `${word}${requests}`;
}
