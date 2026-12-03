/**
 * Focus mode (F8, board A26): only the document, under a slim title line that holds what must not be
 * lost sight of: the file and its save state, a waiting request, the count of open items and the way
 * out. The status line says what is on.
 */
import { useRef } from "react";
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { docTitle, useDocuments } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useSettings } from "../../stores/settings";
import { agentState, agentWords } from "../chat/agentState";
import { pendingCount } from "../chat/queue";
import { FocusRequests } from "../chat/RequestCards";
import { useChat } from "../chat/store";
import { WaitingChip } from "../chat/WaitingChip";
import { useOpenItems } from "../margin/items";
import { useReview } from "../review/store";
import { SAVE_WORDS, saveState } from "../workspace/saveState";
import { leaveFocusMode } from "../writing/modes";

/** Room for the traffic lights, in window points (as in the title bar). */
const LIGHTS = 84;

export function FocusTitle() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const review = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const items = useOpenItems(doc);
  const zoom = useSettings((s) => s.prefs.zoom);
  const chip = useRef<HTMLButtonElement>(null);
  const open = `${items.total} open item${items.total === 1 ? "" : "s"}`;
  return (
    <header data-tauri-drag-region aria-label="Title bar" data-panel="title" data-testid="focus-title" className="flex h-[var(--titlebar-h)] shrink-0 items-center gap-2.5 bg-bg pr-3 text-[12px]" style={{ paddingLeft: LIGHTS / (zoom || 1) }}>
      <span data-tauri-drag-region className="min-w-0 truncate font-mono text-faint">
        {doc ? `${docTitle(doc)} · ${SAVE_WORDS[saveState(doc, review)]}` : "AMark"}
      </span>
      <span data-tauri-drag-region className="h-full flex-1" />
      <WaitingChip ref={chip} />
      <FocusRequests anchor={chip} />
      <button
        type="button"
        data-testid="focus-open-items"
        className="no-drag inline-flex h-6 items-center gap-1.5 rounded-full border border-control px-2.5 font-semibold tabular-nums hover:bg-hover"
        aria-label={`${open}. Leave focus mode and show the margin`}
        title={`${open}. Leave focus mode and show the margin`}
        onClick={() => {
          leaveFocusMode();
          useLayout.getState().setFocus(false);
          useLayout.getState().setVisible("margin", true);
        }}
      >
        <Icon name="plusMinus" size={14} />
        {items.total}
      </button>
      <button type="button" data-testid="focus-leave" className="am-btn no-drag" aria-keyshortcuts={mainKey("toggle_focus")} onClick={() => runCommand("toggle_focus")}>
        Leave focus <kbd className="am-kbd">{formatKey(mainKey("toggle_focus"))}</kbd>
      </button>
    </header>
  );
}

export function FocusStatus() {
  const typewriter = useSettings((s) => s.prefs.typewriter_mode === true);
  const items = useChat((s) => (s.activeId ? s.items[s.activeId] : undefined));
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const cli = useChat((s) => s.cli);
  const requests = useChat((s) => pendingCount(s.pending));
  const key = formatKey(mainKey("toggle_typewriter"));
  return (
    <footer aria-label="Status bar" className="flex h-[var(--status-h)] shrink-0 items-center gap-4 bg-bg px-3 text-[12px] whitespace-nowrap text-faint">
      <span className="min-w-0 truncate" data-testid="focus-status">
        Focus mode ({formatKey(mainKey("toggle_focus"))}) · {typewriter ? `typewriter on (${key}): the line you write stays in the middle` : `typewriter off (${key})`}
      </span>
      <span className="flex-1" />
      <span className="shrink-0" data-testid="status-agent">
        Agent: {agentWords(agentState({ items, status, requests, cli }))}
      </span>
    </footer>
  );
}
