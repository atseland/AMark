// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useDocuments, type Doc } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { FormattedSync } from "../editor/formattedSync";
import { FrontMatterPanel } from "./FrontMatterPanel";
import { answerPastePrompt, resolveFrontMatterPaste, usePastePrompt } from "./paste";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FM = "---\ntitle: Hello\ntags: [a]\n---\n";
const BODY = "\n# Heading\n\nText.\n";

function seed(text: string): Doc {
  const d: Doc = { id: "fm1", kind: "file", path: "/w/a.md", text, savedText: text, view: "formatted", status: "ready", saveError: null };
  useDocuments.setState({ docs: [d], activeId: d.id });
  return d;
}
const stored = () => useDocuments.getState().docs[0]!.text;

let root: Root | null = null;
let host: HTMLElement | null = null;
async function mount(doc: Doc) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(FrontMatterPanel, { doc })));
}
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  useSettings.setState((s) => ({ prefs: { ...s.prefs, front_matter_open: false, paste_front_matter_mode: undefined } }));
});
beforeEach(() => useSettings.setState((s) => ({ prefs: { ...s.prefs, front_matter_open: false } })));

function type(el: HTMLTextAreaElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("front matter panel", () => {
  it("is not shown for a document without front matter", async () => {
    await mount(seed("# Just a heading\n"));
    expect(host!.querySelector("[data-testid=front-matter]")).toBeNull();
  });

  it("starts collapsed with a summary, and opens to the YAML", async () => {
    await mount(seed(FM + BODY));
    expect(host!.textContent).toContain("Front matter");
    expect(host!.textContent).toContain("Hello");
    expect(host!.querySelector("textarea")).toBeNull();
    await act(async () => host!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(host!.querySelector("textarea")!.value).toBe("title: Hello\ntags: [a]");
    expect(host!.textContent).toContain("Valid YAML");
  });

  it("edits the document text, keeping the delimiters and the body", async () => {
    useSettings.setState((s) => ({ prefs: { ...s.prefs, front_matter_open: true } }));
    await mount(seed(FM + BODY));
    await act(async () => type(host!.querySelector("textarea")!, "title: Changed\nauthor: Me"));
    expect(stored()).toBe("---\ntitle: Changed\nauthor: Me\n---\n" + BODY);
  });

  it("warns about invalid YAML but keeps what was typed", async () => {
    useSettings.setState((s) => ({ prefs: { ...s.prefs, front_matter_open: true } }));
    await mount(seed(FM + BODY));
    await act(async () => type(host!.querySelector("textarea")!, "title: [broken"));
    expect(host!.querySelector("[role=alert]")!.textContent).toMatch(/line|flow|\]|bracket/i);
    expect(stored()).toBe("---\ntitle: [broken\n---\n" + BODY);
  });

  it("follows a change that came from somewhere else", async () => {
    useSettings.setState((s) => ({ prefs: { ...s.prefs, front_matter_open: true } }));
    const d = seed(FM + BODY);
    await mount(d);
    const next = { ...d, text: "---\ntitle: Outside\n---\n" + BODY };
    useDocuments.setState({ docs: [next] });
    await act(async () => root!.render(createElement(FrontMatterPanel, { doc: next })));
    expect(host!.querySelector("textarea")!.value).toBe("title: Outside");
  });
});

describe("formatted sync adopts a front matter only change", () => {
  it("keeps the new front matter on later edits and refuses a body change", () => {
    const sync = new FormattedSync();
    sync.load(FM + BODY);
    sync.markLoaded("# Heading\n\nText.");
    expect(sync.adoptFront("---\ntitle: New\n---\n" + BODY)).toBe(true);
    expect(sync.text).toBe("---\ntitle: New\n---\n" + BODY);
    expect(sync.emit("# Heading\n\nText!")).toBe("---\ntitle: New\n---\n" + "\n# Heading\n\nText!\n");
    expect(sync.adoptFront("---\ntitle: New\n---\n\n# Other\n")).toBe(false);
  });
});

describe("pasting text that starts with front matter", () => {
  const pasted = "---\ntitle: Pasted\n---\n\nBody text\n";
  const withMode = (m?: "ask" | "keep" | "strip") => useSettings.setState((s) => ({ prefs: { ...s.prefs, paste_front_matter_mode: m } }));

  it("needs no handling without front matter", async () => {
    expect(await resolveFrontMatterPaste("plain text\n\n---\n\nmore")).toBeUndefined();
  });
  it("mode keep leaves the paste alone, strip removes the block", async () => {
    withMode("keep");
    expect(await resolveFrontMatterPaste(pasted)).toBeUndefined();
    withMode("strip");
    expect(await resolveFrontMatterPaste(pasted)).toBe("Body text\n");
  });
  it("mode ask shows the question and honours the answer (and remembers it when asked to)", async () => {
    withMode("ask");
    let p = resolveFrontMatterPaste(pasted);
    expect(usePastePrompt.getState().open).toBe(true);
    answerPastePrompt("strip", false);
    expect(await p).toBe("Body text\n");
    expect(useSettings.getState().prefs.paste_front_matter_mode).toBe("ask");
    p = resolveFrontMatterPaste(pasted);
    answerPastePrompt("keep", true);
    expect(await p).toBe(pasted);
    expect(useSettings.getState().prefs.paste_front_matter_mode).toBe("keep");
    withMode("ask");
    p = resolveFrontMatterPaste(pasted);
    answerPastePrompt(null, false);
    expect(await p).toBeNull();
  });
});
