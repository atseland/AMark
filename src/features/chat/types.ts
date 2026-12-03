/** Shapes shared with the Rust side (`src-tauri/src/agent/items.rs`, `store.rs`). */

export type ItemKind = "user" | "text" | "thinking" | "tool" | "approval" | "error" | "notice";

/** An image sent with a user message (the bytes are fetched with `agent_image`). */
export interface ImageRef {
  id: string;
  mime: string;
  name?: string;
  bytes: number;
}

/** Text attached to a user message next to what was typed (the editor selection). */
export interface Attachment {
  label: string;
  text: string;
}

/** An image as the composer sends it: `data` is base64 without a `data:` prefix. */
export interface ImageInput {
  mime: string;
  data: string;
  name?: string;
}

export interface ChatItem {
  id: number;
  kind: ItemKind;
  text?: string;
  toolUseId?: string;
  name?: string;
  input?: unknown;
  result?: string;
  isError?: boolean;
  /** Tool: running | done | error | interrupted. Approval: pending | allowed | session | denied | cancelled | expired | blocked. Notice: stopped. */
  status?: string;
  approvalId?: string;
  /** Approvals: what the card says (rows from before it existed keep these facts inside `input`). */
  card?: CardData;
  /** Approvals: when a waiting card expires (ms since the epoch). The same words for every agent; the time is the agent's. */
  expiresAt?: number;
  /** Approvals: the permission the answer recorded. Tools: the earlier permission that let them run. */
  permission?: UsedPermission;
  streaming?: boolean;
  /** User messages only. */
  images?: ImageRef[];
  attachments?: Attachment[];
}

/** `src-tauri/src/agent/cards.rs`. */
export interface CardData {
  /** Present: elevated risk, in plain words. */
  warning?: string;
  /** A command line: what in it stands out as risky, and why AMark asks every time. */
  risks?: string[];
  folder?: string;
  tab?: { id: number; title: string; url: string };
  newTab?: boolean;
  element?: {
    role: string;
    /** The accessible name: what the page calls the control. */
    name: string;
    kind: string;
    state: "found" | "gone" | "unknown" | string;
    /** The text the element shows, when that is not its name. */
    text?: string;
    /** Where it leads when it is a link. */
    link?: { host: string; url: string; leaves: boolean; long: boolean };
    /** A choice in a menu: the option that would be chosen (its value when that is not its label). */
    option?: { label: string; value?: string };
  };
  url?: string;
  why?: string;
  /** A page-read question: the site. */
  site?: string;
  capturedPage?: string;
  file?: { path: string; name: string; outside: boolean; exists: boolean; diff?: DiffLine[]; more: number; /** What changes about line endings, in a sentence. */ endings?: string };
  /** The scope of "Always in this chat", in words; absent: not offered. */
  always?: string;
  /** "Allow" also lets the agent read the site until it finishes its turn. */
  allowTurn?: boolean;
  /** A button of its own: "Allow <these words> until the agent finishes"; absent: not offered. */
  turnScope?: string;
}

export interface DiffLine {
  op: "+" | "-" | " " | "~" | string;
  text: string;
}

export interface UsedPermission {
  id: string;
  label: string;
  withdrawn?: boolean;
}

/** A standing permission of a chat (`src-tauri/src/agent/approvals.rs`). */
export interface Permission {
  id: string;
  label: string;
  until: "chat" | "turn";
}

/** Which agent a chat talks to (`src-tauri/src/agent/provider`). */
export type AgentId = "claude" | "codex" | "gemini";

/** An agent the app can run (`agent_providers`). */
export interface AgentInfo {
  id: AgentId;
  /** The agent: "Claude". */
  name: string;
  /** The program the user installs: "Claude Code". */
  product: string;
  installUrl: string;
  /** The command that signs the user in, run in a terminal. */
  loginCommand: string;
  /** The model picker; the first is "default". */
  models: ReadonlyArray<{ id: string; label: string }>;
}

export interface SessionRow {
  id: string;
  /** The chat's agent, for good; null: one this version does not know. */
  provider?: AgentId | null;
  /** Who asks the user about AMark's tools in this chat. */
  consentPath?: "permission_hook" | "server_side";
  /** The id the agent resumes the conversation by (the field kept its first name). */
  claudeSessionId: string | null;
  title: string;
  cwd: string;
  model: string | null;
  totalCostUsd: number;
  lastUsage: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SessionStatus = "idle" | "starting" | "running";

export interface CliStatus {
  found: boolean;
  path: string | null;
  version: string | null;
  loggedIn: boolean;
  email: string | null;
  hint: string | null;
  /** The version AMark was tested with; absent: AMark does not check this agent's version. */
  tested?: string | null;
  /** This version runs but was not tested (it passed AMark's protocol check): the sentence. */
  note?: string | null;
  /** This version does not run: the sentence, with what to do. */
  refused?: string | null;
}

export interface LastUsage {
  /** The model that answered, as the CLI names it. */
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  durationMs: number;
  numTurns: number;
  isError: boolean;
}

/** "turn": the card's "until the agent finishes" button. */
export type ApprovalChoice = "once" | "turn" | "session" | "deny";

export const MODELS = [
  { id: "default", label: "Default" },
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "haiku", label: "Haiku" },
] as const;
