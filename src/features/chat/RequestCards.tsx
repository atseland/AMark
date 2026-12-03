/**
 * The places a waiting request can stand: the top of the margin, under the page in the Web pane,
 * a popover from the margin's strip, and in focus mode a popover under the title bar's chip. Which
 * one a request is in is decided by `placement.ts`; each place draws its cards only while it is on
 * screen, so a request can never be answered unseen.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";
import { useDismiss } from "../../components/useDismiss";
import { useOverlayGuard } from "../browser/overlay";
import { ApprovalCard } from "./ApprovalCard";
import { headline, partsText } from "./approvalText";
import { PENDING_CARD, showRequest, useRequestPopover, useRequests, type Waiting } from "./requests";
import { useChat } from "./store";
import type { ChatItem } from "./types";

function Cards({ requests }: { requests: readonly Waiting[] }) {
  const respond = useChat((s) => s.respond);
  const activeId = useChat((s) => s.activeId);
  const sessions = useChat((s) => s.sessions);
  const order = requests.map((r) => r.item.approvalId).join(" ");
  // Cards that have just changed places may be under a click aimed at another one.
  const [movedAt, setMovedAt] = useState(0);
  useLayoutEffect(() => setMovedAt(Date.now()), [order]);
  return requests.map(({ sessionId, item }) => (
    <ApprovalCard
      key={`${sessionId}-${item.id}`}
      item={item}
      onRespond={respond}
      movedAt={movedAt}
      from={sessionId === activeId ? undefined : sessions?.find((s) => s.id === sessionId)?.title || "New chat"}
    />
  ));
}

/** The top slot of the margin's lane (board A2). */
export function MarginRequests() {
  const requests = useRequests("margin");
  if (!requests.length) return null;
  return (
    <div className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto p-2.5 pb-0" data-testid="margin-requests">
      <Cards requests={requests} />
    </div>
  );
}

/** Under the page in the Web pane (board A7): next to what the request is about. */
export function WebRequests() {
  const requests = useRequests("web");
  if (!requests.length) return null;
  // Never taller than leaves the page a part of the pane, and it gives way in a low window rather
  // than running out of it: what does not fit scrolls, so no button is ever cut off.
  return (
    <div className="flex max-h-[55%] min-h-0 shrink flex-col gap-2 overflow-y-auto border-t border-line bg-bg p-2.5" data-testid="web-requests">
      <Cards requests={requests} />
    </div>
  );
}

const WIDTH = 340;

interface Spot {
  top: number;
  right: number;
}

/** A popover with the cards, beside (`strip`) or under (`chip`) the button it opens from. */
function RequestPopover({ anchor, from, requests }: { anchor: RefObject<HTMLElement | null>; from: "strip" | "chip"; requests: readonly Waiting[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<Spot | null>(null);
  const close = () => useRequestPopover.setState({ open: false });

  // Native web pages paint above all HTML: while this is open the page gives way to its still image,
  // so the cards can never stand under a page and still take the keys (security review M3).
  useOverlayGuard(true);

  // The anchor moves with the layout (a divider, the lane, the window): the popover follows it frame
  // by frame, and goes when the anchor does. Each card starts its guard again when it has moved.
  useLayoutEffect(() => {
    let last = "";
    const place = () => {
      const el = anchor.current;
      const a = el?.isConnected ? el.getBoundingClientRect() : null;
      if (!a) return close();
      const next: Spot = from === "strip" ? { top: a.top, right: window.innerWidth - a.left + 8 } : { top: a.bottom + 8, right: window.innerWidth - a.right };
      const key = `${Math.round(next.top)},${Math.round(next.right)}`;
      if (key === last) return;
      last = key;
      setSpot(next);
    };
    place();
    let frame = requestAnimationFrame(function follow() {
      place();
      frame = requestAnimationFrame(follow);
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, from]);

  useDismiss(box, anchor, close);

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label="Requests that wait for you"
      data-testid="request-popover"
      data-panel="margin"
      className="no-drag fixed z-[62] flex flex-col gap-2 overflow-y-auto rounded-lg border border-line bg-bg p-2 text-fg shadow-[var(--shadow-pop)]"
      style={{ width: WIDTH, top: spot?.top ?? 0, right: spot?.right ?? 0, maxHeight: `calc(100vh - ${(spot?.top ?? 0) + 36}px)`, visibility: spot ? undefined : "hidden" }}
    >
      <div className="flex justify-end">
        <button
          type="button"
          className="am-btn am-btn-quiet"
          data-testid="request-popover-hide"
          title="Hide this without answering"
          onClick={() => {
            close();
            anchor.current?.focus();
          }}
        >
          Hide
          <Icon name="close" size={12} />
        </button>
      </div>
      <Cards requests={requests} />
    </div>,
    document.body,
  );
}

/** How a marker or the chip says how many wait. */
const waitingWords = (n: number) => (n === 1 ? "Waiting for you: a request of the agent" : `Waiting for you: ${n} requests of the agent`);

/** The strip's marker, filled and named, which opens the cards beside it. */
export function RequestMarker() {
  const requests = useRequests("marker");
  const open = useRequestPopover((s) => s.open);
  const button = useRef<HTMLButtonElement>(null);
  const n = requests.length;
  useEffect(() => {
    if (!n) useRequestPopover.setState({ open: false });
  }, [n]);
  if (!n) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        data-testid="request-marker"
        aria-label={`${waitingWords(n)}. ${open ? "Hide it" : "Show it"}`}
        title={waitingWords(n)}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (open) return useRequestPopover.setState({ open: false });
          void showRequest(requests[0]!.item.approvalId);
        }}
        className="am-marker-wait"
      >
        <Icon name="hourglass" size={16} />
        <span aria-hidden>Wait{n > 1 ? ` ${n}` : ""}</span>
      </button>
      {open && <RequestPopover anchor={button} from="strip" requests={requests} />}
    </>
  );
}

/** Focus mode: the cards hang under the chip (`anchor`), which is all that is left of the window's chrome. */
export function FocusRequests({ anchor }: { anchor: RefObject<HTMLElement | null> }) {
  const requests = useRequests("focus");
  const open = useRequestPopover((s) => s.open);
  const n = requests.length;
  useEffect(() => {
    if (!n) useRequestPopover.setState({ open: false });
  }, [n]);
  useEffect(() => () => useRequestPopover.setState({ open: false }), []);
  return open && n ? <RequestPopover anchor={anchor} from="chip" requests={requests} /> : null;
}

/** Where a waiting card would stand in the transcript: the way to its place, with no answer of its own. */
export function RequestStub({ item }: { item: ChatItem }) {
  return (
    <button
      type="button"
      data-testid="chat-request-stub"
      onClick={() => {
        // Already in sight: only the keyboard moves.
        const here = document.querySelector<HTMLElement>(`${PENDING_CARD}[data-approval="${item.approvalId}"]`);
        if (here) here.focus();
        else void showRequest(item.approvalId);
      }}
      className="am-request !flex-row items-center !gap-1.5 text-left text-[12px]"
    >
      <Icon name="hourglass" size={14} className="shrink-0" />
      <span className="min-w-0 flex-1 break-words">
        <span className="font-semibold">Waiting for you:</span> {partsText(headline(item))}
      </span>
      <span className="shrink-0 underline underline-offset-2">Go to the request</span>
    </button>
  );
}
