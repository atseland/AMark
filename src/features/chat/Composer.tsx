import { Icon } from "../../components/Icon";
import { tokenWords } from "../shell/statusText";
import { useComposerField } from "./composerField";
import { useComposer } from "./composerStore";
import { dataUrl } from "./images";
import { formatCost, usageLine } from "./itemState";
import { QueuedMessages } from "./Queued";
import { useChat } from "./store";

/** Images and attached text waiting to be sent, each removable. */
export function Waiting() {
  const images = useComposer((s) => s.images);
  const attachments = useComposer((s) => s.attachments);
  const removeImage = useComposer((s) => s.removeImage);
  const removeAttachment = useComposer((s) => s.removeAttachment);
  if (images.length === 0 && attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-2.5 pt-2" data-testid="chat-waiting">
      {images.map((i) => (
        <div key={i.key} className="relative" data-testid="chat-waiting-image">
          <img src={dataUrl(i)} alt={i.name ?? "image"} title={i.name} className="h-14 max-w-32 rounded border border-line object-cover" />
          <button type="button" aria-label="Remove image" onClick={() => removeImage(i.key)} className="absolute -top-2 -right-2 flex h-6 w-6 items-center justify-center rounded-full">
            <span className="flex h-4 w-4 items-center justify-center rounded-full bg-fg text-bg">
              <Icon name="close" size={10} />
            </span>
          </button>
        </div>
      ))}
      {attachments.map((a) => (
        <div key={a.key} className="flex h-6 max-w-full items-center gap-1 self-end rounded border border-line pr-0 pl-1.5 text-[12px] text-muted" title={a.text.slice(0, 500)} data-testid="chat-waiting-attachment">
          <Icon name="selection" size={12} />
          <span className="truncate">{a.label}</span>
          <button type="button" aria-label="Remove attachment" onClick={() => removeAttachment(a.key)} className="flex h-6 w-6 shrink-0 items-center justify-center text-faint hover:text-fg">
            <Icon name="close" size={10} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** "18.9k tokens · $0.04": the last turn, and what the chat has cost. */
function Usage() {
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const words = [tokenWords(row), row && row.totalCostUsd > 0 ? formatCost(row.totalCostUsd) : ""].filter(Boolean).join(" · ");
  if (!words) return null;
  return (
    <span className="min-w-0 truncate text-[12px] text-faint" data-testid="chat-usage" title={`${usageLine(row)}\nTokens read and written in the last turn, and what this chat has cost so far`}>
      {words}
    </span>
  );
}

/** The message box of the chat in the pane (board A21). */
export function Composer() {
  const interrupt = useChat((s) => s.interrupt);
  const { field, submit, takeBack, busy, blocked, empty, agent } = useComposerField();

  const placeholder = blocked ? `${agent.product} is not ready (see above)` : busy ? "Follow-up (Enter queues it)" : "Write a message";

  return (
    <div className="flex flex-col gap-1.5 border-t border-line p-2.5">
      <QueuedMessages onEdit={takeBack} />
      <div className="am-field rounded-[10px] border border-control bg-bg">
        <Waiting />
        <textarea {...field} rows={2} placeholder={placeholder} title="Enter sends, Shift-Enter starts a new line. Paste or drop images." className="block w-full resize-none bg-transparent px-2.5 pt-2 pb-1 text-[12.5px] outline-none placeholder:text-faint" />
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-2">
          <button type="button" className="am-btn" data-testid="chat-attach-image" title="Attach an image file" onClick={() => void useComposer.getState().pickImages()}>
            Image
          </button>
          <button type="button" className="am-btn" data-testid="chat-attach-screenshot" title="Attach a screenshot of the browser panel" onClick={() => void useComposer.getState().attachScreenshot()}>
            Browser screenshot
          </button>
          <button
            type="button"
            className="am-btn"
            data-testid="chat-attach-selection"
            title="Attach the text selected in the editor"
            // Keep the focus (and the visible selection) where it is.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => useComposer.getState().attachSelection()}
          >
            Selection
          </button>
          <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
            <Usage />
            {busy && !empty && (
              <button type="button" onClick={() => void submit()} title="Send when the agent is done (Enter)" data-testid="chat-queue-add" className="am-btn">
                Queue
              </button>
            )}
            {busy ? (
              <button type="button" onClick={interrupt} title="Stop (Esc)" data-testid="chat-stop" className="am-btn am-btn-primary">
                <Icon name="stop" size={12} />
                Stop
              </button>
            ) : (
              <button type="button" onClick={() => void submit()} disabled={empty || blocked} title="Send (Enter)" data-testid="chat-send" className="am-btn am-btn-primary">
                Send
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
