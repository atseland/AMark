/**
 * The agent edit policy (M5b) as seen by the MCP tool handlers: a write to a `propose` file becomes
 * a proposal, a `comment` file only takes comments, and the approval-like tools refuse for
 * `propose` and `audit` files. The user's own UI never goes through here.
 */
import { docTitle, type Doc } from "../stores/documents";
import { refreshMode } from "../features/policy/store";
import type { AgentMode } from "../features/policy/ipc";
import { proposalsIpc } from "../features/proposals/ipc";
import { refreshProposals } from "../features/proposals/store";
import { assertAgentMayWrite } from "./scope";

/** The agent's name on proposals made by the in-app chat. */
export const IN_APP_AUTHOR = "AMark agent";

export async function modeOfDoc(d: Doc): Promise<AgentMode> {
  if (d.kind !== "file" || !d.path) return "direct";
  const info = await refreshMode(d.path, d.text);
  if (!info) throw new Error(`Could not look up the agent mode of ${docTitle(d)}; nothing was changed. Try again.`);
  return info.mode;
}

/** `allow` (write as usual), `propose` (turn the edit into a proposal); throws for a `comment` file. */
export async function gateWrite(d: Doc, tool: string, opts: { commentOk?: boolean } = {}): Promise<"allow" | "propose"> {
  // First: is this a document the agent's pre-approved tools may change at all (bridge/scope.ts)?
  assertAgentMayWrite(d, tool);
  const mode = await modeOfDoc(d);
  if (mode === "comment" && !opts.commentOk) {
    throw new Error(
      `${docTitle(d)} is in comment mode (see .amark/policy.toml): agents may only add comments and replies there (add_comment, reply_comment). ${tool} is not allowed. Say in your answer what you would change.`,
    );
  }
  return mode === "propose" ? "propose" : "allow";
}

/** Approval tools: an agent must not accept its own changes where the user wants to decide. */
export async function gateAccept(d: Doc, tool: string): Promise<void> {
  const mode = await modeOfDoc(d);
  if (mode === "propose" || mode === "audit") {
    throw new Error(
      `${tool} is refused for ${docTitle(d)}: it is in ${mode} mode, where only the user accepts changes, in the AMark window. Carry on and mention it in your summary.`,
    );
  }
}

export function proposalMessage(id: string, path: string, created: boolean): string {
  return (
    `${created ? `Proposal ${id} created` : `An identical proposal ${id} is already waiting`} for ${path}. The file is NOT changed: it keeps the text the user approved until they accept the proposal in AMark (review margin, Proposals). ` +
    `You do not have to wait: carry on with other work and mention proposal ${id} in your summary.`
  );
}

/** Turns "this is the text the document should have" into a proposal (the file is not touched). */
export async function proposeText(d: Doc & { path: string }, next: string, reason: string | undefined, extra: { sources?: string[]; citations?: Array<{ source_id: string; quote: string }>; turn?: string } = {}): Promise<string> {
  if (!reason || !reason.trim()) {
    throw new Error(`${docTitle(d)} is in propose mode, so this edit becomes a proposal for the user and needs a reason. Call again with reason: "<why this change should be made>".`);
  }
  const r = await proposalsIpc.submit({ path: d.path, content: next, reason, author: IN_APP_AUTHOR, current_text: d.text, ...(extra.sources ? { sources: extra.sources } : {}), ...(extra.citations ? { citations: extra.citations } : {}), ...(extra.turn ? { turn: extra.turn } : {}) }).catch((e: unknown) => {
    throw new Error(e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e), { cause: e });
  });
  await refreshProposals();
  return proposalMessage(r.proposal.id, d.path, r.created);
}
