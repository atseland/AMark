/** What can be done to a file or folder from the tree. */
import { ask } from "@tauri-apps/plugin-dialog";
import { errorMessage, ipc, type TreeNode } from "../../lib/ipc";
import { dirname, isInside, join } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { followMove, prepareMove } from "../git/transfer";
import { useTreeUi } from "./treeStore";

const fail = (what: string, e: unknown) => useUi.getState().notify(`${what}: ${errorMessage(e)}`, "error");

/**
 * Starts naming a new file in `dir`: a row in the tree with a suggested name. Nothing is written
 * until the name is confirmed (`createNamed`), so "never mind" leaves no stray file.
 */
export async function newFile(dir: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const name = i === 0 ? "Untitled.md" : `Untitled ${i + 1}.md`;
    try {
      if ((await ipc.pathKind(join(dir, name))) !== "missing") continue;
    } catch (e) {
      return fail("Could not create file", e);
    }
    useTreeUi.getState().setExpanded(dir, true);
    useTreeUi.getState().create(dir, name);
    return;
  }
  useUi.getState().notify("Could not create file: too many untitled files in this folder", "error");
}

/**
 * Writes the empty file the user has named. Resolves with its path; `"taken"` when something of
 * that name is there already, null when nothing was created (the reason is shown).
 */
export async function createNamed(dir: string, name: string): Promise<string | "taken" | null> {
  const clean = name.trim();
  if (!clean) return null;
  if (clean.includes("/")) {
    useUi.getState().notify("Could not create file: a name cannot contain “/”", "error");
    return "taken";
  }
  const path = join(dir, clean);
  try {
    await ipc.createFile(path, "");
  } catch (e) {
    if ((e as { kind?: string }).kind === "exists") {
      useUi.getState().notify(`Could not create file: “${clean}” already exists`, "error");
      return "taken";
    }
    fail("Could not create file", e);
    return null;
  }
  await useFolder.getState().refreshTree();
  return path;
}

/** Renames in place. Resolves with the path the item has afterwards. */
export async function renameNode(node: Pick<TreeNode, "path" | "name">, name: string): Promise<string> {
  const clean = name.trim();
  if (!clean || clean === node.name) return node.path;
  if (clean.includes("/")) {
    useUi.getState().notify("Could not rename: a name cannot contain “/”", "error");
    return node.path;
  }
  const to = join(dirname(node.path), clean);
  try {
    // Versions, review state, approvals and proposals follow the file (see `history` in Rust).
    await prepareMove(node.path);
    let out = await ipc.renamePath(node.path, to);
    if (out.confirm) {
      const ok = await ask(out.confirm.join("\n\n"), { title: `Rename “${node.name}”?`, kind: "warning", okLabel: "Rename" });
      if (!ok) return node.path;
      out = await ipc.renamePath(node.path, to, true);
    }
    if (!out.done) return node.path;
    await followMove(node.path, to);
    // What the rename could not carry along: it stays until the user has seen it.
    for (const n of out.notes) useUi.getState().notify(n, "info", { keep: true });
    await useFolder.getState().refreshTree();
    return to;
  } catch (e) {
    fail("Could not rename", e);
    return node.path;
  }
}

/** Asks, then moves to the Trash. Resolves true when it is gone. */
export async function trashNode(node: Pick<TreeNode, "path" | "name">): Promise<boolean> {
  const ok = await ask(`Move “${node.name}” to the Trash?`, { title: "Move to Trash", kind: "warning", okLabel: "Move to Trash" });
  if (!ok) return false;
  try {
    // Open documents under the node: persist their latest text first; refuse if that fails.
    const docs = useDocuments.getState();
    const affected = docs.docs.filter((d) => d.path && isInside(node.path, d.path));
    const results = await Promise.all(affected.map((d) => docs.flush(d.id)));
    if (results.some((r) => !r)) {
      useUi.getState().notify(`Not moved to Trash: ${node.name} has unsaved text that could not be saved.`, "error");
      return false;
    }
    await ipc.trashPath(node.path);
    await useDocuments.getState().pathRemoved(node.path);
    await useFolder.getState().refreshTree();
    return true;
  } catch (e) {
    fail("Could not move to Trash", e);
    return false;
  }
}
