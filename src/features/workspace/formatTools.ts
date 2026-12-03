/** The writing buttons of the formatting bar, in order (board A14). The ones that do not fit go into "More". */
import { formatKey, keysOf } from "../../app/keymap";
import type { FormatCommand } from "../editor/formatCommands";

export interface Tool {
  /** The command in `keymap.json` (its key is the hint). */
  id: string;
  /** What the button shows. */
  label: string;
  /** Its name, for the tooltip, screen readers and the menu. */
  name: string;
  /** A one-letter button, with its look. */
  mark?: string;
}

/** After `heading`, which is a menu of the block styles. Every tool runs the command of its id. */
export const TOOLS: readonly Tool[] = [
  { id: "bold", label: "B", name: "Bold", mark: "font-bold" },
  { id: "italic", label: "I", name: "Italic", mark: "italic" },
  { id: "strikethrough", label: "S", name: "Strikethrough", mark: "line-through" },
  { id: "inline_code", label: "<>", name: "Inline code", mark: "font-mono" },
  { id: "insert_link", label: "Link", name: "Insert link…" },
  { id: "insert_image", label: "Image", name: "Insert image…" },
  { id: "comment_new", label: "Comment", name: "Comment on the selection" },
];

/** Always in "More". */
export const MORE: ReadonlyArray<{ id: string; name: string }> = [
  { id: "ask_agent", name: "Ask the agent about the selection" },
  { id: "quote", name: "Quote" },
  { id: "bullet_list", name: "Bulleted list" },
  { id: "ordered_list", name: "Numbered list" },
  { id: "code_block", name: "Code block" },
];

export const BLOCK_STYLES: ReadonlyArray<{ id: string; name: string }> = [
  { id: "paragraph", name: "Paragraph" },
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ id: `heading_${n}`, name: `Heading ${n}` })),
];

/** The editor command behind a formatting command id; null for the others (link, image, comment). */
export function formatOf(id: string): FormatCommand | null {
  const heading = /^heading_([1-6])$/.exec(id);
  if (heading) return { type: "heading", level: Number(heading[1]) as 1 | 2 | 3 | 4 | 5 | 6 };
  const plain: Record<string, FormatCommand> = {
    bold: { type: "bold" },
    italic: { type: "italic" },
    strikethrough: { type: "strike" },
    inline_code: { type: "code" },
    paragraph: { type: "heading", level: 0 },
    quote: { type: "quote" },
    bullet_list: { type: "bullet" },
    ordered_list: { type: "ordered" },
    code_block: { type: "codeblock" },
  };
  return Object.hasOwn(plain, id) ? plain[id]! : null;
}

export const hint = (id: string): string => {
  const key = keysOf(id)[0];
  return key ? formatKey(key) : "";
};
export const withKey = (name: string, id: string): string => `${name} (${hint(id)})`;
