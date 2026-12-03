/** The agent's program is missing or not signed in: what to do, with the command ready to copy. */
import { useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { browserIpc, errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { activeAgent, agentNote, CLAUDE, signInAlso } from "./agents";
import { useChat } from "./store";

export const LOGIN_COMMAND = CLAUDE.loginCommand;
export const INSTALL_URL = CLAUDE.installUrl;

export function Command({ text, word = "Copy", className = "mt-1" }: { text: string; word?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const code = useRef<HTMLElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      // Leave it selected, so that the keyboard can copy it.
      if (code.current) window.getSelection()?.selectAllChildren(code.current);
      useUi.getState().notify(`Could not copy (${errorMessage(e)}). The command is selected: press ⌘C.`, "error");
    }
  };
  return (
    <div className={`flex items-center gap-1.5 ${className}`}>
      <code ref={code} className="min-w-0 flex-1 rounded bg-[var(--code-bg)] px-2 py-1 font-mono text-[12px] [overflow-wrap:anywhere] select-text">{text}</code>
      <button type="button" data-testid="chat-cli-copy" onClick={() => void copy()} className="am-btn">
        <span role="status">{copied ? "Copied" : word}</span>
      </button>
    </div>
  );
}

export function CliBanner() {
  const cli = useChat((s) => s.cli);
  const checking = useChat((s) => s.checking);
  const rechecked = useChat((s) => s.rechecked);
  const check = useChat((s) => s.checkCli);
  const agent = useChat(activeAgent);
  if (!cli) return null;
  // The version: refused, or untested. The same words for every agent (`provider::version`).
  if (cli.found && (cli.refused || (cli.loggedIn && cli.note))) {
    const refused = Boolean(cli.refused);
    return (
      <div className={`m-3 rounded-md border p-3 text-[12.5px] ${refused ? "border-warning bg-warning/10" : "border-line bg-bg"}`} data-testid="chat-cli-version" data-refused={refused}>
        <div className={`mb-1 flex items-center gap-1.5 font-medium ${refused ? "text-warning" : "text-muted"}`}>
          <Icon name="alert" size={13} />
          {refused ? `This version of ${agent.product} cannot be used` : `${agent.product}: untested version`}
        </div>
        <p className="break-words text-muted">{cli.refused ?? cli.note}</p>
        {refused && (
          <button type="button" data-testid="chat-cli-check" disabled={checking} onClick={() => void check(true)} className="mt-2 min-h-6 rounded border border-control bg-bg px-2 py-0.5 text-[12px] hover:bg-hover disabled:opacity-60">
            {checking ? "Checking…" : "Check again"}
          </button>
        )}
      </div>
    );
  }
  if (cli.found && cli.loggedIn) return null;
  // Our own hints say what the steps below say; anything else is the reason the check failed.
  const reason = cli.hint && !cli.hint.includes(agent.loginCommand) ? cli.hint : null;
  return (
    <div className="m-3 rounded-md border border-warning bg-warning/10 p-3 text-[12.5px]" data-testid="chat-cli-banner">
      <div className="mb-1 flex items-center gap-1.5 font-medium text-warning">
        <Icon name="alert" size={13} />
        {cli.found ? `${agent.product} is not signed in` : `${agent.product} was not found`}
      </div>
      {!cli.found && (
        <p className="text-muted">
          Install it from{" "}
          <button type="button" data-testid="chat-cli-install" onClick={() => void browserIpc.openExternal(agent.installUrl)} className="text-accent underline underline-offset-2">
            {agent.installUrl.replace(/^https:\/\//, "")}
          </button>
          , then sign in. In a terminal:
        </p>
      )}
      {cli.found && <p className="text-muted">Sign in by running this in a terminal:</p>}
      <Command text={agent.loginCommand} />
      {signInAlso(agent.id) && <p className="mt-1 text-muted">Or {signInAlso(agent.id)}.</p>}
      {agentNote(agent.id) && <p className="mt-1 text-muted">{agent.name} support is {agentNote(agent.id)}.</p>}
      {reason && <p className="mt-1 break-words text-muted">{reason}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" data-testid="chat-cli-check" disabled={checking} onClick={() => void check(true)} className="flex min-h-6 items-center gap-1.5 rounded border border-control bg-bg px-2 py-0.5 text-[12px] hover:bg-hover disabled:opacity-60">
          {checking && <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border border-faint border-t-accent" aria-hidden="true" />}
          {checking ? "Checking…" : "Check again"}
        </button>
        <span role="status" className="text-[12px] text-muted" data-testid="chat-cli-result">
          {rechecked && !checking ? (cli.found ? "Still not signed in." : "Still not found.") : ""}
        </span>
      </div>
    </div>
  );
}
