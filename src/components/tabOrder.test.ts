// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installTabOrder, nextStop } from "./tabOrder";

afterEach(() => (document.body.innerHTML = ""));

function tab(shift = false): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: "Tab", shiftKey: shift, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
}

describe("Tab moved by the app (WebKit skips buttons otherwise)", () => {
  it("visits buttons, fields and the editor in document order, and wraps", () => {
    document.body.innerHTML = `<button id="a">A</button><input id="b"><button id="x" tabindex="-1">no</button><button id="d" disabled>no</button><div class="hidden"><button id="h">no</button></div><div class="ProseMirror" contenteditable="true" id="c"></div><button id="e">E</button>`;
    const off = installTabOrder();
    document.getElementById("a")!.focus();
    expect(tab().defaultPrevented).toBe(true);
    expect(document.activeElement!.id).toBe("b");
    tab();
    expect(document.activeElement!.id).toBe("c");
    // In the editor Tab is the editor's own.
    expect(tab().defaultPrevented).toBe(false);
    document.getElementById("e")!.focus();
    tab();
    expect(document.activeElement!.id).toBe("a");
    tab(true);
    expect(document.activeElement!.id).toBe("e");
    off();
  });

  it("leaves Tab to the editors, menus and modal dialogs", () => {
    document.body.innerHTML = `<div class="cm-editor"><div class="cm-content" contenteditable="true" id="cm"></div></div><div role="menu"><button id="m">M</button></div><div role="dialog" aria-modal="true"><button id="d">D</button></div>`;
    for (const id of ["cm", "m", "d"]) expect(nextStop(document.getElementById(id), false)).toBeNull();
  });

  it("keeps Tab inside a popover", () => {
    document.body.innerHTML = `<button id="out">out</button><div role="dialog"><button id="p1">1</button><button id="p2">2</button></div><button id="after">after</button>`;
    expect(nextStop(document.getElementById("p2"), false)?.id).toBe("p1");
    expect(nextStop(document.getElementById("p1"), true)?.id).toBe("p2");
    expect(nextStop(document.getElementById("out"), false)?.id).toBe("p1");
  });

  it("from the page body goes to the first (or, backwards, the last) stop", () => {
    document.body.innerHTML = `<button id="a">A</button><button id="b">B</button>`;
    expect(nextStop(document.body, false)?.id).toBe("a");
    expect(nextStop(document.body, true)?.id).toBe("b");
  });
});
