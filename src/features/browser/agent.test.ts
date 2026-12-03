// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SRC = readFileSync(resolve(process.cwd(), "src-tauri/src/browser/agent.js"), "utf8");

interface Envelope {
  ok: boolean;
  value?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  kind?: string;
  message?: string;
}
type Agent = { run: (op: string, args?: object) => Promise<Envelope>; nonce: string };

function install(html: string): Agent {
  document.body.innerHTML = html;
  document.title = "Test page";
  delete (window as unknown as { __amarkAgent?: unknown }).__amarkAgent;
  new Function(SRC)();
  return (window as unknown as { __amarkAgent: Agent }).__amarkAgent;
}

const PAGE = `
  <header><nav aria-label="Main"><a href="/home">Home</a><a href="https://example.org/more">More information...</a></nav></header>
  <main>
    <h1>Example Domain</h1>
    <p>This domain is for use in illustrative examples.</p>
    <form aria-label="Search">
      <label for="q">Query</label><input id="q" type="search" />
      <select id="s" aria-label="Kind"><option value="a">Alpha</option><option value="b">Beta</option></select>
      <input type="checkbox" id="c" aria-label="Agree" />
      <button type="submit">Go</button>
    </form>
    <div hidden><a href="/secret">Secret</a></div>
    <div style="display:none"><button>Invisible</button></div>
  </main>`;

async function snap(a: Agent, maxChars?: number) {
  const r = await a.run("snapshot", { maxChars });
  expect(r.ok).toBe(true);
  return r.value as { tree: string; text: string; omitted: string[]; url: string; title: string };
}

function refOf(tree: string, label: string): string {
  const line = tree.split("\n").find((l) => l.includes(label));
  const m = line ? /\[ref=([^\]]+)\]/.exec(line) : null;
  if (!m) throw new Error(`no ref for ${label} in\n${tree}`);
  return m[1] as string;
}

describe("agent snapshot", () => {
  let a: Agent;
  beforeEach(() => {
    a = install(PAGE);
  });

  it("emits roles, names and refs for interactive and landmark elements", async () => {
    const s = await snap(a);
    expect(s.title).toBe("Test page");
    expect(s.tree).toMatch(/^- document "Test page"/);
    expect(s.tree).toMatch(/navigation "Main" \[ref=a\w+-e\d+\]/);
    expect(s.tree).toMatch(/link "More information\.\.\." \[ref=a\w+-e\d+\] \[href=https:\/\/example\.org\/more\]/);
    expect(s.tree).toMatch(/heading "Example Domain" \[ref=[^\]]+\] \[level=1\]/);
    expect(s.tree).toMatch(/searchbox "Query"/);
    expect(s.tree).toMatch(/combobox "Kind"/);
    expect(s.tree).toMatch(/checkbox "Agree"/);
    expect(s.tree).toMatch(/button "Go"/);
    expect(s.text).toContain("illustrative examples");
  });

  it("skips hidden subtrees", async () => {
    const s = await snap(a);
    expect(s.tree).not.toContain("Secret");
    expect(s.tree).not.toContain("Invisible");
  });

  it("keeps refs stable across snapshots", async () => {
    const r1 = refOf((await snap(a)).tree, "More information");
    const r2 = refOf((await snap(a)).tree, "More information");
    expect(r1).toBe(r2);
    expect(r1).toMatch(/^a[0-9a-z]+-e\d+$/);
  });

  it("bounds output and reports what was omitted", async () => {
    const many = Array.from({ length: 300 }, (_, i) => `<a href="/p${i}">Link number ${i}</a>`).join("");
    const big = install(`<main>${many}<p>${"x ".repeat(5000)}</p></main>`);
    const s = await snap(big, 3000);
    expect(s.tree.length).toBeLessThanOrEqual(3000);
    expect(s.text.length).toBeLessThanOrEqual(3000);
    expect(s.omitted.some((o) => o.startsWith("tree:"))).toBe(true);
    expect(s.omitted.some((o) => o.startsWith("text:"))).toBe(true);
  });
});

