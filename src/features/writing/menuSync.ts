import { ipc } from "../../lib/ipc";
import { isPanelShown, useLayout } from "../../stores/layout";
import { useSettings } from "../../stores/settings";
import { PANEL_IDS } from "../../stores/panelFit";

/** Every check item of the View menu and whether it is on. */
export function menuChecks(): Array<[string, boolean]> {
  const p = useSettings.getState().prefs;
  return [
    ["toggle_focus", p.focus_mode === true],
    ["toggle_typewriter", p.typewriter_mode === true],
    // Checked: on screen (an open panel the window has no room for is not).
    ...PANEL_IDS.map((id): [string, boolean] => [`toggle_${id}`, isPanelShown(id)]),
  ];
}

export function pushMenuChecks(): void {
  for (const [id, on] of menuChecks()) void ipc.setMenuChecked(id, on).catch(() => undefined);
}

/** Keeps the View menu's check marks equal to what is on. Returns the stop function. */
export function startMenuSync(): () => void {
  const state = () => JSON.stringify(menuChecks());
  let last = state();
  pushMenuChecks();
  const check = () => {
    const now = state();
    if (now === last) return;
    last = now;
    pushMenuChecks();
  };
  const stops = [useSettings.subscribe(check), useLayout.subscribe(check)];
  return () => stops.forEach((stop) => stop());
}
