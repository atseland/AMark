/*
 * AMark browser agent script.
 *
 * Installed lazily into an isolated WKContentWorld (`amark-agent`) by `automation.rs`, which prepends
 * this file to every `callAsyncJavaScript` body (installation is idempotent per document). The
 * isolated world shares the DOM with the page but not its JavaScript globals, so pages cannot
 * tamper with `window.__amarkAgent` and we cannot see page variables (use `evaluate`, which runs
 * in the page world).
 *
 * Contract: `window.__amarkAgent.run(op, args)` resolves to
 *   { ok: true, value } | { ok: false, kind: "stale_ref" | "script" | "timeout", message }
 *
 * Refs look like `a<nonce>-e<N>`: <nonce> is random per document, N is a counter. A ref stands for
 * one element *as it was described*: its fingerprint (tag, role, accessible name, a hash of its
 * text, where a link leads, the kind of input) and the page it was taken on (URL without hash + a
 * navigation counter) never change for the life of the ref. An element keeps its ref across
 * snapshots while it still matches; one that was renamed, or whose page navigated (including SPA
 * history changes), gets a new ref from the next snapshot and the old ref is stale. So a ref an
 * approval card described cannot come to mean something else (docs/SECURITY.md). A ref that is
 * unknown (other document / nonce), collected, or detached is stale too.
 *
 * Unit tests: src/features/browser/agent.test.ts (vitest + jsdom).
 */
