import { useEffect } from "react";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { MenuButton } from "../../components/PopupMenu";
import { useTabStrip } from "../../components/useTabStrip";
import { browserIpc, errorMessage, type BrowserTab } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { dismissPanelCover, newBrowserTab, shownUrl, tabLabel, useTabSpotlight } from "./store";

const report = (e: unknown) => useUi.getState().notify(errorMessage(e), "error");

/** The id of the area the browser tabs control (the page). */
export const BROWSER_PANEL_ID = "browser-slot";

/** What the agent is doing with a tab, in words (tooltip and screen readers). */
export const AGENT_WORDS: Record<NonNullable<BrowserTab["agent"]>, string> = {
  reading: "the agent is reading this tab",
  acting: "the agent is acting in this tab",
  waiting: "the agent is waiting for your answer about this tab",
};

const AGENT_LOOK: Record<NonNullable<BrowserTab["agent"]>, string> = {
  reading: "text-[var(--rv-agent-fg)]",
  acting: "bg-[var(--rv-agent-bg)] text-[var(--rv-agent-fg)] ring-1 ring-[var(--rv-agent)]",
  // "Waiting for you": the warning colour, filled, as on the panel toggles.
  waiting: "bg-warning text-bg",
};

/** The state of a tab as a word beside its title, with a shape of its own where it needs the user. */
function stateWord(t: BrowserTab): { word: string; icon?: "hourglass" | "alert" } | null {
  if (t.agent === "waiting") return { word: "waiting", icon: "hourglass" };
  if (t.failure) return { word: "failed", icon: "alert" };
  if (t.agent) return { word: t.agent };
  return t.needsAuth ? { word: "sign in", icon: "hourglass" } : null;
}

function StateWord({ tab }: { tab: BrowserTab }) {
  const state = stateWord(tab);
  if (!state) return null;
  return (
    <span aria-hidden data-testid="tab-state" className="flex shrink-0 items-center gap-0.5 text-[12px] font-normal text-faint">
      {state.icon && <Icon name={state.icon} size={12} />}
      {state.word}
    </span>
  );
}

/** Takes the page icon's place, so that the strip does not shift when the agent comes and goes. */
function Favicon({ tab }: { tab: BrowserTab }) {
  if (tab.agent) {
    return (
      <span data-testid="agent-mark" data-use={tab.agent} className={`-mx-px flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full ${AGENT_LOOK[tab.agent]}`}>
        <Icon name="agent" size={12} />
      </span>
    );
  }
  if (tab.failure) return <Icon name="alert" size={13} className="shrink-0 text-warning" />;
  if (tab.loading) return <span aria-label="Loading" className="h-3 w-3 shrink-0 animate-spin rounded-full border border-muted border-t-transparent" />;
  // Only `data:` URLs arrive here (the app's CSP allows no remote images).
  if (tab.favicon) return <img src={tab.favicon} alt="" width={13} height={13} className="shrink-0" draggable={false} />;
  return <Icon name="globe" size={13} className="shrink-0" />;
}

/** The tab's number is the one the agent and its approval cards use ("tab 2"). */
export const tabName = (t: BrowserTab) => `Tab ${t.id}: ${tabLabel(t)}`;

/** `flagged`: tabs with notices. */
export function BrowserTabStrip({ tabs, activeTab, flagged }: { tabs: BrowserTab[]; activeTab: number; flagged?: ReadonlySet<number> }) {
  const spotlight = useTabSpotlight();
  const activate = (id: number) => {
    dismissPanelCover();
    void browserIpc.tabActivate(id).catch(report);
  };
  const close = (id: number) => browserIpc.tabClose(id).then(() => undefined, report);
  const keys = tabs.map((t) => String(t.id));
  // The tab the agent is at is brought into view when its mark appears; a waiting one before others.
  const at = (["waiting", "acting", "reading"] as const).map((use) => tabs.find((t) => t.agent === use)).find(Boolean);
  const strip = useTabStrip({ keys, active: String(activeTab), activate: (k) => activate(Number(k)), close: (k) => close(Number(k)), marked: at ? String(at.id) : null });

  // `focusBrowserTab`: the keyboard goes to the tab that was pointed out.
  useEffect(() => {
    if (spotlight.tab !== null) document.getElementById(`browser-tab-${spotlight.tab}`)?.focus();
  }, [spotlight.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="bar min-w-0 gap-1 px-2">
      <div {...strip.listProps} aria-label="Browser tabs" className="no-drag relative flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
        {tabs.map((t) => {
          const key = String(t.id);
          const active = t.id === activeTab;
          const label = tabLabel(t);
          const url = shownUrl(t);
          const notice = flagged?.has(t.id) ?? false;
          const states = [t.failure && "could not be loaded", t.agent && AGENT_WORDS[t.agent], t.needsAuth && "waiting for you to sign in", notice && "has notices"].filter(Boolean) as string[];
          const pointed = spotlight.tab === t.id;
          return (
            <div
              key={t.id}
              role="presentation"
              data-strip-key={key}
              data-closable
              data-spotlight={pointed || undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                if (e.button === 0) activate(t.id);
                if (e.button === 1) void close(t.id);
              }}
              className={`group flex h-7 max-w-[240px] min-w-[min(132px,100%)] items-center rounded pr-0.5 text-[12px] select-none ${
                active ? "bg-bg font-medium text-fg shadow-[0_0_0_1px_var(--line)]" : "text-muted hover:bg-hover hover:text-fg"
              } ${pointed ? "ring-2 ring-[var(--focus)] ring-inset" : ""}`}
            >
              <div
                {...strip.tabProps(key)}
                aria-selected={active}
                id={`browser-tab-${t.id}`}
                aria-controls={BROWSER_PANEL_ID}
                aria-label={[tabName(t), ...states].join(", ")}
                title={[tabName(t), url, ...states.map((s) => s[0]!.toUpperCase() + s.slice(1))].filter(Boolean).join("\n")}
                className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded pr-1 pl-2"
              >
                <Favicon tab={t} />
                <span aria-hidden data-testid="tab-number" className="shrink-0 text-[12px] tabular-nums">
                  {t.id}
                </span>
                <span className="truncate">{label}</span>
                <StateWord tab={t} />
                {notice && (
                  <span data-testid="tab-notice" className="flex shrink-0 text-warning">
                    <Icon name="alert" size={12} />
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label={`Close ${tabName(t)}`}
                title={active ? `Close tab (${formatKey(mainKey("browser_close_tab"))})` : "Close tab"}
                tabIndex={strip.stop === key ? 0 : -1}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={() => void strip.closeTab(key)}
                className={`flex h-6 shrink-0 items-center justify-center overflow-hidden rounded text-muted hover:bg-hover hover:text-fg ${
                  active ? "w-6" : "w-0 opacity-0 group-focus-within:w-6 group-focus-within:opacity-100 group-hover:w-6 group-hover:opacity-100"
                }`}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          );
        })}
      </div>
      {strip.edges.overflow && (
        <MenuButton
          icon="chevronDown"
          title={`All browser tabs (${tabs.length})`}
          testId="all-browser-tabs"
          items={() =>
            tabs.map((t) => ({ key: String(t.id), label: t.agent ? `${tabName(t)} (agent ${t.agent})` : tabName(t), title: shownUrl(t) || undefined, checked: t.id === activeTab, onSelect: () => activate(t.id) }))
          }
        />
      )}
      <IconButton icon="plus" title={`New tab (${formatKey(mainKey("browser_new_tab"))})`} aria-label="New tab" onClick={() => void newBrowserTab()} />
    </div>
  );
}
