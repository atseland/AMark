import { useState, type FormEvent, type KeyboardEvent } from "react";
import { Icon } from "../../components/Icon";
import { browserIpc, errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { addressParts, isInsecure } from "./address";
import { enterPageWhenShown } from "./pageFocus";
import { isBlankUrl, registerAddressInput } from "./store";

const INSECURE = "Not secure: this page is not encrypted. Others on the network can read it and change it.";

/**
 * The address field. While it is not being edited the host stands out and the rest is muted, and a
 * page over `http:` says "Not secure" (`compact`: the mark alone).
 */
export function AddressBar({ url, failed, compact }: { url: string; failed: boolean; compact: boolean }) {
  const shown = isBlankUrl(url) ? "" : url;
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const parts = !focused && draft === null ? addressParts(shown) : null;
  // A page that never arrived was neither secure nor not.
  const insecure = !failed && draft === null && isInsecure(shown);

  const go = (e: FormEvent) => {
    e.preventDefault();
    const text = (draft ?? shown).trim();
    if (!text) return;
    setDraft(null);
    (document.activeElement as HTMLElement | null)?.blur();
    // The page gets the keyboard, once it is on screen and unless the user has gone elsewhere.
    void browserIpc.navigate(text).then(enterPageWhenShown, (err: unknown) => useUi.getState().notify(errorMessage(err), "error"));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setDraft(null);
      e.currentTarget.blur();
    }
  };

  return (
    <form onSubmit={go} className="min-w-0 flex-1">
      <div className="no-drag ml-1 flex h-7 min-w-0 items-center rounded border border-control bg-bg focus-within:border-accent focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-[var(--focus)]">
        {insecure && (
          <span data-testid="not-secure" id="address-insecure" title={INSECURE} className="flex shrink-0 items-center gap-1 pl-1.5 text-[12px] font-medium whitespace-nowrap text-warning">
            <Icon name="alert" size={13} />
            <span className={compact ? "sr-only" : ""}>Not secure</span>
          </span>
        )}
        <div className="relative h-full min-w-0 flex-1">
          <input
            ref={registerAddressInput}
            value={draft ?? shown}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={(e) => {
              setFocused(true);
              e.currentTarget.select();
            }}
            onBlur={() => {
              setFocused(false);
              setDraft(null);
            }}
            onKeyDown={onKey}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label="Address"
            aria-describedby={insecure ? "address-insecure" : undefined}
            placeholder="Search or enter address"
            className={`h-full w-full min-w-0 bg-transparent px-2 text-[13px] outline-none! ${parts ? "text-transparent" : ""}`}
          />
          {parts && (
            <div aria-hidden data-testid="address-shown" title={shown} className="pointer-events-none absolute inset-0 flex items-center overflow-hidden px-2 text-[13px] whitespace-nowrap">
              {/* A long host loses its beginning, never its end: that is the part that says who it is. */}
              <span data-testid="address-host" className="min-w-0 truncate [direction:rtl]">
                <bdi dir="ltr" className="text-fg">
                  {parts.host}
                </bdi>
              </span>
              <span data-testid="address-rest" className="min-w-0 shrink-[9999] truncate text-muted">
                {parts.rest}
              </span>
            </div>
          )}
        </div>
      </div>
    </form>
  );
}