(function () {
  "use strict";
  if (window.__amarkAgent) return;

  var NONCE = Math.random().toString(36).slice(2, 6);
  var counter = 0;
  /** ref -> WeakRef(element) */
  var refToEl = new Map();
  var elToRef = new WeakMap();
  /** ref -> { fp, page } as of the last snapshot that listed the element */
  var refMeta = new Map();
  var navCounter = 0;
  var lastBase = location.href.split("#")[0];

  var STALE = "Take a fresh snapshot";

  function fail(kind, message) {
    var e = new Error(message);
    e.kind = kind;
    return e;
  }

  // ---------------------------------------------------------------- helpers

  function collapse(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  }

  function clip(s, n) {
    s = collapse(s);
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  function quote(s) {
    return JSON.stringify(s);
  }

  function isHidden(el) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    if (el.tagName === "INPUT" && el.type === "hidden") return true;
    var cs;
    try {
      cs = window.getComputedStyle(el);
    } catch (e) {
      return false;
    }
    return cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse";
  }

  var INPUT_ROLE = {
    button: "button",
    submit: "button",
    reset: "button",
    image: "button",
    checkbox: "checkbox",
    radio: "radio",
    range: "slider",
    number: "spinbutton",
    search: "searchbox",
    email: "textbox",
    tel: "textbox",
    url: "textbox",
    text: "textbox",
    password: "textbox",
    file: "button",
    color: "button",
    date: "textbox",
    "datetime-local": "textbox",
    month: "textbox",
    time: "textbox",
    week: "textbox",
  };

  var TAG_ROLE = {
    A: function (el) {
      return el.hasAttribute("href") ? "link" : null;
    },
    BUTTON: function () {
      return "button";
    },
    SELECT: function (el) {
      return el.multiple || el.size > 1 ? "listbox" : "combobox";
    },
    TEXTAREA: function () {
      return "textbox";
    },
    INPUT: function (el) {
      return INPUT_ROLE[(el.type || "text").toLowerCase()] || "textbox";
    },
    SUMMARY: function () {
      return "button";
    },
    OPTION: function () {
      return "option";
    },
    IMG: function (el) {
      return el.getAttribute("alt") === "" ? null : "img";
    },
    H1: function () {
      return "heading";
    },
    H2: function () {
      return "heading";
    },
    H3: function () {
      return "heading";
    },
    H4: function () {
      return "heading";
    },
    H5: function () {
      return "heading";
    },
    H6: function () {
      return "heading";
    },
    NAV: function () {
      return "navigation";
    },
    MAIN: function () {
      return "main";
    },
    HEADER: function (el) {
      return el.closest("article,section,main,aside,nav") ? null : "banner";
    },
    FOOTER: function (el) {
      return el.closest("article,section,main,aside,nav") ? null : "contentinfo";
    },
    ASIDE: function () {
      return "complementary";
    },
    FORM: function (el) {
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || el.getAttribute("name") ? "form" : null;
    },
    SECTION: function (el) {
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : null;
    },
    UL: function () {
      return "list";
    },
    OL: function () {
      return "list";
    },
    LI: function () {
      return "listitem";
    },
    TABLE: function () {
      return "table";
    },
    DIALOG: function () {
      return "dialog";
    },
    P: function () {
      return "paragraph";
    },
    ARTICLE: function () {
      return "article";
    },
  };

  var INTERACTIVE = {
    link: 1,
    button: 1,
    textbox: 1,
    searchbox: 1,
    spinbutton: 1,
    checkbox: 1,
    radio: 1,
    switch: 1,
    slider: 1,
    combobox: 1,
    listbox: 1,
    option: 1,
    tab: 1,
    menuitem: 1,
    menuitemcheckbox: 1,
    menuitemradio: 1,
    treeitem: 1,
  };
  var LANDMARK = { navigation: 1, main: 1, banner: 1, contentinfo: 1, complementary: 1, form: 1, region: 1, search: 1, dialog: 1 };

  function roleOf(el) {
    var explicit = el.getAttribute("role");
    if (explicit) {
      var r = explicit.split(/\s+/)[0].toLowerCase();
      if (r && r !== "none" && r !== "presentation") return r;
    }
    var fn = TAG_ROLE[el.tagName];
    var role = fn ? fn(el) : null;
    if (!role && el.isContentEditable && el.getAttribute("contenteditable") !== "inherit") role = "textbox";
    return role;
  }

  function labelledBy(el) {
    var ids = el.getAttribute("aria-labelledby");
    if (!ids) return "";
    var doc = el.ownerDocument;
    return collapse(
      ids
        .split(/\s+/)
        .map(function (id) {
          var t = doc.getElementById(id);
          return t ? t.textContent : "";
        })
        .join(" "),
    );
  }

  function textOf(el) {
    return collapse(el.innerText !== undefined && el.innerText !== "" ? el.innerText : el.textContent);
  }

  function nameOf(el, role) {
    var n = el.getAttribute("aria-label");
    if (n && collapse(n)) return clip(n, 120);
    n = labelledBy(el);
    if (n) return clip(n, 120);
    var tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      var labels = el.labels;
      if (labels && labels.length) {
        n = collapse(Array.prototype.map.call(labels, function (l) { return l.textContent; }).join(" "));
        if (n) return clip(n, 120);
      }
      var type = (el.type || "").toLowerCase();
      if (tag === "INPUT" && (type === "submit" || type === "button" || type === "reset")) {
        return clip(el.value || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : ""), 120);
      }
      if (tag === "INPUT" && type === "image") return clip(el.getAttribute("alt") || el.title || "", 120);
      n = el.getAttribute("placeholder") || el.title || "";
      return clip(n, 120);
    }
    if (tag === "IMG") return clip(el.getAttribute("alt") || el.title || "", 120);
    if (role === "heading" || role === "generic" || role === "link" || role === "button" || role === "option" || role === "tab" || role === "menuitem" || role === "switch" || role === "checkbox" || role === "radio") {
      n = textOf(el);
      if (n) return clip(n, 120);
      var img = el.querySelector("img[alt]");
      if (img && img.getAttribute("alt")) return clip(img.getAttribute("alt"), 120);
      var svgTitle = el.querySelector("svg title");
      if (svgTitle) return clip(svgTitle.textContent, 120);
      return clip(el.title || "", 120);
    }
    n = el.getAttribute("title");
    return n ? clip(n, 120) : "";
  }

  /** Identifies the current page: its URL (without the hash) and how often that URL changed. */
  function pageId() {
    var base = location.href.split("#")[0];
    if (base !== lastBase) {
      lastBase = base;
      navCounter += 1;
    }
    return base + "|" + navCounter;
  }

  function textHash(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function isEditable(el) {
    return el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
  }

  /** Where activating `el` leads when it is (in) a link: the absolute address, else "". */
  function linkOf(el) {
    var a = typeof el.closest === "function" ? el.closest("a[href],area[href]") : null;
    return a ? String(a.href || a.getAttribute("href") || "") : "";
  }

  /** What the agent saw, and what an approval card says: tag, role, accessible name, (for
   * non-editable elements) a short text hash, the link target and the kind of input. */
  function fingerprint(el) {
    var role = roleOf(el) || "";
    var kind = el.tagName === "INPUT" ? String(el.type || "").toLowerCase() : "";
    return el.tagName + "|" + role + "|" + nameOf(el, role) + "|" + (isEditable(el) ? "" : textHash(clip(textOf(el), 200))) + "|" + linkOf(el) + "|" + kind;
  }

  /** The ref of `el` as it is now. An element that no longer matches what its ref stood for gets
   * a new one; the old ref is dropped, never re-described. */
  function refFor(el) {
    var ref = elToRef.get(el);
    var now = { fp: fingerprint(el), page: pageId() };
    var meta = ref ? refMeta.get(ref) : null;
    if (ref && (!meta || meta.fp !== now.fp || meta.page !== now.page)) {
      refToEl.delete(ref);
      refMeta.delete(ref);
      ref = null;
    }
    if (!ref) {
      counter += 1;
      ref = "a" + NONCE + "-e" + counter;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
      refMeta.set(ref, now);
    }
    return ref;
  }

  function resolve(ref) {
    var wr = typeof ref === "string" ? refToEl.get(ref) : undefined;
    var el = wr ? wr.deref() : undefined;
    if (!el || !el.isConnected) throw fail("stale_ref", "Unknown or stale ref " + quote(String(ref)) + ". " + STALE + ".");
    var meta = refMeta.get(ref);
    if (meta) {
      if (meta.page !== pageId()) throw fail("stale_ref", "The page changed since ref " + quote(String(ref)) + " was taken. " + STALE + ".");
      if (fingerprint(el) !== meta.fp) throw fail("stale_ref", "The element behind ref " + quote(String(ref)) + " changed since the snapshot. " + STALE + ".");
    }
    return el;
  }

  // --------------------------------------------------------------- snapshot

  function tidy(s) {
    return String(s).replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
  }

  /** The page's text as a snapshot gives it: the visible text, else (none, or a document without
   * `innerText`, such as SVG or XML) all of its text. Not evidence of what the page showed. */
  function readableText(body) {
    var full;
    try {
      full = body.innerText !== undefined && body.innerText !== "" ? body.innerText : body.textContent || "";
    } catch (e) {
      full = body.textContent || "";
    }
    return tidy(full);
  }

  /** What a source capture holds: only text the page shows. Quotes are verified against it, so
   * there is no falling back to `textContent`: a page that shows nothing has no text. */
  function shownText(body) {
    var root = document.documentElement;
    var display = function (el) {
      return getComputedStyle(el).display;
    };
    // `innerText` of an element that is not rendered is its `textContent`, hidden text and all.
    if (!root || display(root) === "none" || display(body) === "none") return "";
    // Without a box of its own the body is not "rendered" either, though its content is: ask the root.
    var from = display(body) === "contents" ? root : body;
    return typeof from.innerText === "string" ? tidy(from.innerText) : "";
  }

  /** The whole shown text with the page it is of, for a source capture. */
  function pageText(o) {
    var max = (o && o.maxChars) || 2000000;
    var body = document.body || document.documentElement;
    var text = body ? shownText(body) : "";
    if (text.length > max) {
      // Never half a surrogate pair.
      var last = text.charCodeAt(max - 1);
      text = text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
    }
    return { url: location.href, title: document.title, text: text, width: window.innerWidth, height: window.innerHeight };
  }

  function snapshot(opts) {
    opts = opts || {};
    var maxChars = Math.max(500, opts.maxChars || 40000);
    var treeBudget = Math.floor(maxChars * 0.7);
    var textBudget = maxChars - treeBudget;
    var lines = [];
    var used = 0;
    var dropped = 0;
    var droppedInteractive = 0;
    var iframes = 0;
    var closedOrCrossOrigin = 0;

    function emit(depth, text, interactive) {
      var line = new Array(depth + 1).join("  ") + "- " + text;
      if (used + line.length + 1 > treeBudget) {
        dropped += 1;
        if (interactive) droppedInteractive += 1;
        return false;
      }
      lines.push(line);
      used += line.length + 1;
      return true;
    }

    function describe(el, role) {
      var parts = [role];
      var name = nameOf(el, role);
      if (name) parts.push(quote(name));
      var attrs = [];
      if (role === "heading") {
        var lvl = el.getAttribute("aria-level") || (/^H[1-6]$/.test(el.tagName) ? el.tagName.slice(1) : "");
        if (lvl) attrs.push("level=" + lvl);
      }
      if (role === "checkbox" || role === "radio" || role === "switch") {
        var checked = el.checked !== undefined ? el.checked : el.getAttribute("aria-checked") === "true";
        if (checked) attrs.push("checked");
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") attrs.push("disabled");
      if (el.getAttribute("aria-expanded") === "true") attrs.push("expanded");
      if (el.getAttribute("aria-expanded") === "false") attrs.push("collapsed");
      if (el.getAttribute("aria-selected") === "true" || (role === "option" && el.selected)) attrs.push("selected");
      if (el.getAttribute("aria-current") && el.getAttribute("aria-current") !== "false") attrs.push("current");
      if (el.required) attrs.push("required");
      return { parts: parts, attrs: attrs };
    }

    function walk(node, depth) {
      if (node.nodeType === 3) {
        var t = collapse(node.nodeValue);
        if (t) emit(depth, "text: " + quote(clip(t, 200)), false);
        return;
      }
      if (node.nodeType !== 1) return;
      var el = node;
      var tag = el.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "HEAD") return;
      if (isHidden(el)) return;

      if (tag === "IFRAME" || tag === "FRAME") {
        iframes += 1;
        var src = el.getAttribute("src") || "";
        var ok;
        try {
          ok = !!el.contentDocument && !!el.contentDocument.body;
        } catch (e) {
          ok = false;
        }
        if (ok) {
          if (emit(depth, "iframe " + quote(clip(el.title || src, 80)), false)) walkChildren(el.contentDocument.body, depth + 1);
        } else {
          closedOrCrossOrigin += 1;
          emit(depth, "iframe " + quote(clip(el.title || src, 80)) + " [content not accessible]", false);
        }
        return;
      }

      var role = roleOf(el);
      var interactive = !!(role && INTERACTIVE[role]);
      if (!interactive && (el.onclick || el.hasAttribute("onclick")) && role !== "img") {
        role = role || "generic";
        interactive = true;
      }
      var show = role && (interactive || LANDMARK[role] || role === "heading" || role === "img");
      var contentRole = role && !show && (role === "list" || role === "listitem" || role === "table" || role === "article" || role === "paragraph");

      if (show) {
        var d = describe(el, role);
        var text = d.parts.join(" ");
        var childDepth = depth + 1;
        if (interactive || LANDMARK[role] || role === "heading") {
          // refs are assigned only to lines that survive the budget
          var probe = text + " [ref=a" + NONCE + "-e" + (counter + 9999) + "]";
          if (used + probe.length + depth * 2 + 3 > treeBudget) {
            dropped += 1;
            if (interactive) droppedInteractive += 1;
          } else {
            var line = text + " [ref=" + refFor(el) + "]";
            d.attrs.forEach(function (a) {
              line += " [" + a + "]";
            });
            if (role === "link" && el.getAttribute("href")) line += " [href=" + clip(el.href || el.getAttribute("href"), 160) + "]";
            if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton") {
              var v = el.tagName === "SELECT" ? (el.selectedOptions[0] ? el.selectedOptions[0].text : "") : el.value !== undefined ? el.value : textOf(el);
              if (v && (el.type || "") !== "password") line += " [value=" + quote(clip(v, 80)) + "]";
            }
            emit(depth, line, interactive);
          }
        } else {
          emit(depth, text + d.attrs.map(function (a) { return " [" + a + "]"; }).join(""), false);
        }
        // Leaf-ish interactive elements: their text is already the name.
        if (interactive && role !== "combobox" && role !== "listbox" && !el.querySelector("a[href],button,input,select,textarea,[role=button],[role=link]")) return;
        if (role === "img" || role === "combobox" || (role === "heading" && !el.querySelector("a[href],button,input"))) return;
        walkChildren(el, childDepth);
        return;
      }
      if (contentRole && (role === "list" || role === "table" || role === "article")) {
        emit(depth, role, false);
        walkChildren(el, depth + 1);
        return;
      }
      walkChildren(el, depth);
    }

    function walkChildren(el, depth) {
      var kids = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
      for (var i = 0; i < kids.length; i++) walk(kids[i], depth);
      if (el.shadowRoot) {
        // light DOM children are slotted; they are rendered through the shadow tree already
      }
    }

    var body = document.body || document.documentElement;
    walkChildren(body, 1);

    var fullText = readableText(body);
    var text = fullText;
    var omitted = [];
    if (fullText.length > textBudget) {
      text = fullText.slice(0, textBudget);
      omitted.push("text: " + (fullText.length - textBudget) + " of " + fullText.length + " characters omitted; use evaluate (e.g. document.body.innerText.slice(" + textBudget + ")) to read more");
    }
    if (dropped) {
      omitted.push(
        "tree: " + dropped + " nodes omitted (" + droppedInteractive + " interactive) because the output is capped at " + maxChars + " characters; scroll or use evaluate with a selector to reach them, or raise max_chars",
      );
    }
    if (iframes) {
      omitted.push(
        "iframes: " + iframes + " found" + (closedOrCrossOrigin ? ", " + closedOrCrossOrigin + " with inaccessible (cross-origin) content that is not part of this snapshot" : ""),
      );
    }
    var header = "- document " + quote(clip(document.title, 160)) + " [url=" + location.href + "]";
    return {
      url: location.href,
      title: document.title,
      tree: header + "\n" + lines.join("\n"),
      text: text,
      omitted: omitted,
    };
  }

  // ---------------------------------------------------------------- actions

  function centerOf(el) {
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
  }

  function bringIntoView(el) {
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch (e) {
      /* ignore */
    }
  }

  function mouseInit(el, extra) {
    var c = centerOf(el);
    var init = { bubbles: true, cancelable: true, composed: true, clientX: c.x, clientY: c.y, button: 0, buttons: 0 };
    for (var k in extra || {}) init[k] = extra[k];
    return init;
  }

  function fire(el, type, init) {
    var ev;
    if (type.indexOf("pointer") === 0 && typeof PointerEvent === "function") {
      init.pointerId = 1;
      init.pointerType = "mouse";
      init.isPrimary = true;
      ev = new PointerEvent(type, init);
    } else {
      ev = new MouseEvent(type, init);
    }
    return el.dispatchEvent(ev);
  }

  function covered(el) {
    var c = centerOf(el);
    if (!c.w && !c.h) return null;
    var top;
    try {
      top = document.elementFromPoint(c.x, c.y);
    } catch (e) {
      return null;
    }
    if (!top || top === el || el.contains(top) || top.contains(el)) return null;
    return top;
  }

  function describeEl(el) {
    return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
  }

  function click(ref) {
    var el = resolve(ref);
    bringIntoView(el);
    var out = { clicked: ref };
    var blocker = covered(el);
    if (blocker) out.warning = "Element is covered by <" + describeEl(blocker) + ">; the click was still dispatched to the target element.";
    if (el.disabled) throw fail("script", "Element is disabled");
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    fire(el, "pointerdown", mouseInit(el, { buttons: 1 }));
    fire(el, "mousedown", mouseInit(el, { buttons: 1 }));
    fire(el, "pointerup", mouseInit(el));
    fire(el, "mouseup", mouseInit(el));
    if (typeof el.click === "function") el.click();
    else fire(el, "click", mouseInit(el));
    return out;
  }

  var FLASH_MS = 1600;
  var FLASH_ON = { outline: "3px solid rgb(133, 109, 188)", outlineOffset: "2px", boxShadow: "0 0 0 7px rgba(133, 109, 188, 0.4)" };
  var FLASH_OFF = { outline: "3px solid rgba(133, 109, 188, 0)", outlineOffset: "2px", boxShadow: "0 0 0 7px rgba(133, 109, 188, 0)" };

  /** The user's "Reduce motion": nothing AMark draws in a page then moves or fades. */
  var calm = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  function still() {
    return !!(calm && calm.matches);
  }

  /**
   * Outlines the element the agent is about to use, for the user watching. An animation changes no
   * attribute, node or layout: the page's DOM, hit testing and the text a snapshot reads stay.
   */
  function flash(ref) {
    var el = resolve(ref);
    bringIntoView(el);
    if (typeof el.animate !== "function") return { flashed: false };
    var held = Object.assign({ offset: 0.7 }, FLASH_ON);
    el.animate(still() ? [FLASH_ON, FLASH_ON] : [FLASH_ON, held, FLASH_OFF], { duration: FLASH_MS });
    return { flashed: true };
  }

  function hover(ref) {
    var el = resolve(ref);
    bringIntoView(el);
    ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"].forEach(function (t) {
      fire(el, t, mouseInit(el));
    });
    return { hovered: ref };
  }

  function nativeSet(el, value) {
    var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  function inputEvent(el, data, inputType) {
    var ev;
    try {
      ev = new InputEvent("input", { bubbles: true, cancelable: false, composed: true, data: data, inputType: inputType || "insertText" });
    } catch (e) {
      ev = new Event("input", { bubbles: true });
    }
    el.dispatchEvent(ev);
  }

  var KEY_CODES = {
    Enter: ["Enter", 13],
    Tab: ["Tab", 9],
    Escape: ["Escape", 27],
    Backspace: ["Backspace", 8],
    Delete: ["Delete", 46],
    ArrowUp: ["ArrowUp", 38],
    ArrowDown: ["ArrowDown", 40],
    ArrowLeft: ["ArrowLeft", 37],
    ArrowRight: ["ArrowRight", 39],
    Home: ["Home", 36],
    End: ["End", 35],
    PageUp: ["PageUp", 33],
    PageDown: ["PageDown", 34],
    " ": ["Space", 32],
  };
  var KEY_ALIASES = { esc: "Escape", return: "Enter", space: " ", spacebar: " ", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", del: "Delete" };

  function parseKey(spec) {
    var parts = String(spec).split("+");
    var key = parts.pop();
    if (key === "" && parts.length) key = "+";
    var mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    parts.forEach(function (m) {
      m = m.toLowerCase();
      if (m === "control" || m === "ctrl") mods.ctrlKey = true;
      else if (m === "shift") mods.shiftKey = true;
      else if (m === "alt" || m === "option") mods.altKey = true;
      else if (m === "meta" || m === "cmd" || m === "command" || m === "mod") mods.metaKey = true;
    });
    var alias = KEY_ALIASES[key.toLowerCase()];
    if (alias) key = alias;
    else if (key.length > 1) {
      // Normalise "enter" -> "Enter", "arrowdown" -> "ArrowDown"
      var found = Object.keys(KEY_CODES).filter(function (k) { return k.toLowerCase() === key.toLowerCase(); })[0];
      if (found) key = found;
      else if (/^f\d{1,2}$/i.test(key)) key = key.toUpperCase();
    }
    var known = KEY_CODES[key];
    var code = known ? known[0] : key.length === 1 ? (/[a-z]/i.test(key) ? "Key" + key.toUpperCase() : /\d/.test(key) ? "Digit" + key : "") : key;
    var keyCode = known ? known[1] : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
    if (key.length === 1 && key !== key.toLowerCase() && !mods.shiftKey) mods.shiftKey = true;
    return { key: key, code: code, keyCode: keyCode, mods: mods };
  }

  function focusables() {
    return Array.prototype.filter.call(
      document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable="true"]'),
      function (e) {
        return !e.disabled && e.tabIndex >= 0 && !isHidden(e) && e.type !== "hidden";
      },
    );
  }

  function dispatchKey(target, type, k) {
    var init = { key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode, bubbles: true, cancelable: true, composed: true };
    for (var m in k.mods) init[m] = k.mods[m];
    var ev = new KeyboardEvent(type, init);
    return target.dispatchEvent(ev);
  }

  function pressOn(target, spec) {
    var k = parseKey(spec);
    var printable = k.key.length === 1 && !k.mods.ctrlKey && !k.mods.metaKey;
    var notPrevented = dispatchKey(target, "keydown", k);
    if (notPrevented && (printable || k.key === "Enter")) notPrevented = dispatchKey(target, "keypress", k);
    if (notPrevented) {
      // Synthetic events skip the browser's default actions; emulate the common ones.
      var tag = target.tagName;
      var editable = tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
      if (k.key === "Enter") {
        if (tag === "A" || tag === "BUTTON" || tag === "SUMMARY" || (tag === "INPUT" && /^(button|submit|reset|checkbox|radio)$/.test(target.type))) {
          target.click();
        } else if (tag === "INPUT" && target.form) {
          if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
          else target.form.submit();
        } else if (tag === "TEXTAREA" || target.isContentEditable) {
          if (tag === "TEXTAREA") {
            nativeSet(target, target.value + "\n");
            inputEvent(target, null, "insertLineBreak");
          }
        }
      } else if (k.key === " " && (tag === "BUTTON" || tag === "SUMMARY" || (tag === "INPUT" && /^(button|submit|reset|checkbox|radio)$/.test(target.type)))) {
        target.click();
      } else if (k.key === "Tab") {
        var list = focusables();
        var i = list.indexOf(target);
        var next = list[(i + (k.mods.shiftKey ? -1 : 1) + list.length) % (list.length || 1)];
        if (next) next.focus();
      } else if (printable && editable && (tag === "INPUT" || tag === "TEXTAREA")) {
        nativeSet(target, target.value + k.key);
        inputEvent(target, k.key);
      } else if (k.key === "Backspace" && editable && (tag === "INPUT" || tag === "TEXTAREA") && target.value) {
        nativeSet(target, target.value.slice(0, -1));
        inputEvent(target, null, "deleteContentBackward");
      } else if (/^Arrow(Up|Down)$|^Page(Up|Down)$|^(Home|End)$|^ $/.test(k.key) && !editable && tag !== "SELECT") {
        var dy = { ArrowUp: -60, ArrowDown: 60, PageUp: -innerHeight * 0.9, PageDown: innerHeight * 0.9, " ": innerHeight * 0.9 }[k.key];
        if (k.key === "Home") window.scrollTo(0, 0);
        else if (k.key === "End") window.scrollTo(0, document.documentElement.scrollHeight);
        else window.scrollBy(0, dy);
      } else if (k.key === "Escape" && target.blur && tag !== "BODY") {
        /* leave focus alone: pages handle Escape themselves */
      }
    }
    dispatchKey(target, "keyup", k);
    return { pressed: spec, target: describeEl(target) };
  }

  /** The element that has the keyboard, or null when nothing on the page has it. Fails when the
   * focus is inside a frame or plug-in this page cannot look into: which control in there has the
   * keyboard cannot be known, and it can move without this page seeing it, so there is nothing
   * to name on a card or to hold a key press to (review F4). */
  function focused() {
    var el = deepActive();
    if (embeds(el)) {
      throw fail(
        "script",
        "The keyboard focus is inside an embedded frame (content from another site, or a plug-in) that AMark cannot look into, so it cannot tell which control a key would go to. No key was sent. Click or focus an element of the page itself first.",
      );
    }
    return !el || el === document.body || el === document.documentElement || el.tagName === "BODY" || el.tagName === "HTML" ? null : el;
  }

  /** A key press approved for one focused element (`expect`: its ref, "" for "nothing focused")
   * goes there or nowhere. Without `expect` nothing is checked. */
  function checkFocus(expect) {
    if (expect === undefined || expect === null) return;
    var el = focused();
    var moved = "The keyboard focus is not where it was when this key press was approved, so no key was sent. Take a fresh snapshot and ask again.";
    if (expect === "") {
      if (el) throw fail("stale_ref", moved);
      return;
    }
    if (!el || resolve(expect) !== el) throw fail("stale_ref", moved);
  }

  function press(key, expect) {
    checkFocus(expect);
    return pressOn(focused() || document.body, key);
  }

  function type(ref, text, o) {
    o = o || {};
    var el = resolve(ref);
    bringIntoView(el);
    if (el.disabled || el.readOnly) throw fail("script", "Element is disabled or read-only");
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    text = String(text == null ? "" : text);
    var tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (tag === "INPUT" && /^(checkbox|radio|button|submit|reset|file|image|color|range)$/.test(el.type)) {
        throw fail("script", "Cannot type into <input type=" + el.type + ">");
      }
      var base = o.clear ? "" : el.value;
      if (o.clear && el.value) {
        nativeSet(el, "");
        inputEvent(el, null, "deleteContentBackward");
      }
      nativeSet(el, base + text);
      if (text) inputEvent(el, text);
      el.dispatchEvent(new Event("change", { bubbles: true }));
      try {
        el.setSelectionRange(el.value.length, el.value.length);
      } catch (e) {
        /* some input types have no selection */
      }
    } else if (el.isContentEditable) {
      if (o.clear) {
        var sel0 = window.getSelection();
        var rng = document.createRange();
        rng.selectNodeContents(el);
        sel0.removeAllRanges();
        sel0.addRange(rng);
        document.execCommand("delete");
      } else {
        var sel = window.getSelection();
        var r2 = document.createRange();
        r2.selectNodeContents(el);
        r2.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r2);
      }
      var done;
      try {
        done = document.execCommand("insertText", false, text);
      } catch (e) {
        done = false;
      }
      if (!done) {
        el.textContent = (o.clear ? "" : el.textContent) + text;
        inputEvent(el, text);
      }
    } else {
      throw fail("script", "Element <" + tag.toLowerCase() + "> is not editable");
    }
    var out = { typed: text.length, ref: ref };
    if (o.submit) pressOn(el, "Enter");
    return out;
  }

  /** Which option of the menu `el` the words `value` lead to now: by value, else by its whole
   * label, else by a part of it. */
  function matchOption(el, value) {
    if (el.tagName !== "SELECT") throw fail("script", "Element is not a <select>");
    value = String(value);
    var opts = Array.prototype.slice.call(el.options);
    var idx = -1;
    opts.forEach(function (o, i) {
      if (idx < 0 && o.value === value) idx = i;
    });
    if (idx < 0) {
      opts.forEach(function (o, i) {
        if (idx < 0 && collapse(o.text) === collapse(value)) idx = i;
      });
    }
    if (idx < 0) {
      opts.forEach(function (o, i) {
        if (idx < 0 && collapse(o.text).toLowerCase().indexOf(collapse(value).toLowerCase()) >= 0) idx = i;
      });
    }
    if (idx < 0) throw fail("script", "No option matches " + quote(value) + ". Options: " + opts.map(function (o) { return quote(o.text); }).join(", "));
    return idx;
  }

  /** An option as an approval card shows it and an approval is held to: its exact value and label. */
  function optionOf(o) {
    return { value: String(o.value), label: collapse(o.text) };
  }

  /** Chooses in a menu. `expect` (set by AMark, from the approval): the option the card showed.
   * Then that option is chosen, by its exact value and label, wherever it stands now, or
   * nothing is: the words in `value` are not asked again, since a page can change its list while
   * a card waits (review F4). Without `expect` the words decide. */
  function select(ref, value, expect) {
    var el = resolve(ref);
    var idx = -1;
    if (expect) {
      if (el.tagName !== "SELECT") throw fail("script", "Element is not a <select>");
      Array.prototype.forEach.call(el.options, function (o, i) {
        var now = optionOf(o);
        if (idx < 0 && now.value === String(expect.value) && now.label === String(expect.label)) idx = i;
      });
      if (idx < 0) {
        throw fail("stale_ref", "The option this choice was approved for (" + quote(clip(String(expect.label), 80)) + ") is no longer in the list as it was shown, so nothing was chosen. " + STALE + " and ask again.");
      }
    } else {
      idx = matchOption(el, value);
    }
    var chosen = optionOf(el.options[idx]);
    el.focus();
    el.selectedIndex = idx;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected: chosen.value, label: chosen.label };
  }

  function scrollState() {
    var de = document.documentElement;
    return { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY), maxScrollY: Math.max(0, de.scrollHeight - window.innerHeight) };
  }

  function scroll(ref, dx, dy) {
    if (ref) {
      var el = resolve(ref);
      el.scrollIntoView({ block: "center", inline: "nearest" });
      return Object.assign({ scrolledTo: ref }, scrollState());
    }
    var before = scrollState();
    window.scrollBy(dx || 0, dy || 0);
    var after = scrollState();
    if (before.scrollX === after.scrollX && before.scrollY === after.scrollY && (dx || dy)) {
      // The document may not be the scroller: scroll the largest scrollable element instead.
      var best = null;
      var all = document.querySelectorAll("*");
      for (var i = 0; i < all.length; i++) {
        var e = all[i];
        if (e.scrollHeight > e.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(e).overflowY) && (!best || e.clientHeight * e.clientWidth > best.clientHeight * best.clientWidth)) best = e;
      }
      if (best) {
        best.scrollBy(dx || 0, dy || 0);
        return Object.assign({ scrolledElement: describeEl(best), elementScrollTop: Math.round(best.scrollTop) }, scrollState());
      }
    }
    return after;
  }

  function getText(ref) {
    var el = ref ? resolve(ref) : document.body;
    return { text: el.innerText !== undefined && el.innerText !== "" ? el.innerText : el.textContent || "" };
  }

  function check(o) {
    o = o || {};
    if (o.selector) {
      var found = document.querySelector(o.selector);
      if (found && !isHidden(found)) return { matched: "selector", selector: o.selector };
    }
    if (o.text) {
      var hay = document.body ? (document.body.innerText || document.body.textContent || "") : "";
      if (hay.indexOf(o.text) >= 0) return { matched: "text", text: o.text };
    }
    return { matched: null };
  }

  // ------------------------------------------------------------- real input
  //
  // For clicks and keys AMark delivers real events to the view (they carry `isTrusted`). The ops
  // here prepare the target, say whether a real event can safely reach it, and watch what arrives.

  /** Controls whose real activation opens native UI (menus block the app; pickers are the user's). */
  function opensNativeUi(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var c = n.tagName === "LABEL" ? n.control : n;
      if (!c) continue;
      if (c.tagName === "SELECT" || c.tagName === "OPTION") return true;
      if (c.tagName === "INPUT" && /^(file|color|date|datetime-local|month|time|week)$/.test(c.type)) return true;
    }
    return false;
  }

  /** The innermost element at a point, looking into open shadow roots. */
  function deepHit(doc, x, y) {
    var top = doc.elementFromPoint ? doc.elementFromPoint(x, y) : null;
    while (top && top.shadowRoot && top.shadowRoot.elementFromPoint) {
      var inner = top.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === top) break;
      top = inner;
    }
    return top;
  }

  /** `node` is `el` or inside it, across shadow boundaries, or inside a label of `el`. */
  function reaches(node, el) {
    for (var n = node; n; n = n.parentNode || n.host) {
      if (n === el) return true;
      if (n.nodeType === 1 && n.tagName === "LABEL" && n.control === el) return true;
    }
    return false;
  }

  /** Elements that show a document or plug-in of their own, with a keyboard focus of its own. */
  function embeds(el) {
    return !!el && /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(el.tagName);
  }

  /** The innermost element with the focus that this page can see. When that is a frame or
   * plug-in ([`embeds`]), the focus is somewhere inside it, out of sight. */
  function deepActive() {
    var el = document.activeElement;
    for (;;) {
      var next = null;
      if (el && el.shadowRoot) next = el.shadowRoot.activeElement;
      else if (embeds(el)) {
        try {
          next = el.contentDocument && el.contentDocument.activeElement;
        } catch (e) {
          next = null;
        }
      }
      if (!next) return el || document.body;
      el = next;
    }
  }

  var probeState = null;
  var PROBED = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "keydown", "keyup", "input"];

  function disarm() {
    if (!probeState) return { armed: false };
    var p = probeState;
    probeState = null;
    p.windows.forEach(function (w) {
      PROBED.forEach(function (t) {
        w.removeEventListener(t, p.listener, true);
      });
    });
    if (p.observer) p.observer.disconnect();
    return { armed: false };
  }

  /** Starts counting the real (trusted) events that arrive; `el` is the intended target. */
  function arm(el) {
    disarm();
    var p = { el: el, downOnTarget: false, clickOnTarget: false, elsewhere: null, keydown: 0, keyup: 0, input: 0, mutated: false, windows: [window] };
    var own = el && el.ownerDocument && el.ownerDocument.defaultView;
    if (own && own !== window) p.windows.push(own);
    p.listener = function (ev) {
      if (!ev.isTrusted) return;
      var t = ev.type;
      if (t === "keydown" || t === "keyup" || t === "input") {
        // A frame's event reaches only its own window, so nothing is counted twice.
        p[t] += 1;
        return;
      }
      var path = ev.composedPath ? ev.composedPath() : [ev.target];
      var on = path.some(function (n) {
        return n === p.el || (n.nodeType === 1 && n.tagName === "LABEL" && n.control === p.el);
      });
      if (!on) {
        if ((t === "pointerdown" || t === "mousedown") && path[0] && path[0].nodeType === 1 && path[0].tagName !== "IFRAME") p.elsewhere = describeEl(path[0]);
        return;
      }
      if (t === "click") p.clickOnTarget = true;
      else p.downOnTarget = true;
    };
    p.windows.forEach(function (w) {
      PROBED.forEach(function (t) {
        w.addEventListener(t, p.listener, true);
      });
    });
    if (typeof MutationObserver === "function") {
      p.observer = new MutationObserver(function (records) {
        if (records.some(pagesOwn)) p.mutated = true;
      });
      p.observer.observe(el.ownerDocument.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    probeState = p;
  }

  /**
   * A change of the page. AMark's own writes to its label never get here: `own` takes them out of
   * the observer's queue as they are made. So a record about the label is the page's doing (it
   * hid, moved or removed it), and counts like any other change.
   */
  function pagesOwn() {
    return true;
  }

  /**
   * Runs `write`, a change AMark itself makes to its label, without the probe taking it for the
   * page's. Mutation records queue up in order and scripts do not interleave: what is in the queue
   * before `write` is the page's, and what `write` adds is about AMark's own nodes only.
   */
  function own(write) {
    var o = probeState && probeState.observer;
    if (o && o.takeRecords().some(pagesOwn)) probeState.mutated = true;
    try {
      write();
    } finally {
      if (o && o.takeRecords().some(function (r) { return !ownRecord(r); })) probeState.mutated = true;
    }
  }

  /** Is this record only about AMark's label (its attributes, or its coming and going)? */
  function ownRecord(record) {
    if (record.type === "attributes") return ownNodes.has(record.target);
    if (record.type !== "childList") return false;
    var nodes = Array.prototype.concat.call(Array.prototype.slice.call(record.addedNodes), Array.prototype.slice.call(record.removedNodes));
    return nodes.length > 0 && nodes.every(function (n) { return ownNodes.has(n); });
  }

  function editableValue(el) {
    if (!el) return null;
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return el.type === "password" ? null : clip(el.value, 200);
    return el.isContentEditable ? clip(textOf(el), 200) : null;
  }

  function probe() {
    if (!probeState) return { armed: false };
    var p = probeState;
    if (p.observer && p.observer.takeRecords().some(pagesOwn)) p.mutated = true;
    return {
      armed: true,
      downOnTarget: p.downOnTarget,
      clickOnTarget: p.clickOnTarget,
      elsewhere: p.elsewhere,
      keydown: p.keydown,
      keyup: p.keyup,
      input: p.input,
      mutated: p.mutated,
      value: editableValue(p.el),
    };
  }

  function no(reason) {
    return { eligible: false, reason: reason };
  }

  /** Where to click `ref` for real: the middle of its visible box, only if a click there reaches it. */
  function prepareClick(ref) {
    var el = resolve(ref);
    bringIntoView(el);
    if (el.disabled) throw fail("script", "Element is disabled");
    if (opensNativeUi(el)) return no("a real click would open a native menu or picker");
    var win = el.ownerDocument.defaultView || window;
    var rects = el.getClientRects();
    var box = null;
    for (var i = 0; i < rects.length && !box; i++) {
      var r = rects[i];
      var l = Math.max(r.left, 0);
      var t = Math.max(r.top, 0);
      var rr = Math.min(r.right, win.innerWidth);
      var b = Math.min(r.bottom, win.innerHeight);
      if (rr - l >= 1 && b - t >= 1) box = { x: (l + rr) / 2, y: (t + b) / 2 };
    }
    if (!box) return no("the element has no visible box in the viewport");
    var hit = deepHit(el.ownerDocument, box.x, box.y);
    if (!hit) return no("nothing can be hit at the element's position");
    if (!reaches(hit, el)) return no("the element is covered by <" + describeEl(hit) + ">");
    if (opensNativeUi(hit)) return no("a real click would open a native menu or picker");
    // Translate out of frames; every frame must itself be hit at that point.
    var x = box.x;
    var y = box.y;
    while (win !== window) {
      var frame;
      try {
        frame = win.frameElement;
      } catch (e) {
        frame = null;
      }
      if (!frame) return no("the element is in a frame that cannot be located");
      var fr = frame.getBoundingClientRect();
      var cs = frame.ownerDocument.defaultView.getComputedStyle(frame);
      x += fr.left + frame.clientLeft + (parseFloat(cs.paddingLeft) || 0);
      y += fr.top + frame.clientTop + (parseFloat(cs.paddingTop) || 0);
      var over = deepHit(frame.ownerDocument, x, y);
      if (over !== frame) return no("the frame holding the element is covered");
      win = frame.ownerDocument.defaultView;
    }
    var vv = window.visualViewport;
    if (vv && Math.abs(vv.scale - 1) > 0.01) return no("the page is zoomed with a pinch gesture");
    arm(el);
    return { eligible: true, x: x, y: y };
  }

  /** Focuses a text field and places the caret so that real keystrokes append (or replace). */
  function prepareType(ref, clear) {
    var el = resolve(ref);
    bringIntoView(el);
    if (el.disabled || el.readOnly) throw fail("script", "Element is disabled or read-only");
    var tag = el.tagName;
    var field = tag === "TEXTAREA" || (tag === "INPUT" && /^(text|search|email|url|tel|password|number)$/.test(el.type || "text"));
    if (!field && !el.isContentEditable) return no("this element is not a text field");
    var current = field ? el.value : textOf(el);
    if (field && !clear && current && tag === "INPUT" && /^(email|number)$/.test(el.type)) return no("the caret cannot be placed in this kind of field");
    el.focus({ preventScroll: true });
    if (deepActive() !== el) return no("the field did not take the focus");
    if (field) {
      if (clear) el.select();
      else {
        try {
          el.setSelectionRange(el.value.length, el.value.length);
        } catch (e) {
          /* empty email and number fields have no selection to place */
        }
      }
    } else {
      var sel = window.getSelection();
      var range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      if (!clear) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    arm(el);
    return { eligible: true, singleLine: tag === "INPUT", hasText: !!current };
  }

  /** Checks that a real key sent now would go where it was approved for and would not open
   * native UI, and starts watching. */
  function preparePress(spec, expect) {
    checkFocus(expect);
    // (Fails when the focus is out of sight, also for a press that is bound to nothing.)
    var target = focused() || document.body;
    var k = parseKey(spec);
    if (target && /^( |Enter|Arrow.*)$/.test(k.key) && opensNativeUi(target)) return no("a real key would open a native menu or picker");
    arm(target || document.body);
    return { eligible: true, target: describeEl(target || document.body) };
  }

  // ------------------------------------------------------------ find in page

  function findReset(clear) {
    var sel = window.getSelection();
    if (sel && sel.rangeCount) {
      if (clear) sel.removeAllRanges();
      else sel.collapseToStart();
    }
    return {};
  }

  var MAX_MATCHES = 1000;

  /** Matches of `query` in the visible text (ignoring case), and which one is selected (1-based). */
  function findCount(query) {
    var needle = String(query || "").toLowerCase();
    if (!needle || !document.body) return { count: 0, current: null };
    var sel = window.getSelection();
    var at = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    var hidden = new Map();
    function skipped(el) {
      if (!el || el === document.body) return false;
      var v = hidden.get(el);
      if (v === undefined) {
        v = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || isHidden(el) || skipped(el.parentElement);
        hidden.set(el, v);
      }
      return v;
    }
    function block(el) {
      while (el && el !== document.body && /^inline/.test(window.getComputedStyle(el).display || "inline")) el = el.parentElement;
      return el;
    }
    var walker = document.createTreeWalker(document.body, 4 /* text */);
    var parts = [];
    var length = 0;
    var selected = -1;
    var lastBlock = null;
    var node;
    while ((node = walker.nextNode()) && length < 2000000) {
      var parent = node.parentElement;
      if (skipped(parent)) continue;
      var b = block(parent);
      if (lastBlock && b !== lastBlock) {
        parts.push("\n");
        length += 1;
      }
      lastBlock = b;
      if (at && at.startContainer === node) selected = length + at.startOffset;
      var text = node.nodeValue.replace(/\s/g, " ").toLowerCase();
      parts.push(text);
      length += text.length;
    }
    var hay = parts.join("");
    var count = 0;
    var current = null;
    for (var i = hay.indexOf(needle); i >= 0 && count < MAX_MATCHES; i = hay.indexOf(needle, i + needle.length)) {
      count += 1;
      if (current === null && selected >= 0 && i >= selected) current = count;
    }
    return { count: count, current: current };
  }

  // ------------------------------------------------------------- approvals

  /** What an approval card calls the element behind `ref` (else the focused one): the name the
   * page gives it, the text it shows, where it leads when it is a link, and what the approval is
   * bound to (`ref` in document `doc`). Changes nothing in the page; a stale ref fails as the
   * action itself would. */
  function identify(ref, value) {
    var el = ref ? resolve(ref) : focused();
    if (!el) return { role: "", name: "", type: "", text: "", href: "", ref: "", doc: NONCE };
    var role = roleOf(el);
    var text = isEditable(el) ? "" : clip(textOf(el), 120);
    // A choice: the option the words lead to now. Fails as the choice itself would.
    var option;
    if (ref && value !== undefined && value !== null) option = optionOf(el.options[matchOption(el, value)]);
    return {
      option: option,
      role: role || el.tagName.toLowerCase(),
      name: nameOf(el, role || "") || clip(text, 80),
      type: el.tagName === "INPUT" ? String(el.type || "").toLowerCase() : "",
      text: text,
      href: linkOf(el),
      ref: ref || refFor(el),
      doc: NONCE,
    };
  }

  var MARK_FRAMES = [FLASH_ON, { outline: "3px solid rgba(133, 109, 188, 0.45)", outlineOffset: "2px", boxShadow: "0 0 0 7px rgba(133, 109, 188, 0.12)" }, FLASH_ON];
  /** id -> the running outline and its label */
  var marks = new Map();

  function unmark(id) {
    var mark = marks.get(id);
    if (mark) {
      marks.delete(id);
      mark.stop();
    }
    return {};
  }

  /** The outline: pulsing, or with Reduce motion held still. Returns what cancels it. */
  function outline(el) {
    var running = still() ? el.animate([FLASH_ON, FLASH_ON], { duration: 1, fill: "forwards" }) : el.animate(MARK_FRAMES, { duration: 1600, iterations: Infinity });
    return function () {
      try {
        running.cancel();
      } catch (e) {
        /* already gone */
      }
    };
  }

  /** What the label beside a marked element says. Fixed words: nothing of the call goes into the page. */
  var WANTS = { click: "agent wants to click", type: "agent wants to type", select: "agent wants to choose", press: "agent wants to press a key" };
  /** The label elements AMark added: what AMark itself does to them is not a change of the page (`own`). */
  var ownNodes = new WeakSet();
  /** Every label on the page: `follow` of each. */
  var labels = [];
  /** A picture of the page is being taken: the labels are AMark's, not the page's, and stay out of it. */
  var hintsHidden = false;
  /** The pictures being taken now, by hold id: the labels come back when the last one is done. */
  var hintsHolds = {};
  var hintsNext = 0;
  /** The label's own style, whole. Written anew whenever the page has touched it. */
  var LABEL_STYLE = "all:initial!important;position:fixed!important;z-index:2147483647!important;pointer-events:none!important;user-select:none!important;-webkit-user-select:none!important;";
  var LABEL_GAP = 11;

  /** Where the element is in the top window's viewport, also from inside a frame. */
  function placeOnScreen(el) {
    var r = el.getBoundingClientRect();
    var box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    var doc = el.ownerDocument;
    while (doc && doc !== document) {
      var frame = doc.defaultView && doc.defaultView.frameElement;
      if (!frame) return null;
      var f = frame.getBoundingClientRect();
      var dx = f.left + frame.clientLeft;
      var dy = f.top + frame.clientTop;
      box = { left: box.left + dx, top: box.top + dy, right: box.right + dx, bottom: box.bottom + dy };
      doc = frame.ownerDocument;
    }
    return box;
  }

  /** A corner for a label of `w` by `h` that leaves the target (and its outline) free; null: none. */
  function labelSpot(t, w, h, vw, vh) {
    if (t.bottom <= 0 || t.right <= 0 || t.top >= vh || t.left >= vw) return null;
    var middle = Math.min(Math.max((t.top + t.bottom - h) / 2, 0), Math.max(0, vh - h));
    var along = Math.min(Math.max(t.left, 0), Math.max(0, vw - w));
    if (t.right + LABEL_GAP + w <= vw) return { x: t.right + LABEL_GAP, y: middle };
    if (t.bottom + LABEL_GAP + h <= vh) return { x: along, y: t.bottom + LABEL_GAP };
    if (t.top - LABEL_GAP - h >= 0) return { x: along, y: t.top - LABEL_GAP - h };
    if (t.left - LABEL_GAP - w >= 0) return { x: t.left - LABEL_GAP - w, y: middle };
    return null;
  }

  /**
   * "agent wants to click" beside the element. A hint for the user's eyes and nothing more: the
   * question is answered in AMark's own window, never here. It takes no clicks (the page's own hit
   * testing passes through it), holds no listener, never covers the element, and its words are in
   * a closed shadow tree, which a snapshot and a capture do not read; a screenshot is taken without
   * it (`hints`). The page can hide or remove it, but not keep it somewhere else: its whole style is
   * written anew whenever the page touched it, and where it then stands is measured; a label that
   * is not where AMark put it is taken away. Returns what takes it away.
   */
  function label(el, action) {
    var host, text;
    try {
      host = document.createElement("div");
      var shadow = host.attachShadow({ mode: "closed" });
      text = document.createElement("span");
      text.textContent = Object.prototype.hasOwnProperty.call(WANTS, action) ? WANTS[action] : "agent wants to use this";
      var look = { display: "block", font: "600 11px/1.4 ui-monospace, Menlo, monospace", color: "#5a3ba6", background: "#ffffff", border: "1px solid #5a3ba6", borderRadius: "3px", padding: "1px 5px", whiteSpace: "nowrap" };
      Object.assign(text.style, look);
      shadow.appendChild(text);
    } catch (e) {
      return function () {};
    }
    var dropped = false;
    var timer = null;
    /** The style attribute as the browser wrote it back last time; anything else is the page's hand. */
    var written = null;
    var wanted = "";
    var at = { x: 0, y: 0, shown: false };
    /** The whole style, not single properties: a property the page added goes with it. */
    function write(x, y, shown) {
      at = { x: x, y: y, shown: shown };
      var style = LABEL_STYLE + "left:" + x + "px!important;top:" + y + "px!important;display:" + (shown ? "block" : "none") + "!important;";
      if (style === wanted && host.getAttribute("style") === written) return;
      own(function () {
        host.style.cssText = style;
        if (host.getAttribute("aria-hidden") !== "true") host.setAttribute("aria-hidden", "true");
      });
      wanted = style;
      written = host.getAttribute("style");
    }
    /** The label is gone for good (the outline stays): where it stands can no longer be vouched for. */
    function drop() {
      if (dropped) return;
      dropped = true;
      if (timer !== null) clearInterval(timer);
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
      var i = labels.indexOf(follow);
      if (i >= 0) labels.splice(i, 1);
      own(function () {
        host.remove();
      });
    }
    var near = function (a, b) {
      return Math.abs(a - b) <= 1;
    };
    function follow() {
      if (dropped) return;
      // The page took it out, or put it somewhere else in its tree.
      if (host.parentNode !== document.documentElement) return drop();
      var t = el.isConnected ? placeOnScreen(el) : null;
      if (hintsHidden || !t) return write(at.x, at.y, false);
      write(at.x, at.y, true);
      var size = host.getBoundingClientRect();
      var spot = labelSpot(t, size.width, size.height, window.innerWidth, window.innerHeight);
      if (!spot) return write(at.x, at.y, false);
      var x = Math.round(spot.x);
      var y = Math.round(spot.y);
      write(x, y, true);
      // With its whole style written anew it must stand exactly there. If it does not, the page
      // moves it from outside (a transform or a filter on the root makes `fixed` mean something
      // else), and a label that may stand over another element is worse than none.
      var now = host.getBoundingClientRect();
      var over = now.left < t.right && now.right > t.left && now.top < t.bottom && now.bottom > t.top;
      if (!near(now.left, x) || !near(now.top, y) || !near(now.width, size.width) || !near(now.height, size.height) || over) drop();
    }
    host.setAttribute("data-amark-hint", "");
    ownNodes.add(host);
    own(function () {
      document.documentElement.appendChild(host);
    });
    labels.push(follow);
    follow();
    if (dropped) return function () {};
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    // The page may move the element, or lay hands on the label, without a scroll.
    timer = setInterval(follow, 400);
    return drop;
  }

  /**
   * Takes the labels out of sight for a picture of the page (`show: false`, which answers with the
   * picture's `hold`), and puts them back (`show: true` with that `hold`) once every picture that hid
   * them is done: two screenshots can be under way at once. Each hold is its own, so a picture that
   * finishes late releases only itself, never another one still being taken (final re-check, 10).
   */
  function hints(show, hold) {
    var id = null;
    if (show) {
      // Without a hold (an older caller): the oldest. A release of nothing hides nothing later.
      var key = hold !== undefined && hold !== null ? String(hold) : Object.keys(hintsHolds)[0];
      if (key !== undefined && hintsHolds[key] !== undefined) {
        clearTimeout(hintsHolds[key]);
        delete hintsHolds[key];
      }
    } else {
      id = ++hintsNext;
      var mine = String(id);
      // Whoever hid them may never say when the picture is done (a call that timed out): each hold
      // ends by itself 3 s after it began.
      hintsHolds[mine] = setTimeout(function () {
        delete hintsHolds[mine];
        hintsHidden = Object.keys(hintsHolds).length > 0;
        labels.slice().forEach(function (follow) {
          follow();
        });
      }, 3000);
    }
    hintsHidden = Object.keys(hintsHolds).length > 0;
    labels.slice().forEach(function (follow) {
      follow();
    });
    return show ? { labels: labels.length } : { labels: labels.length, hold: id };
  }

  /** Outlines and labels the element an approval card is about for as long as the card waits
   * (`unmark`). Unlike `flash` the page is not scrolled: nothing was allowed yet. */
  function mark(ref, id, action) {
    var el = resolve(ref);
    unmark(id);
    if (typeof el.animate !== "function") return { marked: false };
    var stopOutline = outline(el);
    var removeLabel = label(el, action);
    // "Reduce motion" turned on or off while the card waits.
    var again = function () {
      stopOutline();
      stopOutline = outline(el);
    };
    if (calm && calm.addEventListener) calm.addEventListener("change", again);
    marks.set(id, {
      stop: function () {
        if (calm && calm.removeEventListener) calm.removeEventListener("change", again);
        stopOutline();
        removeLabel();
      },
    });
    return { marked: true };
  }

  var OPS = {
    flash: function (a) {
      return flash(a.ref);
    },
    identify: function (a) {
      return identify(a.ref, a.value);
    },
    mark: function (a) {
      return mark(a.ref, a.id, a.action);
    },
    hints: function (a) {
      return hints(a.show !== false, a.hold);
    },
    unmark: function (a) {
      return unmark(a.id);
    },
    snapshot: function (a) {
      return snapshot({ maxChars: a.maxChars });
    },
    click: function (a) {
      return click(a.ref);
    },
    type: function (a) {
      return type(a.ref, a.text, { submit: a.submit, clear: a.clear });
    },
    press: function (a) {
      return press(a.key, a.focus);
    },
    scroll: function (a) {
      return scroll(a.ref, a.dx, a.dy);
    },
    select: function (a) {
      return select(a.ref, a.value, a.option);
    },
    hover: function (a) {
      return hover(a.ref);
    },
    getText: function (a) {
      return getText(a.ref);
    },
    pageText: function (a) {
      return pageText(a);
    },
    check: function (a) {
      return check(a);
    },
    prepareClick: function (a) {
      return prepareClick(a.ref);
    },
    prepareType: function (a) {
      return prepareType(a.ref, a.clear);
    },
    preparePress: function (a) {
      return preparePress(a.key, a.focus);
    },
    probe: function () {
      return probe();
    },
    disarm: function () {
      return disarm();
    },
    findReset: function (a) {
      return findReset(a.clear);
    },
    findCount: function (a) {
      return findCount(a.query);
    },
  };

  window.__amarkAgent = {
    nonce: NONCE,
    snapshot: snapshot,
    click: click,
    type: type,
    press: press,
    scroll: scroll,
    select: select,
    hover: hover,
    getText: getText,
    check: check,
    /** Runs an op and never throws; always resolves to a JSON-serialisable envelope. */
    run: function (op, args) {
      try {
        var fn = OPS[op];
        if (!fn) return Promise.resolve({ ok: false, kind: "script", message: "Unknown op " + op });
        return Promise.resolve({ ok: true, value: fn(args || {}) });
      } catch (e) {
        return Promise.resolve({ ok: false, kind: (e && e.kind) || "script", message: String((e && e.message) || e) });
      }
    },
  };
})();
