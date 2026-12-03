import { formatKey, mainKey } from "../../app/keymap";
import type { IconName } from "../../components/Icon";
import type { PanelId } from "../../stores/panelFit";

export const PANEL_INFO: Record<PanelId, { name: string; short: string; icon: IconName; command: string }> = {
  sidebar: { name: "Sidebar", short: "sidebar", icon: "sidebar", command: "toggle_sidebar" },
  drawer: { name: "Versions, review and sources", short: "versions & review", icon: "drawer", command: "toggle_drawer" },
  browser: { name: "Browser", short: "browser", icon: "globe", command: "toggle_browser" },
  chat: { name: "Agent chat", short: "agent chat", icon: "chat", command: "toggle_chat" },
};

export const panelShortcut = (id: PanelId): string => formatKey(mainKey(PANEL_INFO[id].command));
