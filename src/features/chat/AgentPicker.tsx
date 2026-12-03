/** Which agent the new chat talks to. Shown only when there is something to choose. */
import { useEffect, useRef, useState, type RefObject } from "react";
import { agentIpc, errorMessage } from "../../lib/ipc";
import { agentNote, signInAlso, type AgentChoice } from "./agents";
import type { AgentId, AgentInfo, CliStatus } from "./types";

/** What stands between the user and a chat with this agent, as a sentence; null: nothing. */
export function agentTrouble(info: AgentInfo, cli: CliStatus | undefined): string | null {
  if (!cli) return null;
  if (!cli.found) return `Not found. Install it from ${info.installUrl.replace(/^https:\/\//, "")}, then run \`${info.loginCommand}\` in a terminal.`;
  const also = signInAlso(info.id);
  if (cli.refused) return cli.refused;
  if (!cli.loggedIn) return `Not signed in. Run \`${info.loginCommand}\` in a terminal${also ? `, or ${also}` : ""}.`;
  return null;
}

function useStatuses(choices: AgentChoice[]): Partial<Record<AgentId, CliStatus>> {
  const [statuses, setStatuses] = useState<Partial<Record<AgentId, CliStatus>>>({});
  const ids = choices.filter((c) => c.info).map((c) => c.id).join();
  useEffect(() => {
    let alive = true;
    for (const id of ids.split(",").filter(Boolean) as AgentId[]) {
      agentIpc.cliStatus(id).then(
        (s) => alive && setStatuses((all) => ({ ...all, [id]: s })),
        (e) => alive && setStatuses((all) => ({ ...all, [id]: { found: false, path: null, version: null, loggedIn: false, email: null, hint: errorMessage(e) } })),
      );
    }
    return () => {
      alive = false;
    };
  }, [ids]);
  return statuses;
}

/** Closes on Escape and on a click elsewhere; `anchor` gets the focus back. */
export function AgentPicker({ choices, anchor, onPick, onClose }: { choices: AgentChoice[]; anchor: RefObject<HTMLElement | null>; onPick: (agent: AgentId) => void; onClose: () => void }) {
  const statuses = useStatuses(choices);
  const list = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const el = list.current;
    el?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!el?.contains(t) && !anchor.current?.contains(t)) close.current();
    };
    window.addEventListener("mousedown", away, true);
    return () => window.removeEventListener("mousedown", away, true);
  }, [anchor]);

  return (
    <div
      ref={list}
      className="absolute top-[36px] right-2 z-20 w-64 max-w-[calc(100%-16px)] rounded-md border border-line bg-panel py-1 shadow-lg"
      data-testid="chat-agent-picker"
      role="dialog"
      aria-label="New chat with"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
        anchor.current?.focus();
      }}
    >
      <div className="px-3 py-1 text-[11px] text-faint">New chat with</div>
      {choices.map((c) => {
        const cli = statuses[c.id];
        const trouble = c.info ? agentTrouble(c.info, cli) : null;
        const usable = c.info !== null && cli?.found !== false && !cli?.refused;
        return (
          <button
            key={c.id}
            type="button"
            disabled={!usable}
            data-testid={`chat-agent-${c.id}`}
            onClick={() => {
              onClose();
              onPick(c.id);
            }}
            className="block w-full px-3 py-1.5 text-left hover:bg-hover disabled:hover:bg-transparent"
          >
            <span className={`flex items-baseline justify-between gap-2 text-[12.5px] ${usable ? "" : "text-faint"}`}>
              <span>{c.name}</span>
              {(!c.info || agentNote(c.id)) && <span className="text-[11px] text-faint">{c.info ? agentNote(c.id) : "coming"}</span>}
            </span>
            {trouble && <span className="block text-[11.5px] break-words text-warning">{trouble}</span>}
            {!trouble && cli?.note && (
              <span className="block text-[11.5px] break-words text-muted" data-testid={`chat-agent-${c.id}-untested`}>
                {cli.note}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
