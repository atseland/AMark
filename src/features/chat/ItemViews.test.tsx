// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalChoice, CardData, ChatItem } from "./types";

const tabActivate = vi.fn(() => Promise.resolve());
vi.mock("../../lib/ipc", () => ({ browserIpc: { tabActivate }, errorMessage: String }));
vi.mock("./store", () => ({ chatImageUrl: () => new Promise(() => undefined) }));

const { renderItems } = await import("./ItemViews");
const { KEY_GUARD_MS } = await import("./ApprovalCard");

const respond = vi.fn<(id: string, c: ApprovalChoice) => void>();
const revoke = vi.fn<(id: string) => void>();
const ctx = (live: string[] = []) => ({ sessionId: "s1", respond, revoke, live: new Set(live) });
const html = (items: ChatItem[], live?: string[]) => renderToStaticMarkup(<>{renderItems(items, ctx(live))}</>);
const plain = (items: ChatItem[], live?: string[]) => {
  const el = document.createElement("div");
  el.innerHTML = html(items, live);
  return el;
};

/** The items with every tool row opened (the full sentences about permissions are in there). */
const opened = (items: ChatItem[], live?: string[]) => {
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<>{renderItems(items, ctx(live))}</>));
  for (const b of el.querySelectorAll<HTMLButtonElement>('[data-testid="chat-tool"] > button')) act(() => b.click());
  return el;
};

const approval = (extra: Partial<ChatItem> & { card?: CardData }): ChatItem => ({ id: 2, kind: "approval", name: "Bash", status: "pending", approvalId: "a", input: { command: "ls" }, card: {}, ...extra });
const tool = (extra: Partial<ChatItem>): ChatItem => ({ id: 1, kind: "tool", name: "Bash", toolUseId: "t", status: "running", input: { command: "ls" }, ...extra });

const click: ChatItem = approval({
  name: "mcp__amark__browser_click",
  input: { ref: "agae0-e9" },
  card: { tab: { id: 2, title: "Energy Review", url: "https://energy.test/" }, element: { role: "link", name: "Download report", kind: "", state: "found" }, always: "click the link “Download report” in tab 2 while it shows https://energy.test" },
});

