import { remarkStringifyOptionsCtx } from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";

interface TextNode {
  type: "text";
  value: string;
}
interface Parent {
  type: string;
  children: unknown[];
}

/** Block containers whose first and last text is not significant whitespace in Markdown. */
const TRIMMED = new Set(["paragraph", "heading", "tableCell"]);

/**
 * remark-stringify keeps a leading space of a heading, paragraph or list item as a character
 * reference (`# &#x20;Title`) because CommonMark would drop it. A stray space typed at the start of
 * a block is never meant to be kept, so it is left out of the file instead. Trailing blanks are
 * dropped for the same reason (they carry no meaning at the end of a block).
 */
export function trimBlockEdges(value: string, parent: Parent | undefined, node: TextNode): string {
  if (!parent || !TRIMMED.has(parent.type)) return value;
  let out = value;
  if (parent.children[0] === node) out = out.replace(/^[ \t]+/, "");
  if (parent.children[parent.children.length - 1] === node) out = out.replace(/[ \t]+$/, "");
  return out;
}

type TextHandler = (node: TextNode, parent: Parent | undefined, state: SafeState, info: unknown) => string;
interface SafeState {
  safe: (value: string, info: unknown) => string;
}

/**
 * Serialiser options for the Formatted view. Chosen so that untouched documents round-trip with
 * the least churn against what people usually write by hand (`-` bullets, `_` emphasis is
 * Milkdown's default and kept).
 */
export function configureMarkdown(ctx: Ctx): void {
  ctx.update(remarkStringifyOptionsCtx, (opts) => {
    const prev = (opts.handlers as { text?: TextHandler } | undefined)?.text;
    const text: TextHandler = (node, parent, state, info) => {
      const trimmed = trimBlockEdges(node.value, parent, node);
      const next = trimmed === node.value ? node : { ...node, value: trimmed };
      return prev ? prev(next, parent, state, info) : state.safe(next.value, info);
    };
    return { ...opts, bullet: "-" as const, handlers: { ...opts.handlers, text } as typeof opts.handlers };
  });
}
