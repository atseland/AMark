/**
 * What an approval card says, in plain words. The facts come from the server (`item.card`, see
 * `src-tauri/src/agent/cards.rs`); nothing here decides what may run.
 */
import type { CardData, ChatItem } from "./types";

/** Characters that reorder or hide what stands around them are shown as what they are. */
/**
 * When a waiting card ends, as a card says it: "14:32", "tomorrow at 02:15", or a date. The wait is
 * AMark's, set shorter for an agent that would give up sooner (Gemini), so every card says it.
 */
export function expiresWords(at: number, now: number = Date.now()): string {
  const end = new Date(at);
  const today = new Date(now);
  const time = end.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(end) - day(today)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `tomorrow at ${time}`;
  return `${end.toLocaleDateString([], { day: "numeric", month: "short" })} at ${time}`;
}

export function visible(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

export function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export function fileName(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host || u.protocol;
  } catch {
    return url;
  }
}

export function toolName(name: string | undefined): string {
  return (name ?? "tool").replace(/^mcp__amark__/, "");
}

type Input = Record<string, unknown>;

const asInput = (v: unknown): Input => (v && typeof v === "object" && !Array.isArray(v) ? (v as Input) : {});
const str = (o: Input, k: string): string => (typeof o[k] === "string" ? (o[k] as string) : "");

/** Fields AMark used to add to the stored input of a card (rows written before `card` existed). */
const ADDED = ["resolved_url", "why_asking", "target_tab", "reads_site", "captured_page"];

/** The card of an approval, also for a row stored in the older shape. */
export function cardOf(item: ChatItem): CardData {
  if (item.card) return item.card;
  const o = asInput(item.input);
  const tab = /^(\d+): ?(?:(.*) \((.*)\)|empty tab)$/s.exec(str(o, "target_tab"));
  return {
    ...(str(o, "resolved_url") ? { url: str(o, "resolved_url") } : {}),
    ...(str(o, "why_asking") ? { why: str(o, "why_asking") } : {}),
    ...(str(o, "reads_site") ? { site: str(o, "reads_site") } : {}),
    ...(str(o, "captured_page") ? { capturedPage: str(o, "captured_page") } : {}),
    ...(tab ? { tab: { id: Number(tab[1]), title: tab[2] ?? "", url: tab[3] ?? "" } } : {}),
  };
}

/** The agent's own input, without what AMark added to it. */
export function agentInput(item: ChatItem): unknown {
  if (item.card || item.input === null || typeof item.input !== "object") return item.input;
  return Object.fromEntries(Object.entries(item.input as Input).filter(([k]) => !ADDED.includes(k)));
}

/** A piece of the headline. `strong` is what the call is aimed at; `tab` is a button that shows it. */
export type Part = string | { strong: string; title?: string } | { tab: number };

const ROLE_WORDS: Record<string, string> = { textbox: "text field", searchbox: "search field", combobox: "list", listbox: "list", spinbutton: "number field", img: "image", "": "element" };

export function roleWords(e: NonNullable<CardData["element"]>): string {
  if (e.kind === "password") return "password field";
  return ROLE_WORDS[e.role] ?? e.role;
}

/** Does the card say which element of the page the call goes to? */
export function identified(card: CardData): boolean {
  return card.element?.state === "found";
}

/** A call that goes to an element of the page AMark could not describe: nobody knows what it would do. */
export function unsure(item: ChatItem): boolean {
  return ["browser_click", "browser_type", "browser_select"].includes(toolName(item.name)) && !identified(cardOf(item));
}

/**
 * The element as the card names it: the name the page gives it, the text it shows when that is
 * something else (a page can name a "Delete my account" button "Show details"), and for a link
 * the host it leads to.
 */
function elementParts(card: CardData): Part[] {
  const e = card.element;
  if (!e) return ["an element AMark could not identify"];
  if (e.state === "gone") return ["an element that is no longer on the page"];
  if (e.state !== "found") return ["an element AMark could not identify"];
  const out: Part[] = e.name ? [`the ${roleWords(e)} `, { strong: visible(e.name) }] : [`an unnamed ${roleWords(e)}`];
  if (e.text) out.push(" (shown on the page as ", quoted(e.text, 60), ")");
  if (e.link) out.push(" to ", { strong: visible(e.link.host), title: visible(e.link.url) });
  return out;
}

const inTab = (card: CardData): Part[] => (card.tab ? [" in ", { tab: card.tab.id }] : []);

const quoted = (s: string, max = 80): Part => ({ strong: `“${visible(clip(s, max))}”`, title: visible(s.slice(0, 2000)) });

/** The document a tool names, else "the open document". */
function documentPart(input: Input, key = "path"): Part {
  const p = str(input, key);
  return p.includes("/") || p.includes(".") ? { strong: visible(fileName(p)), title: p } : { strong: "the open document" };
}

