/** The agents of the chat: what each is called in the window. */
import { MODELS, type AgentId, type AgentInfo, type SessionRow } from "./types";

/** Claude Code, also what is assumed before the app has said what it can run. */
export const CLAUDE: AgentInfo = {
  id: "claude",
  name: "Claude",
  product: "Claude Code",
  installUrl: "https://claude.com/claude-code",
  loginCommand: "claude auth login",
  models: MODELS,
};

/**
 * Every agent AMark knows by name, and the program of each in Settings > Tools. `note`: said beside
 * the name where an agent is chosen; `signInAlso`: another way to sign in than the command.
 */
export const AGENT_NAMES: ReadonlyArray<{ id: AgentId; name: string; tool: string; note?: string; signInAlso?: string }> = [
  { id: "claude", name: "Claude", tool: "claude" },
  { id: "codex", name: "Codex", tool: "codex" },
  { id: "gemini", name: "Gemini", tool: "gemini", note: "experimental", signInAlso: "set GEMINI_API_KEY" },
];

export function agentInfo(providers: readonly AgentInfo[], id: AgentId | null | undefined): AgentInfo {
  const wanted = id ?? "claude";
  return providers.find((p) => p.id === wanted) ?? CLAUDE;
}

/** The agent of the shown chat; with none shown, the one a new chat would get. */
export function activeAgent(s: { providers: readonly AgentInfo[]; sessions: readonly SessionRow[]; activeId: string | null }): AgentInfo {
  return agentInfo(s.providers, s.sessions.find((x) => x.id === s.activeId)?.provider);
}

export const agentNote = (id: AgentId) => AGENT_NAMES.find((a) => a.id === id)?.note;
export const signInAlso = (id: AgentId) => AGENT_NAMES.find((a) => a.id === id)?.signInAlso;

export interface AgentChoice {
  id: AgentId;
  name: string;
  /** null: not built yet ("coming"). */
  info: AgentInfo | null;
}

/**
 * What the agent picker lists: the agents the app can run and, with `planned` (development builds
 * only), the ones still to come. A new chat asks only when there is more than one entry.
 */
export function agentChoices(providers: readonly AgentInfo[], planned: boolean): AgentChoice[] {
  return AGENT_NAMES.flatMap(({ id, name }): AgentChoice[] => {
    const info = providers.find((p) => p.id === id);
    if (info) return [{ id, name: info.name, info }];
    return planned ? [{ id, name, info: null }] : [];
  });
}

/** Development builds list the agents that are not built yet. */
export const SHOW_PLANNED: boolean = import.meta.env.DEV && import.meta.env.MODE !== "test";

/** An entry of the model picker as it reads in a chat of `agent`: Claude's as ever, others by name. */
export function modelLabel(agent: AgentInfo, label: string): string {
  return agent.id === "claude" ? label : `${agent.name}: ${label}`;
}
