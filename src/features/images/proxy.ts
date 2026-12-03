/**
 * What the Formatted view shows for an image link (the document keeps the link as written):
 *  - relative / absolute local paths -> the `amark-img://` scheme, which Rust answers only for files
 *    inside the currently open folder or an open document's folder (see `syncImageScope`);
 *  - remote images -> a placeholder until the user allows the host for this document, then a data URL
 *    produced by Rust (size / type limited). The main webview itself never loads a remote image;
 *  - data: / blob: -> as is.
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import { errorMessage, imageIpc } from "../../lib/ipc";
import { dirname } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { isRemoteUrl, placeholderImage, remoteHost, resolveLocalImage } from "./links";
import { isHostAllowed, useImages } from "./store";

let scopeKey = "";
let scopePending: Promise<void> = Promise.resolve();

/**
 * Tells Rust which folders `amark-img://` may serve right now: the open folder and the folders of
 * the open documents. The set is replaced, never grown, so closing a folder or a document stops its
 * images at once. Resolves when Rust has the current set.
 */
export function syncImageScope(): Promise<void> {
  const folder = useFolder.getState().folder;
  const dirs = [...new Set(useDocuments.getState().docs.flatMap((d) => (d.kind === "file" && d.path ? [dirname(d.path)] : [])))].sort();
  const key = JSON.stringify([folder, dirs]);
  if (key !== scopeKey) {
    scopeKey = key;
    scopePending = imageIpc.scopeSet(folder, dirs).catch(() => undefined);
  }
  return scopePending;
}

/** Keeps the scope current while the app runs. */
export function startImageScope(): () => void {
  void syncImageScope();
  const a = useFolder.subscribe(() => void syncImageScope());
  const b = useDocuments.subscribe(() => void syncImageScope());
  return () => {
    a();
    b();
  };
}

const remoteCache = new Map<string, Promise<string>>();

export function makeImageProxy(docId: string): (url: string) => string | Promise<string> {
  return (url) => {
    if (/^(data|blob):/i.test(url)) return url;
    if (isRemoteUrl(url)) {
      const host = remoteHost(url) ?? "remote host";
      if (!isHostAllowed(docId, host)) return placeholderImage(`Remote image · ${host}`, "Choose “Load images from " + host + "” above");
      let p = remoteCache.get(url);
      if (!p) {
        p = imageIpc
          .fetchRemote(url, useImages.getState().allowed[docId] ?? [])
          .then((r) => r.dataUrl)
          .catch((e) => {
            remoteCache.delete(url);
            return placeholderImage(`Could not load image from ${host}`, errorMessage(e).slice(0, 60));
          });
        remoteCache.set(url, p);
      }
      return p;
    }
    const doc = useDocuments.getState().docs.find((d) => d.id === docId);
    if (!doc?.path) return url;
    const abs = resolveLocalImage(doc.path, url);
    if (!abs) return url;
    return syncImageScope().then(() => convertFileSrc(abs, "amark-img"));
  };
}
