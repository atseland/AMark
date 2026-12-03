import { useSyncExternalStore } from "react";
import { currentTheme, type Theme } from "./mermaid";

function subscribe(fn: () => void): () => void {
  const mo = new MutationObserver(fn);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => mo.disconnect();
}

/** The resolved light / dark theme (follows the `data-theme` attribute the app sets). */
export function useResolvedTheme(): Theme {
  return useSyncExternalStore(subscribe, currentTheme, () => "light");
}
