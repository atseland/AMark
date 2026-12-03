import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { activeAgent, modelLabel } from "./agents";
import { pastedImages } from "./compose";
import { useComposer, withPrefill } from "./composerStore";
import { dataUrl } from "./images";
import { answeredBy } from "./itemState";
import { QueuedMessages } from "./Queued";
import { useChat } from "./store";

/** Images and attached text waiting to be sent, each removable. */
function Waiting() {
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
        <div key={a.key} className="flex h-6 max-w-full items-center gap-1 self-end rounded border border-line pr-0 pl-1.5 text-[11.5px] text-muted" title={a.text.slice(0, 500)} data-testid="chat-waiting-attachment">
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

export function Composer() {
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const model = useChat((s) => s.model);
  // Which model "Default" turned out to be: in this chat, else in the last chat that used it.
  const resolved = useChat((s) => {
    const own = s.sessions.find((x) => x.id === s.activeId);
    return own?.model ? "" : answeredBy(own) || answeredBy(s.sessions.find((x) => !x.model && x.lastUsage));
  });
  const setModel = useChat((s) => s.setModel);
  const send = useChat((s) => s.send);
  const interrupt = useChat((s) => s.interrupt);
  const cli = useChat((s) => s.cli);
  const agent = useChat(activeAgent);
  const hasWaiting = useComposer((s) => s.images.length + s.attachments.length > 0);
  const focusWanted = useComposer((s) => s.focusWanted);
  const incoming = useComposer((s) => s.incoming);
  const [text, setText] = useState("");
  /** A message written for the user is in the box: it gets room to be read before it is sent. */
  const [roomy, setRoomy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const busy = status !== "idle";
  const blocked = cli !== null && (!cli.found || !cli.loggedIn);
  const empty = !text.trim() && !hasWaiting;

  useEffect(() => {
    const on = () => ta.current?.focus();
    window.addEventListener("amark:focus-chat", on);
    return () => window.removeEventListener("amark:focus-chat", on);
  }, []);

  useEffect(() => {
    if (!focusWanted) return;
    useComposer.setState({ focusWanted: false });
    // The panel may be coming out of `display: none` in this same pass.
    requestAnimationFrame(() => ta.current?.focus());
  }, [focusWanted]);

  // A message written for the user (a citation to fix): in the box, from its first line, to be sent.
  useEffect(() => {
    if (!incoming.length) return;
    useComposer.getState().accept();
    setRoomy(true);
    setText((now) => withPrefill(now, incoming));
    // The panel may be coming out of `display: none` in this same pass.
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.setSelectionRange(el.value.length, el.value.length);
      el.focus();
      // After the browser has brought the caret into view: back to the first line, to be read.
      requestAnimationFrame(() => (el.scrollTop = 0));
    });
  }, [incoming]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    // Empty: let `rows` decide (the placeholder must not size the box).
    el.style.height = "auto";
    const most = roomy ? Math.max(160, Math.round(window.innerHeight * 0.45)) : 160;
    el.style.maxHeight = `${most}px`;
    if (text) el.style.height = `${Math.min(el.scrollHeight, most)}px`;
    else if (roomy) setRoomy(false);
  }, [text, roomy]);

  const submit = async () => {
    const t = text.trim();
    if (empty || blocked) return;
    setText("");
    const ok = await send(t);
    if (ok) useComposer.getState().noteSent(t);
    else setText(t);
  };

  const placeholder = blocked ? `${agent.product} is not ready (see above)` : busy ? "Write a follow-up: Enter queues it" : "Ask the agent…  Paste or drop images. Shift-Enter for a new line.";

  return (
    <div className="border-t border-line p-2">
      <QueuedMessages
        onEdit={(t) => {
          setText((now) => (now.trim() ? `${t}\n${now}` : t));
          ta.current?.focus();
        }}
      />
      <div className="rounded-md border border-control bg-bg focus-within:border-accent/60">
        <Waiting />
        <textarea
          ref={ta}
          rows={2}
          value={text}
          data-testid="chat-input"
          aria-label="Message to the agent"
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const images = pastedImages([...e.clipboardData.files], e.clipboardData.getData("text/plain"));
            if (images.length === 0) return;
            e.preventDefault();
            void useComposer.getState().addImages(images.map((blob) => ({ blob, name: blob.name || undefined })));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          placeholder={placeholder}
          className="block w-full resize-none bg-transparent px-2.5 pt-2 pb-1 text-[12.5px] outline-none"
        />
        <div className="flex items-center gap-0.5 px-1.5 pb-1">
          <IconButton icon="image" title="Attach an image file" data-testid="chat-attach-image" className="!h-6 !w-6" onClick={() => void useComposer.getState().pickImages()} />
          <IconButton icon="camera" title="Attach a screenshot of the browser panel" data-testid="chat-attach-screenshot" className="!h-6 !w-6" onClick={() => void useComposer.getState().attachScreenshot()} />
          <IconButton
            icon="selection"
            title="Attach the text selected in the editor"
            data-testid="chat-attach-selection"
            className="!h-6 !w-6"
            // Keep the focus (and the visible selection) where it is.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => useComposer.getState().attachSelection()}
          />
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={busy}
            title={model === "default" && resolved ? `Model: ${agent.product}'s default, ${resolved} answered last` : "Model"}
            aria-label="Model"
            data-testid="chat-model"
            className="ml-1 min-h-6 min-w-0 shrink rounded border border-control bg-transparent px-1 py-0.5 text-[11.5px] text-muted"
          >
            {agent.models.map((m) => (
              <option key={m.id} value={m.id}>
                {modelLabel(agent, m.id === "default" && resolved ? `Default (${resolved})` : m.label)}
              </option>
            ))}
          </select>
          {/* Where there is no room for the word it wraps out of sight beside the empty first item,
              rather than being cut to a letter; the Stop button says it as well. */}
          <span className="ml-1 flex h-4 min-w-0 flex-1 flex-wrap overflow-hidden text-[11px] leading-4 text-faint" data-testid="chat-busy-word">
            <span aria-hidden className="h-4 w-0" />
            <span className="whitespace-nowrap">{busy ? (status === "starting" ? "Starting…" : "Working…") : ""}</span>
          </span>
          {busy && !empty && (
            <button type="button" onClick={() => void submit()} title="Send when the agent is done (Enter)" data-testid="chat-queue-add" className="flex h-6 shrink-0 items-center rounded border border-control px-2 text-[12px] hover:bg-hover">
              Queue
            </button>
          )}
          {busy ? (
            <button type="button" onClick={interrupt} title="Stop (Esc)" aria-label="Stop" data-testid="chat-stop" className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded bg-fg text-bg hover:opacity-80">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-current" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={empty || blocked}
              title="Send (Enter)"
              aria-label="Send"
              data-testid="chat-send"
              className="flex h-6 shrink-0 items-center rounded bg-primary px-2.5 text-[12px] font-medium text-primary-fg hover:opacity-90 disabled:opacity-40"
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
