/**
 * The message box, wherever it is drawn: under the document (the agent line) or at the foot of the
 * chat in the pane. One draft (kept in the composer store, so it moves with the conversation), one
 * way of sending, one set of keys. Only one of the two is on screen at a time.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { activeAgent } from "./agents";
import { pastedImages } from "./compose";
import { useComposer, withPrefill } from "./composerStore";
import { useChat } from "./store";

/** `max`: the height the box grows to before it scrolls. */
export function useComposerField({ max = 160 }: { max?: number } = {}) {
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const send = useChat((s) => s.send);
  const cli = useChat((s) => s.cli);
  const agent = useChat(activeAgent);
  const hasWaiting = useComposer((s) => s.images.length + s.attachments.length > 0);
  const focusWanted = useComposer((s) => s.focusWanted);
  const incoming = useComposer((s) => s.incoming);
  const text = useComposer((s) => s.draft);
  const setText = useComposer((s) => s.setDraft);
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
    // The panel may be coming onto the screen in this same pass.
    requestAnimationFrame(() => ta.current?.focus());
  }, [focusWanted]);

  // A message written for the user (a citation to fix): in the box, from its first line, to be sent.
  useEffect(() => {
    if (!incoming.length) return;
    useComposer.getState().accept();
    setRoomy(true);
    setText(withPrefill(useComposer.getState().draft, incoming));
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.setSelectionRange(el.value.length, el.value.length);
      el.focus();
      // After the browser has brought the caret into view: back to the first line, to be read.
      requestAnimationFrame(() => (el.scrollTop = 0));
    });
  }, [incoming, setText]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    // Empty: let `rows` decide (the placeholder must not size the box).
    el.style.height = "auto";
    const most = roomy ? Math.max(max, Math.round(window.innerHeight * 0.45)) : max;
    el.style.maxHeight = `${most}px`;
    if (text) el.style.height = `${Math.min(el.scrollHeight, most)}px`;
    else if (roomy) setRoomy(false);
  }, [text, roomy, max]);

  const submit = async () => {
    const t = useComposer.getState().draft.trim();
    if (empty || blocked) return;
    setText("");
    const ok = await send(t);
    if (ok) useComposer.getState().noteSent(t);
    else setText(t);
  };

  /** Everything the text box needs but its look and its placeholder. */
  const field = {
    ref: ta,
    value: text,
    "data-testid": "chat-input",
    "aria-label": "Message to the agent",
    onChange: (e: { target: { value: string } }) => setText(e.target.value),
    onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const images = pastedImages([...e.clipboardData.files], e.clipboardData.getData("text/plain"));
      if (images.length === 0) return;
      e.preventDefault();
      void useComposer.getState().addImages(images.map((blob) => ({ blob, name: blob.name || undefined })));
    },
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void submit();
      }
    },
  };

  /** A queued message taken back into the box, above what is being written. */
  const takeBack = (t: string) => {
    const now = useComposer.getState().draft;
    setText(now.trim() ? `${t}\n${now}` : t);
    ta.current?.focus();
  };

  return { field, text, submit, takeBack, busy, status, blocked, empty, agent };
}
