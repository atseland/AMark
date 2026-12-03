/* global window, document, MouseEvent, setTimeout */
// Loaded into the app's own webview with AMARK_EVAL: what the step files call from `main_js`.
// Everything here is an in-app DOM event; nothing reaches the operating system.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const all = (sel, text) => [...document.querySelectorAll(sel)].filter((e) => !text || e.textContent.includes(text));

  // A main_js step is given up after 5 s: wait a little less, then fail with what was missing.
  async function until(fn, what, ms = 4600) {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`not found: ${what}`);
      await sleep(40);
    }
  }
  const find = (sel, text) => until(() => all(sel, text)[0], `${sel} ${text ?? ""}`);
  /** The Formatted view on screen (editors of other open tabs stay mounted, hidden). */
  const visibleEditor = () => until(() => all(".ProseMirror").find((e) => e.offsetParent), "a visible editor");

  /** The change card whose tag is `tag` ("A1"). */
  const card = (tag) => until(() => all('[data-testid="change-card"]').find((c) => c.querySelector(".am-tag")?.textContent.trim() === tag), `card ${tag}`);

  window.__m = {
    find: async (sel, text) => (await find(sel, text), "ok"),
    gone: async (sel, text) => (await until(() => !all(sel, text)[0], `gone ${sel}`), "ok"),
    count: async (sel, n) => (await until(() => all(sel).length >= n, `${n} of ${sel}`), "ok"),
    click: async (sel, text) => {
      (await find(sel, text)).click();
      return "ok";
    },
    focus: async (sel) => {
      (await find(sel)).focus();
      return "ok";
    },
    selectCard: async (tag) => {
      (await card(tag)).click();
      return "ok";
    },
    inCard: async (tag, testid) => {
      const c = await card(tag);
      (await until(() => c.querySelector(`[data-testid="${testid}"]`), `${testid} in ${tag}`)).click();
      return "ok";
    },
    focusInCard: async (tag, testid) => {
      const c = await card(tag);
      (await until(() => c.querySelector(`[data-testid="${testid}"]`), `${testid} in ${tag}`)).focus();
      return "ok";
    },
    /**
     * Types `typed` right after `text` in the Formatted view, as the user's own edit. In a
     * background run the window is not key and `user_key` does not reach a contenteditable, so the
     * text goes in through the web view's own editing command.
     */
    typeAfter: async (text, typed) => {
      const editor = await visibleEditor();
      const walker = document.createTreeWalker(editor, 4);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.nodeValue.indexOf(text);
        if (at < 0) continue;
        editor.focus();
        await sleep(120);
        document.getSelection().collapse(node, at + text.length);
        await sleep(150);
        if (!document.execCommand("insertText", false, typed)) throw new Error("the editor did not take the text");
        return "ok";
      }
      throw new Error(`no text: ${text}`);
    },
    /** Opens a folder of the file tree. */
    expand: async (name) => {
      const row = await until(() => all('[role="treeitem"]').find((e) => e.textContent.trim().startsWith(name)), `folder ${name}`);
      if (row.getAttribute("aria-expanded") !== "true") (row.querySelector("button") ?? row).click();
      return "ok";
    },
    /** Scrolls the document back to its start. */
    top: async () => {
      await sleep(250);
      for (let e = (await visibleEditor()).parentElement; e; e = e.parentElement) e.scrollTop = 0;
      return "ok";
    },
    /** Moves the pointer's attention nowhere: drops focus rings before a picture. */
    blur: async () => {
      document.activeElement?.blur();
      document.body.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      return "ok";
    },
    /** For checking a run: the cards, the bar and the toasts as text. */
    report: async () =>
      JSON.stringify({
        cards: all('[data-testid="change-card"], [data-testid="stack-card"]').map((c) => c.innerText),
        bar: all('[data-testid="review-bar"]')[0]?.innerText,
        toasts: all('[data-testid="toasts"]')[0]?.innerText,
        status: document.querySelector("footer")?.innerText,
        size: [window.innerWidth, window.innerHeight],
      }),
  };
})();
