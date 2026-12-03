/** MCP `insert_image` (registry entry in `src-tauri/src/mcp/registry.rs`). */
import { errorMessage, imageIpc } from "../lib/ipc";
import { imageMarkdown, isRemoteUrl } from "../features/images/links";
import { basename } from "../lib/paths";
import { useDocuments } from "../stores/documents";
import { ensureDoc, insert_text, NO_CTX, resolvePath, str, type Handler } from "./handlers";
import { assertAgentMayWrite } from "./scope";

const insert_image: Handler = async (args, ctx = NO_CTX) => {
  const source = str(args, "source");
  if (!source) throw new Error("source is required: a local image file or an http(s) address.");
  const d = await ensureDoc(str(args, "path"));
  if (!d.path) throw new Error("This document is a draft without a file, so there is no folder to keep the image in. Ask the user to save it first (Cmd-S).");
  ctx.throwIfCancelled();
  // Before anything is copied next to the document: is it one the agent may change at all?
  assertAgentMayWrite(d, "insert_image");
  const remote = isRemoteUrl(source);
  let saved;
  try {
    saved = await imageIpc.import(d.path, remote ? source : resolvePath(source), true);
  } catch (e) {
    throw new Error(`Could not add the image: ${errorMessage(e)}`, { cause: e });
  }
  ctx.throwIfCancelled(); // after the file is copied: the copy stays, but the document is not touched
  const alt = str(args, "alt") ?? basename(saved.path).replace(/\.[^.]+$/, "");
  const link = imageMarkdown(saved.link, alt);
  const position = args.position ?? "end";
  let text = link;
  if (position === "after_line" && typeof args.line === "number") {
    // An image is a block of its own: keep a blank line between it and a neighbouring paragraph.
    const lines = (useDocuments.getState().docs.find((x) => x.id === d.id) ?? d).text.split("\n");
    const prev = lines[args.line - 1];
    const next = lines[args.line];
    text = (prev !== undefined && prev.trim() !== "" ? "\n" : "") + link + (next !== undefined && next.trim() !== "" ? "\n\n" : "");
  }
  const inserted = await insert_text({ path: d.id, text, position, line: args.line, reason: `Insert the image ${alt}` }, ctx);
  // A propose file: the insertion is now a proposal, not a change.
  if (typeof inserted === "string" && inserted.includes("roposal")) return `${inserted} The image file was copied to ${saved.path}.`;
  return `Inserted ${link} (${saved.copied ? "copied to" : "already at"} ${saved.path}).`;
};

export const imageHandlers: Record<string, Handler> = { insert_image };
