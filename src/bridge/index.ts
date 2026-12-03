// UI bridge (M2): the agent's MCP tools reach the frontend through here.
//
// Rust emits `ui-bridge://request {id, tool, args}`; `dispatch` runs the handler of that name
// (see handlers.ts) and the answer goes back through `ui_bridge_respond(id, result | error)`.
// When Rust gives up on a request (timeout, the agent cancelled) it emits `ui-bridge://cancel
// {id}`; the handlers check that flag before committing a change, so a request the agent was
// told had failed does not apply late.
import { bridgeIpc, errorMessage, type BridgeRequest } from "../lib/ipc";
import { flushEditors } from "../features/editor/formatCommands";
import { useDocuments } from "../stores/documents";
import { canonicalizeArgs, handlers, NO_CTX, type Handler, type HandlerCtx } from "./handlers";
import { assertOutsidePrivateData, preflightAgentWrite } from "./scope";

const cancelledIds = new Set<string>();
const MAX_REMEMBERED = 500;

/** Marks a request as cancelled (also when the cancel arrives before the request is picked up). */
export function cancelRequest(id: string): void {
  cancelledIds.add(id);
  if (cancelledIds.size > MAX_REMEMBERED) cancelledIds.delete(cancelledIds.values().next().value as string);
}

export function isCancelled(id: string): boolean {
  return cancelledIds.has(id);
}

function ctxFor(id: string | undefined): HandlerCtx {
  if (!id) return NO_CTX;
  return {
    cancelled: () => cancelledIds.has(id),
    throwIfCancelled: () => {
      if (cancelledIds.has(id)) throw new Error("The request was cancelled before it was applied.");
    },
  };
}

export async function dispatch(
  req: Pick<BridgeRequest, "tool" | "args"> & { id?: string },
  table: Record<string, Handler> = handlers,
): Promise<{ result: unknown } | { error: string }> {
  const h = table[req.tool];
  if (!h) return { error: `AMark has no UI handler for tool '${req.tool}'.` };
  const ctx = ctxFor(req.id);
  try {
    const args = await canonicalizeArgs(req.args ?? {});
    ctx.throwIfCancelled();
    // Nothing the agent asks for touches AMark's own data, whichever tool and however it is named.
    await assertOutsidePrivateData(req.tool, args);
    // A writing tool aimed at a file the agent may not change is refused before the file is opened.
    preflightAgentWrite(req.tool, args);
    // Handlers read and replace document text: publish what the editors have not reported yet.
    for (const d of useDocuments.getState().docs) flushEditors(d.id);
    return { result: await h(args, ctx) };
  } catch (e) {
    return { error: errorMessage(e) };
  } finally {
    if (req.id) cancelledIds.delete(req.id);
  }
}

/** Start answering bridge requests. Returns the unlisten function. */
export async function startBridge(): Promise<() => void> {
  const [unRequest, unCancel] = await Promise.all([
    bridgeIpc.onRequest((req) => {
      void dispatch(req).then(async (out) => {
        try {
          if ("error" in out) await bridgeIpc.respond(req.id, null, out.error);
          else await bridgeIpc.respond(req.id, out.result);
        } catch (e) {
          console.error("ui bridge respond failed", e);
        }
      });
    }),
    bridgeIpc.onCancel(cancelRequest),
  ]);
  return () => {
    unRequest();
    unCancel();
  };
}
