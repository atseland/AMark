import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ThemePref } from "../lib/ipc";

export function resolveTheme(pref: ThemePref, systemDark: boolean): "light" | "dark" {
  return pref === "system" ? (systemDark ? "dark" : "light") : pref;
}

export function applyTheme(pref: ThemePref): void {
  const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = resolveTheme(pref, dark);
  // Keeps native chrome (title bar, dialogs) in step with an explicit choice; null follows macOS.
  void getCurrentWindow()
    .setTheme(pref === "system" ? null : pref)
    .catch(() => undefined);
}

export function applyZoom(level: number): void {
  void getCurrentWebview()
    .setZoom(level)
    .catch(() => undefined);
}
