/** A card names a browser tab: clicking the name shows that tab. */
import { browserIpc, errorMessage } from "../../lib/ipc";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { dismissPanelCover } from "../browser/store";

export async function focusTab(tab: number): Promise<void> {
  useLayout.getState().setVisible("browser", true);
  dismissPanelCover();
  try {
    await browserIpc.tabActivate(tab);
  } catch (e) {
    useUi.getState().notify(`Could not show tab ${tab}: ${errorMessage(e)}`, "error");
  }
}