export function headline(item: ChatItem): Part[] {
  const card = cardOf(item);
  const input = asInput(item.input);
  const tool = toolName(item.name);
  if (card.site) return ["Let the agent read ", { strong: card.site }, "?"];
  if (card.url) {
    // Letting the agent open a site is letting it read it: the headline says both.
    const to: Part[] = [card.allowTurn ? "Open and read " : "Open ", { strong: hostOf(card.url), title: card.url }];
    if (card.newTab || !card.tab) return [...to, " in a new tab"];
    if (!card.tab.url || card.tab.url === "about:blank") return [...to, " in ", { tab: card.tab.id }, " (empty)"];
    return [...to, " in ", { tab: card.tab.id }, ", replacing ", { strong: visible(card.tab.title.trim() || hostOf(card.tab.url)), title: card.tab.url }];
  }
  if (typeof input.command === "string") return ["Run a command", ...(card.folder ? [" in ", { strong: visible(fileName(card.folder)), title: card.folder } as Part] : [])];
  const file: Part | null = card.file ? { strong: visible(card.file.name), title: card.file.path } : null;
  switch (tool) {
    case "browser_click":
      return ["Click ", ...elementParts(card), ...inTab(card)];
    case "browser_type":
      return [
        "Type ",
        quoted(str(input, "text")),
        " into ",
        ...elementParts(card),
        ...inTab(card),
        ...(input.clear === true ? [", replacing what is there,"] : []),
        ...(input.submit === true ? [" and press Enter"] : []),
      ];
    case "browser_select": {
      // The option the page has for the agent's words, as AMark resolved it: that one is chosen, or none.
      const option = card.element?.option;
      const what: Part[] = option ? ["the option ", quoted(option.label), ...(option.value ? [" (value ", quoted(option.value, 40), ")"] : [])] : [quoted(str(input, "value"))];
      return ["Choose ", ...what, " in ", ...elementParts(card), ...inTab(card)];
    }
    case "browser_press": {
      const on = identified(card) && card.element!.role ? [" with the focus on ", ...elementParts(card)] : [];
      return ["Press ", { strong: visible(str(input, "key")) }, ...inTab(card), ...on];
    }
    case "browser_evaluate":
      return ["Run JavaScript", ...inTab(card)];
    case "browser_open":
    case "browser_navigate":
      return ["Open a page", ...inTab(card)];
    case "Write":
      return card.file ? [card.file.exists ? "Replace the contents of " : "Create ", file!] : ["Write a file"];
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return file ? ["Change ", file] : ["Change a file"];
    case "export_document":
      return ["Export ", documentPart(input), ` to ${str(input, "format").toUpperCase() || "another format"}`];
    case "git_commit":
      return ["Commit ", documentPart(input), " with the message ", quoted(str(input, "message"))];
    case "insert_image":
      return ["Download an image from ", { strong: hostOf(str(input, "source")), title: str(input, "source") }, " into ", documentPart(input)];
    case "accept_change":
      return ["Accept one pending change in ", documentPart(input)];
    case "accept_all":
      return ["Accept every pending change in ", documentPart(input)];
    case "set_baseline":
      return ["Move the review baseline of ", documentPart(input), typeof input.version_id === "number" ? " to a saved version" : " to the current text"];
    case "set_baseline_to_git_ref":
      return ["Move the review baseline of ", documentPart(input), " to git revision ", { strong: visible(str(input, "rev")) }];
    case "WebFetch":
      return ["Fetch a page from ", { strong: hostOf(str(input, "url")), title: str(input, "url") }];
    case "WebSearch":
      return ["Search the web for ", quoted(str(input, "query"))];
    default:
      return ["Use the tool ", { strong: visible(tool) }];
  }
}

export function partsText(parts: Part[]): string {
  return parts.map((p) => (typeof p === "string" ? p : "tab" in p ? `tab ${p.tab}` : p.strong)).join("");
}

/** Text the call carries that the user should read as text: what is run, written or sent. */
export function payload(item: ChatItem): { label: string; text: string; code: boolean } | null {
  const card = cardOf(item);
  const input = asInput(item.input);
  const tool = toolName(item.name);
  if (typeof input.command === "string") return { label: "Command", text: input.command, code: true };
  if (tool === "browser_evaluate") return { label: "JavaScript", text: str(input, "expression"), code: true };
  if (tool === "browser_type" && str(input, "text").length > 80) return { label: "Text", text: str(input, "text"), code: false };
  if (tool === "Write" && !card.file?.diff) return { label: card.file?.exists ? "New contents" : "Contents", text: str(input, "content"), code: false };
  if (tool === "NotebookEdit") return { label: "New cell", text: str(input, "new_source"), code: true };
  if (tool === "WebFetch") return { label: "Address", text: str(input, "url"), code: true };
  if (tool === "git_commit" && str(input, "message").length > 80) return { label: "Message", text: str(input, "message"), code: false };
  return null;
}

