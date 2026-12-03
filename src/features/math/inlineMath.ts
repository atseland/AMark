/**
 * Pref `inline_math` (default on): `$x$` is inline maths. Off: single-dollar spans stay plain text
 * (handy for documents full of prices); `$$...$$` display maths always works. The check runs every
 * time the Markdown is parsed, so a changed pref applies the next time a document is loaded.
 */
import { $remark } from "@milkdown/kit/utils";
import { useSettings } from "../../stores/settings";

export const inlineMathEnabled = (): boolean => useSettings.getState().prefs.inline_math !== false;

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function visit(node: MdNode, source: string): void {
  if (!node.children) return;
  node.children = node.children.map((c) => {
    if (c.type === "inlineMath") {
      const s = c.position?.start.offset;
      const e = c.position?.end.offset;
      // `$$x$$` written inline is display maths: keep it.
      if (s != null && e != null && source[s + 1] !== "$") return { type: "text", value: source.slice(s, e) };
    }
    visit(c, source);
    return c;
  });
}

export const inlineMathSwitch = $remark("amarkInlineMathSwitch", () => () => (tree: MdNode, file: { value?: unknown }) => {
  if (inlineMathEnabled()) return;
  if (typeof file.value === "string") visit(tree, file.value);
});
