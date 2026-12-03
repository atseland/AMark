/** The writing buttons of the toolbar, in order. The ones that do not fit go into its "⋯" menu. */
import { formatKey, mainKey } from "../../app/keymap";
import type { IconName } from "../../components/Icon";
import type { FormatCommand } from "../editor/formatCommands";

export interface Tool {
  /** The command in `keymap.json` (its key is the hint). */
  id: string;
  icon: IconName;
  name: string;
}

/** `heading` is a menu of the block styles; every other tool runs the command of its id. */
export const TOOLS: readonly Tool[] = [
  { id: "heading", icon: "heading", name: "Heading" },
  { id: "bold", icon: "bold", name: "Bold" },
  { id: "italic", icon: "italic", name: "Italic" },
  { id: "inline_code", icon: "code", name: "Inline code" },
  { id: "insert_link", icon: "link", name: "Insert link…" },
  { id: "insert_image", icon: "image", name: "Insert image…" },
  { id: "comment_new", icon: "comment", name: "Comment on the selection" },
  { id: "quote", icon: "quote", name: "Quote" },
  { id: "bullet_list", icon: "bullet", name: "Bulleted list" },
  { id: "ordered_list", icon: "ordered", name: "Numbered list" },
  { id: "code_block", icon: "codeblock", name: "Code block" },
];
export const SEPARATORS: readonly number[] = [4, 7];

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

export const hint = (id: string): string => formatKey(mainKey(id));
export const withKey = (name: string, id: string): string => `${name} (${hint(id)})`;
