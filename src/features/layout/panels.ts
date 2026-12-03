import { formatKey, keysOf } from "../../app/keymap";
import type { PanelId } from "../../stores/layout";

/** `name`: on a switch; `short`: in a sentence; `command`: the one in the View menu. */
export const PANEL_INFO: Record<PanelId, { name: string; short: string; command: string }> = {
  sidebar: { name: "Sidebar", short: "the sidebar", command: "toggle_sidebar" },
  margin: { name: "Margin", short: "the margin", command: "toggle_margin" },
  browser: { name: "Web", short: "the web pane", command: "toggle_browser" },
  chat: { name: "Chat", short: "the chat pane", command: "toggle_chat" },
  sources: { name: "Sources", short: "the sources pane", command: "toggle_sources" },
};

/** " (⌥⌘S)", or nothing for a command without a key. */
export const panelShortcut = (id: PanelId): string => {
  const key = keysOf(PANEL_INFO[id].command)[0];
  return key ? ` (${formatKey(key)})` : "";
};
