/** Pure helpers for image links in Markdown documents. */
import { dirname } from "../../lib/paths";

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tif", "tiff", "avif"] as const;

export function isImagePath(p: string): boolean {
  const m = /\.([a-z0-9]+)$/i.exec(p);
  return !!m && (IMAGE_EXTENSIONS as readonly string[]).includes(m[1]!.toLowerCase());
}

export function isRemoteUrl(u: string): boolean {
  return /^https?:\/\//i.test(u.trim());
}

/** Lower-case host of an http(s) URL, or null. */
export function remoteHost(u: string): string | null {
  if (!isRemoteUrl(u)) return null;
  try {
    return new URL(u.trim()).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Distinct hosts of the remote images a document links to (Markdown images and `<img src>`), in order of appearance. */
export function remoteImageHosts(markdown: string): string[] {
  const hosts: string[] = [];
  const add = (u: string) => {
    const h = remoteHost(u);
    if (h && !hosts.includes(h)) hosts.push(h);
  };
  for (const m of markdown.matchAll(/!\[[^\]]*\]\(\s*<?(https?:\/\/[^)\s>]+)/gi)) add(m[1]!);
  for (const m of markdown.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["'](https?:\/\/[^"']+)["']/gi)) add(m[1]!);
  return hosts;
}

function normalise(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/");
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Absolute path a document's image link points to, or null for links that are not local files
 * (remote, `data:`, `blob:`, other schemes). `docPath` is the document's absolute path.
 */
export function resolveLocalImage(docPath: string, link: string): string | null {
  let l = link.trim();
  if (!l || /^(data|blob|javascript|about):/i.test(l) || isRemoteUrl(l)) return null;
  if (/^file:\/\//i.test(l)) l = l.replace(/^file:\/\//i, "");
  else if (/^[a-z][a-z0-9+.-]*:/i.test(l)) return null;
  l = l.replace(/[?#].*$/, "");
  const decoded = safeDecode(l);
  return decoded.startsWith("/") ? normalise(decoded) : normalise(`${dirname(docPath)}/${decoded}`);
}

/** Markdown image syntax for `link` (wrapped in `<>` when it holds characters that end a bare destination). */
export function imageMarkdown(link: string, alt = ""): string {
  const a = alt.replace(/[[\]\\\n]/g, " ").trim();
  const dest = /[\s()<>]/.test(link) ? `<${link.replace(/[<>]/g, encodeURIComponent)}>` : link;
  return `![${a}](${dest})`;
}

/** Placeholder picture shown instead of an image from a host the user has not allowed (an SVG data URL). */
export function placeholderImage(label: string, sub = ""): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="96" viewBox="0 0 420 96">` +
    `<rect x="1" y="1" width="418" height="94" rx="10" fill="#8a8f9822" stroke="#8a8f98" stroke-dasharray="5 4"/>` +
    `<text x="210" y="${sub ? 42 : 53}" text-anchor="middle" font-family="-apple-system,Helvetica,sans-serif" font-size="14" fill="#8a8f98">${esc(label)}</text>` +
    (sub ? `<text x="210" y="64" text-anchor="middle" font-family="-apple-system,Helvetica,sans-serif" font-size="12" fill="#8a8f98">${esc(sub)}</text>` : "") +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Name hints from the clipboard that say nothing ("image.png"): let the folder pick a timestamped name. */
export function usefulName(name: string): string | undefined {
  const stem = name.replace(/\.[^.]+$/, "").trim().toLowerCase();
  if (!stem || ["image", "blob", "untitled", "screenshot", "clipboard", "pasted image"].includes(stem)) return undefined;
  return name;
}
