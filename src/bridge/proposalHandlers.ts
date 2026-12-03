/**
 * MCP `propose_edit` / `list_decisions` and the CLI's `propose` (M5b). Registry entries are in
 * `src-tauri/src/mcp/registry.rs`. Proposing never touches the file; approval is the user's click
 * in the review margin (the proposals UI service), which nothing in this folder imports.
 */
import { useDocuments } from "../stores/documents";
import { proposalsIpc } from "../features/proposals/ipc";
import { refreshProposals } from "../features/proposals/store";
import { gateAccept, proposalMessage } from "./policyGate";
import { fileDoc } from "./reviewHandlers";
import { resolvePath, type Args, type Handler } from "./handlers";

const str = (a: Args, k: string) => (typeof a[k] === "string" && a[k] !== "" ? (a[k] as string) : undefined);

/** A tab id or a path (relative to the open folder) as an absolute file path. */
function targetPath(p: string | undefined): string {
  if (!p) {
    const d = useDocuments.getState().docs.find((x) => x.id === useDocuments.getState().activeId);
    if (!d?.path) throw new Error("No saved document is open. Pass a path.");
    return d.path;
  }
  const byId = useDocuments.getState().docs.find((d) => d.id === p);
  if (byId) {
    if (!byId.path) throw new Error("That tab is an unsaved draft; proposals are for saved files.");
    return byId.path;
  }
  return resolvePath(p);
}

async function submit(args: Args, author: string): Promise<{ message: string; created: boolean; proposal: unknown }> {
  const path = targetPath(str(args, "path"));
  const open = useDocuments.getState().docs.find((d) => d.kind === "file" && d.path === path && d.status === "ready");
  const forward: Record<string, unknown> = { path, author };
  for (const k of ["reason", "old_string", "new_string", "replace_all", "start_line", "end_line", "new_text", "content", "sources", "citations", "resubmit"]) {
    if (args[k] !== undefined && args[k] !== null) forward[k] = args[k];
  }
  // The turn of AMark's own chat, set by the MCP server (a client cannot send it).
  if (typeof args._turn === "string") forward.turn = args._turn;
  // The editor's text is the base of an edit (unsaved typing included).
  if (open) forward.current_text = open.text;
  let r;
  try {
    r = await proposalsIpc.submit(forward);
  } catch (e) {
    throw new Error(e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e), { cause: e });
  }
  await refreshProposals();
  return { message: proposalMessage(r.proposal.id, path, r.created), created: r.created, proposal: r.proposal };
}

const propose_edit: Handler = async (args) => {
  // `_author` is set by the MCP server (the chat session, or the client's name); a client cannot send it.
  const author = str(args, "_author") ?? "MCP client";
  return (await submit(args, author)).message;
};

const list_decisions: Handler = async (args) => {
  const p = str(args, "path");
  const list = await proposalsIpc.decisions(p ? targetPath(p) : null);
  return {
    decisions: list.map((d) => ({
      id: d.id,
      path: d.path,
      status: d.status,
      decided: d.decided,
      user_reason: d.decision_reason,
      proposed_reason: d.reason,
      author: d.author,
      sources: d.sources,
      citations: d.citations,
    })),
    note: list.length ? "A rejected proposal must not be proposed again with the same text unless you have a new reason (resubmit: true)." : "No decisions yet.",
  };
};

/** `amark propose` against the running app. */
const cli_propose: Handler = async (args) => {
  const r = await submit(args, str(args, "author") ?? "amark CLI");
  return { schema: "amark.proposal/1", created: r.created, queued: false, proposal: r.proposal, message: r.message };
};

/** Asked by the MCP server before it shows an approval card: refuses accept-like tools for `propose` and `audit` files. */
const accept_gate: Handler = async (args) => {
  const d = await fileDoc(str(args, "path"));
  await gateAccept(d, str(args, "tool") ?? "this tool");
  return null;
};

export const proposalHandlers: Record<string, Handler> = { propose_edit, list_decisions, cli_propose, accept_gate };