/** Sentences under the headline: where it goes and why the user is asked. */
export function context(item: ChatItem): string[] {
  const card = cardOf(item);
  const input = asInput(item.input);
  const out: string[] = [];
  if (typeof input.command === "string" && str(input, "description")) out.push(`The agent describes it as: ${visible(clip(str(input, "description"), 200))}`);
  if (toolName(item.name) === "export_document" && str(input, "output")) out.push(`Writes ${visible(str(input, "output"))}`);
  const tool = toolName(item.name);
  const link = card.element?.link;
  const here = card.tab ? hostOf(card.tab.url) : "this site";
  if (link?.leaves) out.push(`This link leaves ${here}.`);
  if (link?.long) out.push("Its address carries a long path or query, which can be used to send data out.");
  if (tool === "browser_press" && identified(card) && !card.element!.role) out.push("Nothing on the page has the keyboard focus: the key goes to the page itself.");
  if (card.element?.state === "gone") out.push("The call is likely to fail: the page changed after the agent looked at it.");
  if (unsure(item)) out.push("Deny lets the agent look at the page again and ask about what is there now.");
  if (card.why) out.push(`Asking because ${card.why}.`);
  return out;
}

/** The site a navigation card's "Allow" lets the agent read, as its permission will name it. */
export function readsSite(card: CardData): string | null {
  if (!card.url || !card.allowTurn) return null;
  try {
    const u = new URL(card.url);
    return u.origin === "null" ? u.protocol : u.origin;
  } catch {
    return null;
  }
}

/** How long "Always in this chat" lasts: said on the button, since "always" is not what it is. */
export const ALWAYS_LASTS = "until you withdraw it, delete this chat or quit AMark";
/** The same for a card of a chat that is not the shown one: "this chat" would name the wrong one. */
export const alwaysLasts = (otherChat: boolean): string => (otherChat ? ALWAYS_LASTS.replace("this chat", "that chat") : ALWAYS_LASTS);

/** "Reading " for a site card: the tab it is about, or the stored copy. */
export function readsWhat(card: CardData): Part[] | null {
  if (!card.site) return null;
  if (card.capturedPage) return ["Reads the stored capture of ", { strong: visible(card.capturedPage) }];
  if (!card.tab) return null;
  return ["Reads ", { tab: card.tab.id }, card.tab.title.trim() ? `: ${visible(card.tab.title)}` : ""];
}

export type Outcome = {
  /** "denied": the user's own no; "off": not run for another reason. */
  tone: "allowed" | "denied" | "off";
  text: string;
  /** Offer "Withdraw" for this permission. */
  withdraw?: string;
};

/** How an answered card reads once folded into its row. `live`: ids of the chat's current permissions. */
export function outcome(item: ChatItem, live: ReadonlySet<string>): Outcome | null {
  const p = item.permission;
  const active = p && !p.withdrawn && live.has(p.id);
  const card = cardOf(item);
  switch (item.status) {
    case "allowed":
      // A permission on an "allowed" card lasts until the agent finishes its turn.
      if (p) {
        if (active) return { tone: "allowed", text: `Allowed by you: ${p.label}, until the agent finishes`, withdraw: p.id };
        return { tone: "allowed", text: p.withdrawn ? `Allowed by you · ${card.allowTurn ? "reading permission" : "permission"} withdrawn` : "Allowed by you, for that turn" };
      }
      return { tone: "allowed", text: "Allowed by you" };
    case "session":
      if (active) return { tone: "allowed", text: `Allowed by you, always in this chat: ${p.label}`, withdraw: p.id };
      if (p?.withdrawn) return { tone: "allowed", text: "Allowed by you · permission since withdrawn" };
      return { tone: "allowed", text: "Allowed by you · the permission has ended (permissions last until AMark quits)" };
    case "denied":
      return { tone: "denied", text: "Denied by you" };
    case "cancelled":
      return { tone: "off", text: "Not run: the request ended before you answered" };
    case "expired":
      return { tone: "off", text: "Not run: nobody answered in time" };
    default:
      return null;
  }
}

/** The line under a row an earlier permission let run. */
export function earlier(item: ChatItem, live: ReadonlySet<string>): Outcome | null {
  const p = item.permission;
  if (item.kind !== "tool" || !p) return null;
  if (!p.withdrawn && live.has(p.id)) return { tone: "allowed", text: "Allowed by your earlier choice", withdraw: p.id };
  return { tone: "allowed", text: `Allowed by your earlier choice · ${p.withdrawn ? "since withdrawn" : "that permission has ended"}` };
}
