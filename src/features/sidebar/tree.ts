/** The file tree as a list: what is on screen, and where the arrow keys go. Pure. */
import type { TreeNode } from "../../lib/ipc";

export interface Row {
  node: TreeNode;
  depth: number;
  /** Path of the folder row above it; null at the top level. */
  parent: string | null;
  /** 1-based position among its siblings, and how many there are. */
  pos: number;
  size: number;
}

/** The rows on screen: the children of `root`, and those of every unfolded folder, top to bottom. */
export function visibleRows(root: TreeNode, expanded: ReadonlySet<string>): Row[] {
  const out: Row[] = [];
  const walk = (nodes: TreeNode[], depth: number, parent: string | null) =>
    nodes.forEach((node, i) => {
      out.push({ node, depth, parent, pos: i + 1, size: nodes.length });
      if (node.is_dir && expanded.has(node.path) && node.children) walk(node.children, depth + 1, node.path);
    });
  walk(root.children ?? [], 0, null);
  return out;
}

export type TreeAction = { focus: string } | { expand: string } | { collapse: string } | null;

/** What an arrow key, Home or End does on the row `at`. */
export function treeKey(rows: readonly Row[], at: number, key: string, expanded: ReadonlySet<string>): TreeAction {
  const row = rows[at];
  if (!row) return null;
  const to = (i: number): TreeAction => (rows[i] ? { focus: rows[i]!.node.path } : null);
  const open = row.node.is_dir && expanded.has(row.node.path);
  switch (key) {
    case "ArrowDown":
      return to(at + 1);
    case "ArrowUp":
      return to(at - 1);
    case "Home":
      return to(0);
    case "End":
      return to(rows.length - 1);
    case "ArrowRight":
      if (!row.node.is_dir) return null;
      if (!open) return { expand: row.node.path };
      return rows[at + 1]?.parent === row.node.path ? to(at + 1) : null;
    case "ArrowLeft":
      if (open) return { collapse: row.node.path };
      return row.parent === null ? null : { focus: row.parent };
    default:
      return null;
  }
}

/** The next row after `at` whose name starts with `letter`, going round. */
export function typeAhead(rows: readonly Row[], at: number, letter: string): string | null {
  const l = letter.toLocaleLowerCase();
  for (let step = 1; step <= rows.length; step++) {
    const row = rows[(at + step) % rows.length]!;
    if (row.node.name.toLocaleLowerCase().startsWith(l)) return row.node.path;
  }
  return null;
}
