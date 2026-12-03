/** "Comment" in the Formatted view's selection toolbar (Crepe's bar over selected text). */
import type { Crepe } from "@milkdown/crepe";
import { formatKey, mainKey } from "../../app/keymap";
import { beginComment } from "../comments/actions";

// A speech bubble with a plus; filled paths, which the toolbar colours itself.
const COMMENT_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-5 4v-4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 2v11h2v1.84L8.3 16H20V5H4Zm7 2h2v2.5h2.5v2H13V14h-2v-2.5H8.5v-2H11V7Z"/></svg>';

type Toolbar = NonNullable<NonNullable<NonNullable<ConstructorParameters<typeof Crepe>[0]>["featureConfigs"]>["toolbar"]>;
type Builder = Parameters<NonNullable<Toolbar["buildToolbar"]>>[0];

export function addCommentButton(builder: Builder, docId: string): void {
  builder.getGroup("function").addItem("comment", {
    icon: COMMENT_ICON,
    label: "Comment",
    shortcut: formatKey(mainKey("comment_new")),
    active: () => false,
    onRun: () => beginComment(docId),
  });
}