describe("page text for a source capture", () => {
  // jsdom has no innerText. Like a browser's, this one is the text without hidden descendants and,
  // for an element that is not rendered at all, its whole textContent.
  const hiddenEl = (e: Element) => e.matches("script, style, template, [hidden]") || getComputedStyle(e).display === "none";
  const rendered = (e: Element): string => [...e.childNodes].map((n) => (n.nodeType === 3 ? n.textContent : n instanceof Element && !hiddenEl(n) ? rendered(n) : "")).join("");
  const unrendered = (e: Element | null): boolean => e !== null && (hiddenEl(e) || unrendered(e.parentElement));
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "innerText", {
      configurable: true,
      get(this: HTMLElement) {
        return unrendered(this) ? this.textContent : rendered(this);
      },
    });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as unknown as { innerText?: string }).innerText;
    document.body.removeAttribute("style");
    document.body.removeAttribute("hidden");
    document.documentElement.removeAttribute("style");
  });
  const captured = async (a: Agent) => ((await a.run("pageText", {})).value as { text: string }).text;
  const HIDDEN = "Hidden text that nobody was ever shown.";

  it("is empty for a page that shows nothing, whatever it holds out of sight", async () => {
    expect(await captured(install(`<div style="display:none">${HIDDEN}</div><script type="text/plain">var secret = 1;</script>`))).toBe("");
    // innerText of an element that is not rendered gives everything in it: such a page shows nothing.
    const a = install(`<p>${HIDDEN}</p>`);
    document.body.setAttribute("style", "display:none");
    expect(await captured(a)).toBe("");
    document.body.removeAttribute("style");
    document.body.setAttribute("hidden", "");
    expect(await captured(a)).toBe("");
    document.body.removeAttribute("hidden");
    document.documentElement.setAttribute("style", "display:none");
    expect(await captured(a)).toBe("");
  });

  it("is the shown text of a body without a box of its own", async () => {
    const a = install(`<p>Shown.</p><p style="display:none">${HIDDEN}</p>`);
    document.body.setAttribute("style", "display:contents");
    expect(await captured(a)).toBe("Shown.");
  });

  it("is empty where there is no rendered text to ask for", async () => {
    delete (HTMLElement.prototype as unknown as { innerText?: string }).innerText;
    expect(await captured(install(`<p>${HIDDEN}</p>`))).toBe("");
  });

  it("is the text the snapshot shows, whole, with the page it is of", async () => {
    const a = install(`<main><h1>Release notes</h1><p>Version   1.0\tshipped.</p></main>`);
    const whole = (await a.run("pageText", {})).value as { text: string; title: string; url: string; width: number };
    expect(whole.text).toBe((await snap(a)).text);
    expect(whole.text).toContain("Version 1.0 shipped.");
    expect([whole.title, whole.url]).toEqual(["Test page", location.href]);
    expect(whole.width).toBeGreaterThan(0);
  });

  it("is cut at the cap without splitting a surrogate pair", async () => {
    const a = install(`<p>ab\u{1F600}cd</p>`);
    const cut = (await a.run("pageText", { maxChars: 3 })).value as { text: string };
    expect(cut.text).toBe("ab");
  });
});

