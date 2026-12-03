/**
 * Formatted view: an image from a host that was not allowed is shown as a placeholder, and "Allow
 * host" stands right at it. Allowing is for this document and this session, and the image is then
 * fetched through Rust as before (`proxy.ts`): the webview itself never loads a remote image.
 */
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { remoteHost } from "./links";
import { isHostAllowed, useImages } from "./store";

const IMAGE_NODES = new Set(["image", "image-block"]);

export interface BlockedImage {
  /** The position right after the image. */
  at: number;
  host: string;
  /** The image is a block of its own. */
  block: boolean;
}

export function blockedImages(doc: PmNode, allowed: (host: string) => boolean): BlockedImage[] {
  const out: BlockedImage[] = [];
  doc.descendants((node, pos) => {
    if (!IMAGE_NODES.has(node.type.name)) return true;
    const host = remoteHost(String(node.attrs.src ?? ""));
    if (host && !allowed(host)) out.push({ at: pos + node.nodeSize, host, block: !node.isInline });
    return false;
  });
  return out;
}

function widget(docId: string, image: BlockedImage): HTMLElement {
  const box = document.createElement(image.block ? "div" : "span");
  box.className = `amark-allow-host${image.block ? " amark-allow-host-block" : ""}`;
  box.contentEditable = "false";
  const note = document.createElement("span");
  note.textContent = `Image from ${image.host} not loaded`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "am-btn";
  button.textContent = "Allow host";
  button.setAttribute("aria-label", `Allow host ${image.host}: load its images in this document`);
  button.title = `Load images from ${image.host} in this document, until you quit AMark`;
  button.dataset.testid = "allow-host";
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", () => useImages.getState().allowHost(docId, image.host));
  box.append(note, button);
  return box;
}

export function allowHostButtons(docId: string) {
  const key = new PluginKey<DecorationSet>("amark-allow-host");
  const build = (doc: PmNode) =>
    DecorationSet.create(
      doc,
      blockedImages(doc, (h) => isHostAllowed(docId, h)).map((image) =>
        Decoration.widget(image.at, () => widget(docId, image), { side: -1, key: `allow:${image.at}:${image.host}`, ignoreSelection: true, stopEvent: () => true }),
      ),
    );
  return $prose(
    () =>
      new Plugin<DecorationSet>({
        key,
        state: { init: (_, s) => build(s.doc), apply: (tr, old) => (tr.docChanged ? build(tr.doc) : old) },
        props: { decorations: (s) => key.getState(s) },
      }),
  );
}
