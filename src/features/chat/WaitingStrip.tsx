/**
 * An agent card waits while the chat is not on screen: said in words in the editor column, where the
 * user is looking. (The badge on the chat toggle is easy to miss, and the window's title is not
 * drawn.) "Show" brings up the chat that waits and goes to its card.
 */
import { Icon } from "../../components/Icon";
import { fitOf, useLayout } from "../../stores/layout";
import { chatBadge } from "./waiting";
import { pendingCount } from "./queue";
import { useChat } from "./store";

const CARD = '[data-testid="chat-panel"] [data-testid="chat-approval"][data-status="pending"]';

/** The card may still be on its way to the screen (the panel mounts, the transcript loads). */
function focusCard(tries: number): void {
  requestAnimationFrame(() => {
    const card = document.querySelector<HTMLElement>(CARD);
    if (card) card.focus();
    else if (tries > 0) focusCard(tries - 1);
  });
}

export async function showWaiting(): Promise<void> {
  const chat = useChat.getState();
  const waits = (id: string | null) => !!id && (chat.pending[id]?.length ?? 0) > 0;
  const which = waits(chat.activeId) ? chat.activeId : (Object.keys(chat.pending).find(waits) ?? null);
  useLayout.getState().setVisible("chat", true);
  if (which && which !== chat.activeId) await chat.select(which);
  focusCard(30);
}

export function WaitingStrip() {
  const count = useChat((s) => pendingCount(s.pending));
  const onScreen = useLayout((s) => fitOf(s).shown.includes("chat"));
  if (count === 0 || onScreen) return null;
  return (
    <button
      type="button"
      data-testid="waiting-strip"
      onClick={() => void showWaiting()}
      title="Show the chat and go to the request"
      className="flex min-h-7 shrink-0 items-center gap-1.5 border-b border-warning bg-warning/10 px-3 py-1 text-left text-[12.5px] text-warning hover:bg-warning/20"
    >
      <Icon name="alert" size={13} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium">{chatBadge(count).label}</span>
      <span className="shrink-0 underline underline-offset-2">Show</span>
    </button>
  );
}