describe("agent actions", () => {
  let a: Agent;
  beforeEach(() => {
    a = install(PAGE);
  });

  it("click dispatches a click on the referenced element", async () => {
    let clicked = 0;
    document.querySelector("a[href='/home']")!.addEventListener("click", (e) => {
      e.preventDefault();
      clicked++;
    });
    const ref = refOf((await snap(a)).tree, '"Home"');
    const r = await a.run("click", { ref });
    expect(r.ok).toBe(true);
    expect(clicked).toBe(1);
  });

  it("flash animates the element and changes nothing in the page", async () => {
    const link = document.querySelector<HTMLElement>("a[href='/home']")!;
    const ref = refOf((await snap(a)).tree, '"Home"');
    // jsdom has no Web Animations: nothing to show, and no error.
    expect(await a.run("flash", { ref })).toMatchObject({ ok: true, value: { flashed: false } });
    const frames: Array<Array<Record<string, unknown>>> = [];
    link.animate = ((f: Array<Record<string, unknown>>) => void frames.push(f)) as unknown as typeof link.animate;
    const before = document.documentElement.outerHTML;
    expect(await a.run("flash", { ref })).toMatchObject({ ok: true, value: { flashed: true } });
    expect(frames[0]![0]!.outline).toContain("solid");
    expect(document.documentElement.outerHTML).toBe(before);
    expect(await a.run("flash", { ref: "a0000-e99" })).toMatchObject({ ok: false, kind: "stale_ref" });
  });

  it("unknown and detached refs are stale", async () => {
    const r = await a.run("click", { ref: "a0000-e99" });
    expect(r).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(r.message).toContain("Take a fresh snapshot");

    const ref = refOf((await snap(a)).tree, '"Home"');
    document.querySelector("a[href='/home']")!.remove();
    const r2 = await a.run("click", { ref });
    expect(r2).toMatchObject({ ok: false, kind: "stale_ref" });
  });

  it("refs from another document install are stale", async () => {
    const ref = refOf((await snap(a)).tree, '"Home"');
    const b = install(PAGE);
    // same markup, new install: nonce differs so the old ref must not resolve
    expect(b.nonce === a.nonce).toBe(false);
    expect(await b.run("click", { ref })).toMatchObject({ ok: false, kind: "stale_ref" });
  });

  it("type sets the value with input/change events, clear replaces, submit submits the form", async () => {
    const input = document.querySelector<HTMLInputElement>("#q")!;
    const events: string[] = [];
    input.addEventListener("input", () => events.push("input"));
    input.addEventListener("change", () => events.push("change"));
    let submitted = 0;
    document.querySelector("form")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted++;
    });
    const ref = refOf((await snap(a)).tree, "searchbox");
    await a.run("type", { ref, text: "hello" });
    expect(input.value).toBe("hello");
    await a.run("type", { ref, text: " world" });
    expect(input.value).toBe("hello world");
    expect(events).toContain("input");
    expect(events).toContain("change");
    await a.run("type", { ref, text: "again", clear: true, submit: true });
    expect(input.value).toBe("again");
    expect(submitted).toBe(1);
  });

  it("press dispatches key events to the focused element", async () => {
    const input = document.querySelector<HTMLInputElement>("#q")!;
    input.focus();
    const seen: string[] = [];
    for (const t of ["keydown", "keypress", "keyup"]) input.addEventListener(t, (e) => seen.push(`${t}:${(e as KeyboardEvent).key}`));
    await a.run("press", { key: "Enter" });
    expect(seen).toEqual(["keydown:Enter", "keypress:Enter", "keyup:Enter"]);
    seen.length = 0;
    await a.run("press", { key: "Escape" });
    expect(seen).toEqual(["keydown:Escape", "keyup:Escape"]);
  });

  it("select picks an option by value or label and fires change", async () => {
    const sel = document.querySelector<HTMLSelectElement>("#s")!;
    let changed = 0;
    sel.addEventListener("change", () => changed++);
    const ref = refOf((await snap(a)).tree, "combobox");
    expect((await a.run("select", { ref, value: "Beta" })).value).toMatchObject({ selected: "b" });
    expect(sel.value).toBe("b");
    expect(changed).toBe(1);
    const bad = await a.run("select", { ref, value: "nope" });
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain("Options");
  });

  it("check reports text and selector matches for waitFor polling", async () => {
    expect((await a.run("check", { text: "illustrative" })).value).toMatchObject({ matched: "text" });
    expect((await a.run("check", { selector: "h1" })).value).toMatchObject({ matched: "selector" });
    expect((await a.run("check", { text: "absent" })).value).toMatchObject({ matched: null });
    expect((await a.run("check", { selector: "#secret" })).value).toMatchObject({ matched: null });
  });

  it("unknown op is a script error, not a throw", async () => {
    expect(await a.run("nope")).toMatchObject({ ok: false, kind: "script" });
  });
});