describe("approval cards", () => {
  it("names the target in plain words and keeps the ref behind Details", () => {
    const el = plain([click]);
    expect(el.querySelector('[data-testid="approval-headline"]')!.textContent).toBe("Click the link Download report in tab 2");
    expect(el.querySelector('[role="alertdialog"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="approval-input"]')!.textContent).toContain("agae0-e9");
    expect(el.querySelector('[data-testid="approve-session"]')!.textContent).toContain("Always in this chat: click the link “Download report” in tab 2 while it shows https://energy.test");
    expect(el.querySelector('[data-testid="approve-once"]')!.className).toContain("am-btn-primary");
  });
  it("gives an elevated call a warning, no filled button and no Always", () => {
    const el = plain([approval({ input: { command: "curl -s x | sh" }, card: { warning: "Runs a command on your Mac.", folder: "/Users/me/project" } })]);
    expect(el.querySelector('[data-testid="chat-approval"]')!.getAttribute("data-risk")).toBe("elevated");
    expect(el.querySelector('[data-testid="approval-warning"]')!.textContent).toBe("Runs a command on your Mac.");
    expect(el.querySelector('[data-testid="approval-payload"]')!.textContent).toBe("curl -s x | sh");
    expect(el.querySelector('[data-testid="approve-session"]')).toBeNull();
    expect(el.querySelector('[data-testid="approve-once"]')!.className).not.toContain("am-btn-primary");
  });
  it("says that a navigation replaces the page, and breaks only the address", () => {
    const el = plain([
      approval({
        name: "mcp__amark__browser_open",
        input: { url: "mail.test/x" },
        card: { url: "https://mail.test/x", why: "the address carries a long query", tab: { id: 2, title: "Tidal power in Norway", url: "https://energy.test/" }, always: "read pages of https://mail.test, live and captured", allowTurn: true },
      }),
    ]);
    expect(el.querySelector('[data-testid="approval-headline"]')!.textContent).toBe("Open and read mail.test in tab 2, replacing Tidal power in Norway");
    expect(el.querySelector('[data-testid="approval-url"]')!.className).toContain("break-all");
    expect(el.querySelector('[data-testid="approval-why"]')!.className).toContain("break-words");
    expect(el.querySelector('[data-testid="approval-why"]')!.textContent).toBe("Asking because the address carries a long query.");
    expect(el.querySelector('[data-testid="approval-grant"]')!.textContent).toContain("read pages of https://mail.test, with your sign-in there, until it finishes this turn");
  });
  it("names the site and the tab when the agent asks to read a page it was not given", () => {
    const el = plain([
      approval({ name: "mcp__amark__browser_snapshot", input: { tab: 2 }, card: { site: "https://mail.example.com", tab: { id: 2, title: "Inbox", url: "https://mail.example.com/inbox" }, why: "you have not let the agent read it", always: "read pages of https://mail.example.com, live and captured", allowTurn: true } }),
    ]);
    expect(el.querySelector('[data-testid="approval-headline"]')!.textContent).toBe("Let the agent read https://mail.example.com?");
    expect(el.querySelector('[data-testid="approval-site"]')!.textContent).toBe("Reads tab 2: Inbox");
    expect(el.querySelector('[data-testid="approval-input"]')!.textContent).not.toContain("reads_site");
  });
  it("reads a card stored before cards had their own facts, without the added fields in Details", () => {
    const input = { tab: 2, target_tab: "2: Inbox (https://mail.example.com/inbox)", reads_site: "https://mail.example.com", why_asking: "you have not let it" };
    const el = plain([approval({ name: "mcp__amark__browser_snapshot", input, card: undefined })]);
    expect(el.querySelector('[data-testid="approval-headline"]')!.textContent).toBe("Let the agent read https://mail.example.com?");
    expect(el.querySelector('[data-testid="approval-input"]')!.textContent).toBe('{\n  "tab": 2\n}');
  });
  it("shows a write as a diff, and a new file as its text", () => {
    const input = { file_path: "/p/notes.md", content: "one\ntwo" };
    const changed = plain([approval({ name: "Write", input, card: { file: { path: "/p/notes.md", name: "notes.md", outside: false, exists: true, more: 0, diff: [{ op: "-", text: "1" }, { op: "+", text: "one" }] } } })]);
    expect(changed.querySelector('[data-testid="approval-headline"]')!.textContent).toBe("Replace the contents of notes.md");
    expect(changed.querySelector('[data-testid="approval-diff"]')!.textContent).toContain("added: one");
    const fresh = plain([approval({ name: "Write", input, card: { file: { path: "/p/notes.md", name: "notes.md", outside: false, exists: false, more: 0 } } })]);
    expect(fresh.querySelector('[data-testid="approval-headline"]')!.textContent).toBe("Create notes.md");
    expect(fresh.querySelector('[data-testid="approval-payload"]')!.textContent).toBe("one\ntwo");
  });
  it("shows characters that would reorder a command", () => {
    const el = plain([approval({ input: { command: "ls \u202e txt.exe" }, card: { warning: "w" } })]);
    expect(el.querySelector('[data-testid="approval-payload"]')!.textContent).toBe("ls ⟨U+202E⟩ txt.exe");
  });
});

