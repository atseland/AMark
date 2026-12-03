/** Messages written while the agent works: in sight until they go, and held after a stop or error. */
import { Icon } from "../../components/Icon";
import { useComposer } from "./composerStore";
import { useChat } from "./store";

export function QueuedMessages({ onEdit }: { onEdit: (text: string) => void }) {
  const sid = useChat((s) => s.activeId);
  const queue = useChat((s) => (s.activeId ? s.queues[s.activeId] : undefined));
  const idle = useChat((s) => !s.activeId || (s.statuses[s.activeId] ?? "idle") === "idle");
  const unqueue = useChat((s) => s.unqueue);
  const sendQueued = useChat((s) => s.sendQueued);
  if (!sid || !queue) return null;
  const held = queue.held && idle;
  const small = "min-h-6 shrink-0 rounded px-1.5 text-[11.5px] hover:bg-hover";
  return (
    <div className="mb-1.5 rounded-md border border-line bg-bg text-[12px]" data-testid="chat-queue" data-held={held || undefined}>
      <div role="status" className={`flex items-center gap-1.5 px-2 py-1 ${held ? "text-warning" : "text-muted"}`}>
        <span className="min-w-0 flex-1">{held ? "Not sent: the last turn did not finish" : "Will send when the agent is done"}</span>
        {held && (
          <button type="button" data-testid="chat-queue-send" onClick={() => void sendQueued(sid)} className={`${small} text-accent`}>
            Send now
          </button>
        )}
      </div>
      <ul className="max-h-24 overflow-y-auto">
        {queue.list.map((m) => {
          const extras = m.images.length + m.attachments.length;
          const label = m.text || `${extras} attachment${extras === 1 ? "" : "s"}`;
          return (
            <li key={m.key} className="flex items-center gap-1 border-t border-line py-0.5 pr-1 pl-2" data-testid="chat-queued">
              <span className="min-w-0 flex-1 truncate" title={m.text}>
                {label}
                {m.text && extras > 0 ? ` (+${extras} attached)` : ""}
              </span>
              <button
                type="button"
                data-testid="chat-queue-edit"
                onClick={() => {
                  const taken = unqueue(sid, m.key);
                  if (!taken) return;
                  useComposer.getState().restore(taken);
                  onEdit(taken.text);
                }}
                className={`${small} text-muted`}
              >
                Edit
              </button>
              <button type="button" aria-label={`Remove queued message: ${label}`} data-testid="chat-queue-remove" onClick={() => unqueue(sid, m.key)} className={`${small} flex w-6 items-center justify-center text-faint`}>
                <Icon name="close" size={11} />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