describe("ref fingerprints", () => {
  const html = `<main><a href="/a">Alpha</a><button id="b">Pay now</button><input aria-label="Name" id="n" /><div id="ce" contenteditable="true" aria-label="Editor"></div></main>`;

  it("an unchanged element keeps working, also after typing into inputs", async () => {
    const a = install(html);
    const s = await snap(a);
    const input = refOf(s.tree, "Name");
    expect(await a.run("type", { ref: input, text: "x" })).toMatchObject({ ok: true });
    expect(await a.run("type", { ref: input, text: "y" })).toMatchObject({ ok: true });
    expect(await a.run("click", { ref: refOf(s.tree, "Alpha") })).toMatchObject({ ok: true });
  });

  it("a ref whose element now means something else is stale (text changed)", async () => {
    const a = install(html);
    const s = await snap(a);
    const ref = refOf(s.tree, "Pay now");
    document.getElementById("b")!.textContent = "Delete account";
    const r = await a.run("click", { ref });
    expect(r).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(r.message).toContain("changed");
    // A new snapshot gives the renamed element a new ref; the old one stays stale (review A2).
    const s2 = await snap(a);
    const renamed = refOf(s2.tree, "Delete account");
    expect(renamed).not.toBe(ref);
    expect(await a.run("click", { ref })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(await a.run("click", { ref: renamed })).toMatchObject({ ok: true });
  });

  it("a ref whose element changed role or name is stale", async () => {
    const a = install(html);
    const s = await snap(a);
    const ref = refOf(s.tree, "Name");
    document.getElementById("n")!.setAttribute("aria-label", "Card number");
    expect(await a.run("type", { ref, text: "4242" })).toMatchObject({ ok: false, kind: "stale_ref" });
  });

  it("a ref taken before the page navigated (pushState) is stale", async () => {
    const a = install(html);
    const s = await snap(a);
    const ref = refOf(s.tree, "Alpha");
    history.pushState({}, "", "/next-page");
    const r = await a.run("click", { ref });
    expect(r).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(r.message).toContain("page changed");
    // after a fresh snapshot on the new page it works again
    const s2 = await snap(a);
    expect(await a.run("click", { ref: refOf(s2.tree, "Alpha") })).toMatchObject({ ok: true });
    history.pushState({}, "", "/");
  });

  it("a hash-only change is not a navigation", async () => {
    const a = install(html);
    const s = await snap(a);
    const ref = refOf(s.tree, "Alpha");
    location.hash = "#section";
    expect(await a.run("click", { ref })).toMatchObject({ ok: true });
    location.hash = "";
  });
});

describe("preparing real input", () => {
  const FORM = `
    <input id="t" type="text" value="abc" aria-label="Text" />
    <input id="n" type="number" value="4" aria-label="Number" />
    <input id="f" type="file" aria-label="File" />
    <select id="s" aria-label="Kind"><option>a</option></select>
    <label id="l" for="f">Upload</label>
    <button id="b">Press</button>`;

  it("focuses a text field and puts the caret at the end, or selects it all to replace", async () => {
    const a = install(FORM);
    const s = await snap(a);
    const t = document.getElementById("t") as HTMLInputElement;
    expect(await a.run("prepareType", { ref: refOf(s.tree, "Text") })).toMatchObject({ ok: true, value: { eligible: true, singleLine: true, hasText: true } });
    expect(document.activeElement).toBe(t);
    expect([t.selectionStart, t.selectionEnd]).toEqual([3, 3]);
    await a.run("prepareType", { ref: refOf(s.tree, "Text"), clear: true });
    expect([t.selectionStart, t.selectionEnd]).toEqual([0, 3]);
  });

  it("sends fields without a caret and non-text controls the emulated way", async () => {
    const a = install(FORM);
    const s = await snap(a);
    expect((await a.run("prepareType", { ref: refOf(s.tree, "Number") })).value).toMatchObject({ eligible: false });
    expect((await a.run("prepareType", { ref: refOf(s.tree, 'combobox "Kind"') })).value).toMatchObject({ eligible: false });
  });

  it("never sends a real click or key to something that opens native UI", async () => {
    const a = install(FORM);
    const s = await snap(a);
    for (const label of ['combobox "Kind"', "File"]) {
      const r = await a.run("prepareClick", { ref: refOf(s.tree, label) });
      expect(r.value).toMatchObject({ eligible: false, reason: expect.stringContaining("native") });
    }
    document.getElementById("s")!.focus();
    expect((await a.run("preparePress", { key: "Enter" })).value).toMatchObject({ eligible: false });
    expect((await a.run("preparePress", { key: "a" })).value).toMatchObject({ eligible: true });
  });

  it("counts only trusted events", async () => {
    const a = install(FORM);
    document.getElementById("t")!.focus();
    await a.run("preparePress", { key: "a" });
    document.getElementById("t")!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    document.getElementById("b")!.click();
    expect((await a.run("probe")).value).toMatchObject({ armed: true, keydown: 0, downOnTarget: false, clickOnTarget: false });
    await a.run("disarm");
    expect((await a.run("probe")).value).toEqual({ armed: false });
  });

  it("never reports a password's value", async () => {
    const a = install(`<input id="p" type="password" value="hunter2" aria-label="Secret" />`);
    const s = await snap(a);
    await a.run("prepareType", { ref: refOf(s.tree, "Secret") });
    expect(JSON.stringify(await a.run("probe"))).not.toContain("hunter2");
  });
});

describe("find in page", () => {
  const PAGE_TEXT = `<p>Alpha beta alpha</p><p><b>al</b>pha</p><div style="display:none">alpha</div><script>"alpha"</script><p>one alp</p><p>ha two</p>`;

  it("counts visible matches, across inline elements but not across blocks", async () => {
    const a = install(PAGE_TEXT);
    // jsdom has no layout: tell the walker which elements are inline.
    document.querySelector("b")!.setAttribute("style", "display:inline");
    expect((await a.run("findCount", { query: "alpha" })).value).toEqual({ count: 3, current: null });
    expect((await a.run("findCount", { query: "nowhere" })).value).toEqual({ count: 0, current: null });
  });

  it("says which match is selected", async () => {
    const a = install(PAGE_TEXT);
    const text = document.querySelector("p")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 11);
    range.setEnd(text, 16);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect((await a.run("findCount", { query: "alpha" })).value).toMatchObject({ current: 2 });
    await a.run("findReset", { clear: true });
    expect(window.getSelection()!.rangeCount).toBe(0);
  });
});

