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
  return (
    <div className="rounded-md bg-surface text-[12px]" data-testid="chat-queue" data-held={held || undefined}>
      <div role="status" className={held ? "flex items-center gap-1.5 px-2 pt-1.5 text-warning" : "sr-only"}>
        <span className="min-w-0 flex-1">{held ? "Not sent: the last turn did not finish" : "Will send when the agent is done"}</span>
        {held && (
          <button type="button" data-testid="chat-queue-send" onClick={() => void sendQueued(sid)} className="am-btn">
            Send now
          </button>
        )}
      </div>
      <ul className="max-h-24 overflow-y-auto">
        {queue.list.map((m, n) => {
          const extras = m.images.length + m.attachments.length;
          const label = m.text || `${extras} attachment${extras === 1 ? "" : "s"}`;
          return (
            <li key={m.key} className="flex items-center gap-2 py-1 pr-1.5 pl-2" data-testid="chat-queued">
              <span className="shrink-0 font-semibold">Queued {n + 1}</span>
              <span className="min-w-0 flex-1 truncate" title={m.text}>
                {label}
                {m.text && extras > 0 ? ` (+${extras} attached)` : ""}
              </span>
              <button
                type="button"
                data-testid="chat-queue-edit"
                aria-label={`Edit queued message: ${label}`}
                onClick={() => {
                  const taken = unqueue(sid, m.key);
                  if (!taken) return;
                  useComposer.getState().restore(taken);
                  onEdit(taken.text);
                }}
                className="am-btn"
              >
                Edit
              </button>
              <button type="button" aria-label={`Remove queued message: ${label}`} title="Remove" data-testid="chat-queue-remove" onClick={() => unqueue(sid, m.key)} className="am-btn am-btn-icon">
                <Icon name="close" size={12} />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