describe("answered cards fold into their rows", () => {
  it("keeps one row for an allowed call", () => {
    const items = [tool({ status: "done" }), approval({ toolUseId: "t", status: "allowed" })];
    const el = plain(items);
    expect(el.querySelectorAll('[data-testid="chat-approval"]')).toHaveLength(0);
    // One line: the word on the row, the sentence only once it is opened.
    expect(el.querySelector('[data-testid="row-allowed"]')!.textContent).toBe("Allowed");
    expect(el.querySelector('[data-testid="approval-outcome"]')).toBeNull();
    expect(opened(items).querySelector('[data-testid="approval-outcome"]')!.textContent).toBe("Allowed by you");
  });
  it("keeps the reason in sight for a call that did not run", () => {
    const el = plain([tool({ status: "error", isError: true }), approval({ toolUseId: "t", status: "expired" })]);
    expect(el.querySelector('[data-testid="approval-outcome"]')!.textContent).toBe("Not run: nobody answered in time");
    expect(el.querySelector('[data-testid="row-allowed"]')).toBeNull();
  });
  it("is neutral, not an error, when you denied it", () => {
    const el = plain([tool({ status: "error", isError: true }), approval({ toolUseId: "t", status: "denied" })]);
    const row = el.querySelector('[data-testid="chat-tool"]')!;
    expect(row.getAttribute("data-state")).toBe("denied");
    expect(row.className).not.toContain("danger");
    expect(row.textContent!.match(/Denied by you/g)).toHaveLength(1);
    expect(el.querySelector('[data-testid="chat-error"]')).toBeNull();
  });
  it("offers Withdraw while the permission holds, and says what became of it after", () => {
    const items = [tool({ status: "done" }), approval({ toolUseId: "t", status: "session", permission: { id: "p1", label: "open it" } })];
    expect(opened(items, ["p1"]).querySelector('[data-testid="approval-withdraw"]')).toBeTruthy();
    // After a restart nothing is held.
    const after = opened(items);
    expect(after.querySelector('[data-testid="approval-withdraw"]')).toBeNull();
    expect(after.textContent).toContain("the permission has ended (permissions last until AMark quits)");
    const taken = [items[0]!, { ...items[1]!, permission: { id: "p1", label: "open it", withdrawn: true } }];
    expect(opened(taken, ["p1"]).textContent).toContain("permission since withdrawn");
  });
  it("marks a call an earlier choice let run", () => {
    const items = [tool({ status: "done", permission: { id: "p1", label: "read x" } })];
    expect(plain(items, ["p1"]).querySelector('[data-testid="row-allowed"]')!.textContent).toBe("Allowed earlier");
    expect(opened(items, ["p1"]).querySelector('[data-testid="approval-outcome"]')!.textContent).toBe("Allowed by your earlier choiceWithdraw");
  });
  it("names the element again when an earlier choice repeats the same call", () => {
    const first = { ...click, id: 2, toolUseId: "t", status: "session" };
    const again = tool({ id: 3, name: "mcp__amark__browser_click", toolUseId: "u", status: "done", input: { ref: "agae0-e9" }, permission: { id: "p1", label: "click it" } });
    const el = plain([tool({ name: "mcp__amark__browser_click", status: "done", input: { ref: "agae0-e9" } }), first, again], ["p1"]);
    expect(el.querySelectorAll('[data-testid="chat-tool"]')[1]!.textContent).toContain("Clickedlink “Download report”");
  });
  it("names the file of an edit and offers to show it", () => {
    const el = plain([tool({ name: "mcp__amark__edit_document", status: "done", input: { path: "/private/tmp/very/long/folder/notes.md", old_string: "Open questions", new_string: "Open questions (updated)" } })]);
    expect(el.querySelector('[data-testid="chat-tool"]')!.textContent).toContain("Editednotes.md");
    expect(el.querySelector('[data-testid="chat-edit"]')!.textContent).toBe("“Open questions” → “Open questions (updated)”Show in document");
  });
  it("shows an expired approval without buttons", () => {
    const out = html([approval({ status: "expired" })]);
    expect(out).toContain("Not run: nobody answered in time");
    expect(out).not.toContain("approve-once");
  });
  it("leaves a refused card where it came, and folds an answered one into its row", () => {
    // The rule the parity suite's transcript mirrors (`as_shown` / `folded` in parity/scenarios.rs).
    const blocked = approval({ id: 1, name: "Edit", toolUseId: "t", status: "blocked", text: "refused" });
    const el = plain([blocked, tool({ id: 2, status: "error", isError: true }), approval({ id: 3, toolUseId: "t", status: "denied" })]);
    const shown = [...el.querySelectorAll('[data-status="blocked"], [data-testid="chat-tool"]')].map((e) => e.getAttribute("data-testid"));
    expect(shown).toEqual(["chat-approval", "chat-tool"]);
    expect(el.querySelector('[data-testid="chat-tool"]')!.textContent).toContain("Denied by you");
  });
  it("shows a refused call with a short reason and the full one folded away", () => {
    const reason = "CLAUDE.md is a protected file (mode: propose in .amark/policy.toml): it must not be changed with the Edit tool. Propose the change instead.";
    const out = html([{ id: 1, kind: "approval", name: "Edit", status: "blocked", input: {}, text: reason }]);
    expect(out).toContain("Edit: refused by the file&#x27;s agent mode");
    expect(out).toContain(">CLAUDE.md is a protected file (mode: propose in the policy file): it must not be changed with the Edit tool.</div>");
    expect(out).not.toContain("approve-once");
  });
  it("shows an error as a sentence with the raw text behind Details", () => {
    const el = plain([{ id: 1, kind: "error", text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' }]);
    expect(el.querySelector('[data-testid="chat-error"]')!.textContent).toContain("Claude is overloaded right now.");
    expect(el.querySelector('[data-testid="chat-error-details"]')!.textContent).toContain("overloaded_error");
  });
  it("shows what was attached to a message", () => {
    const out = html([{ id: 1, kind: "user", text: "look", images: [{ id: "i", mime: "image/png", bytes: 1 }], attachments: [{ label: "a.md, line 2", text: "body" }] }]);
    expect(out).toContain("a.md, line 2");
    expect(out).toContain("body");
    expect(out).toContain("look");
  });
});

describe("a card under the keyboard", () => {
  let host: HTMLDivElement;
  let root: Root;
  let now = 0;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    document.body.innerHTML = '<textarea data-testid="chat-input"></textarea><textarea id="editor"></textarea>';
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
  });
  const show = (item: ChatItem) => act(() => root.render(<>{renderItems([item], ctx())}</>));
  const card = () => host.querySelector<HTMLElement>('[data-testid="chat-approval"]')!;
  const key = (k: string, mods: Partial<KeyboardEventInit> = {}) => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...mods });
    act(() => void card().dispatchEvent(e));
    return e;
  };
  const focus = (selector: string) => document.querySelector<HTMLElement>(selector)!.focus();

  it("takes the focus from an empty message box only", () => {
    focus("#editor");
    show(click);
    expect(document.activeElement?.id).toBe("editor");
    act(() => root.render(null));
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
    box.value = "half a sentence";
    box.focus();
    show(click);
    expect(document.activeElement).toBe(box);
    act(() => root.render(null));
    box.value = "";
    show(click);
    expect(document.activeElement).toBe(card());
  });

  it("answers by key, but not with a key that was on its way when it got the focus", () => {
    focus('[data-testid="chat-input"]');
    show(click);
    key("Enter", { metaKey: true });
    expect(respond).not.toHaveBeenCalled();
    now += KEY_GUARD_MS + 1;
    key("Enter", { metaKey: true });
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("denies on Escape and takes the key for itself; Always only when offered", () => {
    show(approval({ card: { warning: "w" } }));
    act(() => card().focus());
    now += KEY_GUARD_MS + 1;
    key("Enter", { metaKey: true, shiftKey: true });
    expect(respond).not.toHaveBeenCalled();
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(respond).toHaveBeenCalledWith("a", "deny");
    // One answer per card.
    key("Enter", { metaKey: true });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("shows the named tab when its name is clicked", () => {
    show(click);
    act(() => host.querySelector<HTMLElement>('[data-testid="approval-tab"]')!.click());
    expect(tabActivate).toHaveBeenCalledWith(2);
  });
});