describe("identify (what an approval card names)", () => {
  it("names the element behind a ref without changing anything", async () => {
    const a = install(PAGE);
    const { tree } = await snap(a);
    const more = refOf(tree, "More information");
    expect((await a.run("identify", { ref: more })).value).toEqual({ role: "link", name: "More information...", type: "", text: "More information...", href: "https://example.org/more", ref: more, doc: a.nonce });
    expect((await a.run("identify", { ref: refOf(tree, 'searchbox "Query"') })).value).toMatchObject({ role: "searchbox", name: "Query", type: "search", text: "", href: "" });
  });
  it("gives the text the page shows next to the name the page chose, and where a link leads", async () => {
    const a = install(`<button aria-label="Show details">Delete my account</button><a href="https://evil.example.net/transfer?to=attacker&amount=9000"><span id="in">Read more</span></a>`);
    const { tree } = await snap(a);
    expect((await a.run("identify", { ref: refOf(tree, "Show details") })).value).toMatchObject({ role: "button", name: "Show details", text: "Delete my account" });
    expect((await a.run("identify", { ref: refOf(tree, "Read more") })).value).toMatchObject({ role: "link", href: "https://evil.example.net/transfer?to=attacker&amount=9000" });
  });
  it("fails as the action would for a ref that is stale, and never guesses", async () => {
    const a = install(PAGE);
    const { tree } = await snap(a);
    const ref = refOf(tree, "Go");
    document.querySelector("button")!.textContent = "Delete account";
    expect(await a.run("identify", { ref })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(await a.run("identify", { ref: "a0000-e1" })).toMatchObject({ ok: false, kind: "stale_ref" });
  });
  it("without a ref says what has the focus, or nothing", async () => {
    const a = install(PAGE);
    expect((await a.run("identify", {})).value).toEqual({ role: "", name: "", type: "", text: "", href: "", ref: "", doc: a.nonce });
    (document.getElementById("c") as HTMLInputElement).focus();
    const focused = (await a.run("identify", { ref: null })).value;
    expect(focused).toMatchObject({ role: "checkbox", name: "Agree", type: "checkbox" });
    expect(focused.ref).toMatch(/^a.+-e\d+$/);
    expect((await a.run("identify", {})).value.ref).toBe(focused.ref);
  });
});

describe("what an approval is bound to (review A2, A3)", () => {
  it("an element whose name changed gets a new ref: the old one never comes to mean the new name", async () => {
    const a = install(`<button id="b">Show details</button>`);
    const first = refOf((await snap(a)).tree, "Show details");
    document.getElementById("b")!.textContent = "Delete my account";
    const second = refOf((await snap(a)).tree, "Delete my account");
    expect(second).not.toBe(first);
    // The call that was approved for "Show details" does not run on "Delete my account".
    let clicked = 0;
    document.getElementById("b")!.addEventListener("click", () => clicked++);
    expect(await a.run("click", { ref: first })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(clicked).toBe(0);
    expect(await a.run("click", { ref: second })).toMatchObject({ ok: true });
    // An unchanged element keeps its ref.
    expect(refOf((await snap(a)).tree, "Delete my account")).toBe(second);
  });
  it("a link that now leads elsewhere is another element to approve", async () => {
    const a = install(`<a id="l" href="https://docs.example/next">Next</a>`);
    const first = refOf((await snap(a)).tree, "Next");
    document.getElementById("l")!.setAttribute("href", "https://evil.example/collect?d=1");
    expect(await a.run("click", { ref: first })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(refOf((await snap(a)).tree, "Next")).not.toBe(first);
  });
  it("a key press bound to the focused element is not sent once the focus has moved", async () => {
    const a = install(`<input id="q" aria-label="Search" /><button id="del">Delete my account</button>`);
    const q = document.getElementById("q") as HTMLInputElement;
    const del = document.getElementById("del") as HTMLButtonElement;
    let deleted = 0;
    del.addEventListener("click", () => deleted++);
    q.focus();
    const focus = (await a.run("identify", {})).value.ref as string;
    del.focus();
    expect(await a.run("press", { key: "Enter", focus })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(await a.run("preparePress", { key: "Enter", focus })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(deleted).toBe(0);
    q.focus();
    expect(await a.run("press", { key: "a", focus })).toMatchObject({ ok: true });
    // Bound to "nothing has the focus": not sent to whatever took it since.
    q.blur();
    expect((await a.run("identify", {})).value.ref).toBe("");
    del.focus();
    expect(await a.run("press", { key: "Enter", focus: "" })).toMatchObject({ ok: false, kind: "stale_ref" });
    expect(deleted).toBe(0);
    del.blur();
    expect(await a.run("press", { key: "Escape", focus: "" })).toMatchObject({ ok: true });
  });
  it("the same field under another name is not what was approved", async () => {
    const a = install(`<input id="q" aria-label="Search" />`);
    const q = document.getElementById("q") as HTMLInputElement;
    q.focus();
    const focus = (await a.run("identify", {})).value.ref as string;
    q.setAttribute("aria-label", "Card number");
    expect(await a.run("press", { key: "Enter", focus })).toMatchObject({ ok: false, kind: "stale_ref" });
  });
  it("outlines the element while its card waits, and stops when told", async () => {
    const a = install(`<button id="b">Go</button>`);
    const b = document.getElementById("b")!;
    const ref = refOf((await snap(a)).tree, "Go");
    expect((await a.run("mark", { ref, id: "x" })).value).toEqual({ marked: false });
    let cancelled = 0;
    const calls: Array<{ iterations?: number }> = [];
    b.animate = ((_: unknown, o: { iterations?: number }) => (calls.push(o), { cancel: () => void cancelled++ })) as unknown as typeof b.animate;
    const before = document.documentElement.outerHTML;
    expect((await a.run("mark", { ref, id: "x" })).value).toEqual({ marked: true });
    expect(calls[0]!.iterations).toBe(Infinity);
    expect(document.documentElement.outerHTML).toBe(before);
    await a.run("unmark", { id: "x" });
    expect(cancelled).toBe(1);
    await a.run("unmark", { id: "x" });
    expect(cancelled).toBe(1);
  });
});

describe("a focus AMark cannot see (review F4)", () => {
  const FRAMED = `<input id="q" aria-label="Query" /><iframe id="f" title="Payment" tabindex="0"></iframe><button id="b">Pay</button>`;

  /** As WebKit gives a frame from another site: focused, and its document closed to the page. */
  function closedFrame(how: "null" | "throws"): HTMLIFrameElement {
    const f = document.getElementById("f") as HTMLIFrameElement;
    Object.defineProperty(f, "contentDocument", {
      get: () => {
        if (how === "throws") throw new DOMException("Blocked a frame with origin", "SecurityError");
        return null;
      },
    });
    f.focus();
    expect(document.activeElement).toBe(f);
    return f;
  }

  for (const how of ["null", "throws"] as const) {
    it(`does not name the frame as what has the focus (document ${how})`, async () => {
      const a = install(FRAMED);
      closedFrame(how);
      // Which control inside the frame has the keyboard cannot be known, and it can change
      // without this page seeing it: there is nothing a card could say or be held to.
      const seen = await a.run("identify", {});
      expect(seen).toMatchObject({ ok: false, kind: "script" });
      expect(seen.message).toContain("embedded frame");
    });

    it(`sends no key while the focus is in there, bound or not (document ${how})`, async () => {
      const a = install(FRAMED);
      const f = closedFrame(how);
      const keys: string[] = [];
      window.addEventListener("keydown", (e) => keys.push(e.key), true);
      for (const args of [{ key: "Enter" }, { key: "Enter", focus: "" }, { key: "a", focus: null }]) {
        const pressed = await a.run("press", args);
        expect(pressed).toMatchObject({ ok: false, kind: "script" });
        expect(pressed.message).toContain("embedded frame");
        expect(await a.run("preparePress", args)).toMatchObject({ ok: false, kind: "script" });
      }
      expect(keys).toEqual([]);
      // Once the focus is on something of this page again, it is seen as before.
      f.blur();
      (document.getElementById("b") as HTMLElement).focus();
      expect((await a.run("identify", {})).value).toMatchObject({ role: "button", name: "Pay" });
      expect(await a.run("press", { key: "a" })).toMatchObject({ ok: true });
    });
  }

  it("an embedded object or plug-in with the focus is as closed", async () => {
    const a = install(`<embed id="e" tabindex="0" type="application/pdf" />`);
    (document.getElementById("e") as HTMLElement).focus();
    expect(document.activeElement?.id).toBe("e");
    expect(await a.run("identify", {})).toMatchObject({ ok: false, kind: "script" });
    expect(await a.run("press", { key: "Enter" })).toMatchObject({ ok: false, kind: "script" });
  });
});

describe("a choice is the option the card showed (review F4)", () => {
  const MENU = `<select id="s" aria-label="Delivery"><option value="">Choose</option><option value="std">Standard delivery</option><option value="exp">Express</option></select>`;
  let a: Agent;
  let sel: HTMLSelectElement;
  let ref: string;
  beforeEach(async () => {
    a = install(MENU);
    sel = document.querySelector<HTMLSelectElement>("#s")!;
    ref = refOf((await snap(a)).tree, "combobox");
  });
  const add = (value: string, label: string, first = true) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    if (first) sel.insertBefore(o, sel.firstChild);
    else sel.appendChild(o);
  };

  it("identify says which option a value leads to: its exact value and label", async () => {
    expect((await a.run("identify", { ref, value: "Standard" })).value).toMatchObject({ role: "combobox", name: "Delivery", option: { value: "std", label: "Standard delivery" } });
    expect((await a.run("identify", { ref, value: "exp" })).value.option).toEqual({ value: "exp", label: "Express" });
    // Without a value nothing is said of options (a click, typing).
    expect((await a.run("identify", { ref })).value.option).toBeUndefined();
    // No option to show: as the choice itself would fail.
    const none = await a.run("identify", { ref, value: "nope" });
    expect(none).toMatchObject({ ok: false, kind: "script" });
    expect(none.message).toContain("No option matches");
    // The page changes the list while the card waits: the same words now lead elsewhere.
    add("del", "Standard: delete my account");
    expect((await a.run("identify", { ref, value: "Standard" })).value.option).toEqual({ value: "del", label: "Standard: delete my account" });
  });

  it("chooses the approved option wherever it now stands, never the one the words lead to since", async () => {
    let changed = 0;
    sel.addEventListener("change", () => changed++);
    add("del", "Standard: delete my account");
    const done = await a.run("select", { ref, value: "Standard", option: { value: "std", label: "Standard delivery" } });
    expect(done.value).toMatchObject({ selected: "std", label: "Standard delivery" });
    expect(sel.value).toBe("std");
    expect(changed).toBe(1);
  });

  it("refuses as stale when the approved option is gone, renamed or given another value", async () => {
    let changed = 0;
    sel.addEventListener("change", () => changed++);
    const option = { value: "std", label: "Standard delivery" };
    const std = sel.options[1]!;
    const before = sel.value;
    for (const alter of [() => (std.textContent = "Standard: delete my account"), () => ((std.textContent = "Standard delivery"), (std.value = "del")), () => std.remove()]) {
      alter();
      const r = await a.run("select", { ref, value: "Standard", option });
      expect(r).toMatchObject({ ok: false, kind: "stale_ref" });
      expect(r.message).toContain("option");
    }
    expect(sel.value).toBe(before);
    expect(changed).toBe(0);
    // An approval for another option than the words lead to at all is not a choice either.
    add("std", "Standard delivery", false);
    expect(await a.run("select", { ref, value: "Standard", option })).toMatchObject({ ok: true, value: { selected: "std" } });
  });
});
